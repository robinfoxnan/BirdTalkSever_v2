# 08 clientGate 入口网关详细设计

> 对应开发流程：概要设计 §11-8「clientGate 入口网关的功能与模块划分」  
> 约束来源：概要设计 §3.2.1、§4.2、§9、§10、§12；v1 基础：`v1/server/main.go`、`v1/server/ws/websocket.go`、`v1/server/core/session.go`、`v1/server/core/commonhandler.go`、`v1/server/core/chatmsghandler.go`  
> 定位：长连接、协议编解码、鉴权绑定、入口分流、归属路由解析、直达归属服务 RPC、下行推送；**不负责消息扩散、复杂权限判断、数据库事务和 MQ 生产者管理以外的业务写库**（MQ 生产仅限入口 ingress 分类写入）。

## 1. 模块划分

```text
clientGate
├── Listener        : TLS1.3/WSS（二期 QUIC），DPVS/L4 后端，连接数配额
├── FrameCodec      : [4B 长度][Envelope]，Protobuf 编解码，版本适配
├── AuthBinder      : 验签 access_token + 订阅 sso:revoke，绑定 uid/device_id/tid
├── DomainRouter    : biz_domain 第一层分发（im / community / ext）
├── Guard           : IP 级、用户级、机器人级限流 + 过载保护（有界资源）
├── IngressRouter   : 查/缓存 owner_id+owner_epoch+group_size，选 ingress Topic
├── RpcClient       : 直达归属 coreServer / ssoServer，有界超时、重试、熔断
├── MsgIdAllocator  : 本地雪花节点（etcd 分配 node_id），sender_msg_id 幂等缓存
├── IngressProducer : 写 ingress_direct / group_small / group_large
├── SessionTable    : 本地连接表 uid+tid→Session（有界发送队列），心跳与租约
└── PushReceiver    : CoreGateService.DeliverPush / KickOffline 入口
```

## 2. 会话与连接管理

沿用 `v1/server/core/session.go` 的双协程模型并加固：
- 每连接一个 `Session`：`uid`、`device_id`、`terminal_session_id`、`instance_id`、`send chan`（有界，默认 128，按单机连接数压测收紧）、`last_action`、`stop`、`terminating`。
- 读协程：设置读超时 60s，WebSocket Ping/Pong 20s，客户端业务心跳 5min；帧长度上限 64KB，超限返回 `ERR_MSG_CONTENT` 并断连。
- 写协程：从 `send` 队列取帧写出；队列满时按过载策略丢弃低优先级下行提示或断开连接并记录 `ERR_BUSY`，**不创建无界队列**。
- 网关进程启动生成 `instance_id`；重启时先停止接收新连接（从 etcd 撤销 Lease / 摘除 DPVS 权重），再逐步断开连接并触发客户端通过持久化游标同步；旧实例路由由 `instance_id` + TTL 自然失效。
- 原则上同一用户所有终端尽量落在同一网关（DPVS 按 IP Maglev 散列），提高推送效率；错连时业务正确性由直达 RPC 保证。

## 3. 上行处理流程

```text
帧 → FrameCodec → 校验 version/biz_domain/登录状态/限流
  ├─ biz_domain != im → RPC 转发社区/扩展服务，不生成 msg_id、不写 IM MQ（见 13）
  ├─ MSG_T_HELLO / MSG_T_KEY_EXCHANGE / MSG_T_AUTH → 转发 ssoServer（认证期无登录校验）
  ├─ MSG_T_CHAT（状态/撤回类 BIZ_RECALL 单独走 RPC/状态链路）
  │   1. 校验 from_uid == session.uid，msg_id == 0，sender_msg_id != 0；
  │      P2P 校验 to_uid == conv.peer_uid 且 to_uid != 0；GROUP 校验 to_uid == 0
  │      按 (from_uid, to_uid) 累计入站消息数与字节数（群聊 to_uid=0 时记 from_uid→gid）
  │   2. 幂等检查 idem:send:{uid}:{sender_msg_id}；命中则返回 original msg_id（Accepted）
  │   3. 查 owner:route:{p2p_conv|group_conv}:{id}（未命中调 coreServer.GetOwnerRoute）
  │      校验 owner_epoch；epoch 失效刷新路由，不凭旧地址盲目重试写入
  │   4. 若本网关非归属单元或无直达权限，经内网 RPC 直达归属 clientGate/coreServer 受理入口
  │   5. 归属单元分配 msg_id，按会话类型与群规模选 ingress Topic：
  │        P2P -> ingress_direct (key=to_uid)
  │        GROUP size<=500 -> ingress_group_small (key=gid)
  │        GROUP size>500  -> ingress_group_large (key=gid)
  │      群规模来自 cache:group:{gid} 的 member_count 字段，缺失调 coreServer.GetGroupMeta
  │   6. Broker 持久化 ACK 后写 idem 缓存，回复 ChatReply(result=accepted, msg_id, accepted_tm)
  ├─ MSG_T_SYNC_QUERY / MSG_T_USER_OP / MSG_T_FRIEND_OP / MSG_T_GROUP_OP / MSG_T_FILE_REQ
  │   （用户、好友、群组三类消息按各自 ComMsgType 与请求/结果消息分发，不混用）
  │   → 按 owner 路由直达核心业务服务（coreServer / 文件服务）或经 interGate 跨区
  └─ MSG_T_CHAT_REPLY / MSG_T_STATE_EVENT → 直达 coreServer 落状态事件
```

**Accepted 语义**：只代表归属单元完成校验、幂等登记、`msg_id` 分配并写入本地持久化 MQ；不代表落库或所有终端收到（概要设计 §5.2）。权限判断（好友关系、群成员、禁言）由归属侧 coreServer/dataWriter 执行，网关只做格式与频率校验。

## 4. 归属路由与直达 RPC

- 路由缓存 `owner:route:{domain}:{id}`（TTL 300s）含 `owner_id`、`owner_epoch`；`GetOwnerRoute` 未命中或 epoch 落后才请求 coreServer。
- 直达 RPC 携带完整 `RpcContext`（`request_id`、`uid`、`terminal_session_id`、`device_id`、`protocol_version`、`trace_id`、`owner_id`、`owner_epoch`）；超时 800ms、失败重试 1 次（仅限幂等读或已带 `sender_msg_id` 的写）、按目标服务熔断（连续失败 10s 半开）。
- 跨机房错连：用户在华南接入但归属华中时，clientGate 通过内网 RPC 直达华中归属服务（经 interGate 或已缓存目标地址），不直连华中 ScyllaDB/MongoDB；用户高速移动时避免频繁重定向。

## 5. 下行推送与过载保护

- `CoreGateService.DeliverPush`：fanoutServer（本地或经 interGate）调用；先查本地 `SessionTable` 是否存在 `uid + terminal_session_id`，存在则入有界 `send` 队列，返回成功；不存在返回 `ROUTE_MISS` 触发推送侧清理陈旧路由并让客户端走 `SyncQuery`。
- `CoreGateService.KickOffline`：ssoServer 撤销通知或管理员操作触发；发送 `StateEvent(STATE_KICK_OFFLINE)` 后关闭连接。
- 过载保护分级（参考《IM接入网关 熔断&降级&过载保护完整落地方案.md》）：
  1. 连接数 > 80% 配额：拒绝新连接并返回 `ERR_REDIRECT`/`ERR_BUSY`，DPVS Agent 降低网关权重；
  2. 入站 QPS 超用户/IP/机器人阈值：本地令牌桶 + Redis 滑动窗口，返回 `ERR_RATE_LIMIT`；
  3. 下行队列积压 > 128：先丢弃低优先级 `PushNotify`（可由同步补齐），再对最慢连接断连；
  4. 直达 RPC 失败率超阈值：熔断该目标，查询类失败快速返回 `ERR_OWNER_UNAVAILABLE`，写入类不猜测地址重试。
- 所有队列/协程/连接池有界；禁止 `go func()` 无上限扩张。

## 6. 可观测与验收

- Span：`clientGate.Recv` → `clientGate.ResolveOwner` → `clientGate.WriteIngressMQ`；标签 `uid`、`terminal_id`、`biz_domain`、`topic`、`owner_epoch`。
- Metrics：在线连接数、建连/断连速率、登录校验耗时、写 MQ 失败率、发送队列拒绝数、直达 RPC 超时/熔断次数。
- 错误日志字段：`code`、`msg_id`、`sender_msg_id`、`uid`、`owner_id`、`topic`，禁止打印消息正文和令牌。
- 验收：有界队列压测、重复 `sender_msg_id` 返回同一 `msg_id`、群规模变化后 Topic 切换、错连直达 RPC、网关优雅下线后客户端游标补齐、路由 `instance_id` 防误删。
