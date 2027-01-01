# 11 coreServer 核心服务详细设计

> 对应开发流程：概要设计 §11-11「coreServer 确定消息查询相关业务逻辑；用户终端路由的注册与注销」  
> 约束来源：概要设计 §3.3、§3.4、§4.3、§6.1~6.4、§7.1；v1 基础：`v1/server/core/queryhandler.go`、`v1/server/db/scylladbchat.go`、`v1/server/db/redisuser.go`、`v1/server/db/redisgroup.go`  
> 定位：业务归属域内的**核心业务实现**（不是独立微服务分类）；承载终端路由读写、归属路由、消息与关系查询、同步与缺口修复、跨区用户视图幂等落库、群元数据缓存。

## 1. RPC 接口与模块

```text
coreServer
├── RouteManager       : RegisterRoute / UnregisterRoute / 续租校验 / 冲突消解（Lua）
├── OwnerRouteResolver : GetOwnerRoute（etcd 权威 + Redis 缓存）
├── SyncService        : SyncQuery（私聊用户视图、群会话视图、好友/群操作记录、状态事件）
├── ViewWriter         : PersistUserView（跨机房 RPC 落用户视图，幂等）
├── MetaService        : GetGroupMeta / GetUserMeta / 群规模缓存回填
└── CursorService      : user_sync_cursors / user_conv_cursors 读写与单调推进
```

接口见 `01_用户消息协议proto设计.md` §8：`GetOwnerRoute`、`RegisterRoute`、`UnregisterRoute`、`SyncQuery`、`PersistUserView`、`GetGroupMeta`。

## 2. 用户终端路由注册与注销

### 2.1 注册流程

```text
clientGate 登录成功 → 本地 coreServer.RegisterRoute(uid, tid, device_id,
                      gateway_id, instance_id, version, owner_epoch, region, ttl=90s)
  → 置本地路由（Lua，见 04）：版本递增、冲突拒绝、TTL 续租
  → 若本机房 != uid 的 Home 地域：必须同步经 interGate 调 Home coreServer.RegisterRoute，
    返回成功才允许登录成功（核心约束）
  → 同时异步经 interGate 向其他地域 coreServer.RegisterRoute；
    失败记录指标并激发后续私聊推送时再次异步注册
  → 更新 group_online:cnt:{gid} / detail（登录时读取 chatgroup.user_groups 得到群列表）
```

- `route_version` 在注册时递增，用于跨网关迁移冲突消解；`instance_id` 用于同网关重启自我识别；两者不可合并（概要设计 §4.3）。
- 续租：clientGate 每 20s 心跳触发 coreServer 续租 `route:term` 与 `route:idx`，并写 `sso:token` 有效性校验。

### 2.2 注销流程

```text
触发源：客户端主动退出 / ssoServer 撤销通知 / 心跳超时 / clientGate 优雅下线
coreServer.UnregisterRoute(uid, tid, version, instance_id, gateway_id)
  → Lua 比对 version 与 instance_id 一致才删 route:term 并从 route:idx SREM
  → 仅删除该终端，保留同账号其他终端
  → 下线事件写 group_online_delta MQ，由 cg_core_group_online 批量合并扣减群在线计数
```

## 3. 归属路由查询

- `GetOwnerRoute(domain, entity_id)`：优先 etcd `/birdtalk/v2/owners/{domain}/{entity_id}` 权威表；回填 Redis `owner:route:{domain}:{id}`（TTL 300s）返回 `owner_id`、`owner_epoch`、`target_region`。
- 规则（概要设计 §4.1）：账号/设备/终端会话/同步游标归属用户 Home；好友关系归属关系域；群资料与群成员归属群 Home（按群主所在地）；会话维度消息与顺序归属会话 Home；私聊用户维度副本归属对应用户 Home。
- etcd 不可用时使用未过期且 epoch 未失效的缓存；未知归属或 epoch 提升时必须等待路由恢复，禁止猜测目标地址（概要设计 §8.2）。

## 4. 消息查询与同步（SyncQuery）

按 `QueryDataType` 分派，所有读取仅限本地机房的权威存储：

| 查询类型 | 数据源 | 规则 |
| -------- | ------ | ---- |
| `QUERY_CHAT_DATA` 私聊 | `chatdata.user_inbox` / `user_msg_list`（用户视图） | 按 `owner_uid + peer_uid` 从 `from_msg_id` 正向或倒序分页（limit ≤200）；发现 `conv_seq` 落后或 `state` 与 `p2p_conv_msg` 不一致时按 `msg_id` 补齐，返回 `high_watermark` |
| `QUERY_CHAT_DATA` 群聊 | `chatdata.group_msg` + `group_msg_segment` + `chatdata.group_notice` | 先校验 `chatgroup.user_groups` 成员关系与游标，再按 `gid + seg_id` 倒序/区间拉取；`has_more` 指示更早分段 |
| `QUERY_CHAT_REPLY` | `chatdata.msg_control` | 返回送达/已读状态，支持发送方查询超时回执 |
| `QUERY_FRIEND_OP` | `chatuser.user_op_log` | 按 `uid1` 游标正向拉取 `FriendOperationType` 好友申请/应答记录，返回 `FriendOpResult`（`friend_op_list`）；不包含群操作 |
| `QUERY_GROUP_OP` | `chatgroup.group_op_log` / `chatuser.group_invite_log` | `group_id > 0` 时仅群主/管理员查入群申请，`group_id = 0` 时查本人收到的群邀请；均返回 `GroupOpResult`（`group_op_list`） |
| `QUERY_STATE_EVENT` | `chatdata.msg_control` | 撤回/删除墓碑、权限变化事件 |

**缺口修复**：客户端提交已知 `high_watermark` 与可见范围；服务端按会话拉取（不按用户时间范围猜测缺失），空洞用墓碑、权限过滤结果或 `has_more + gap_reason=cutoff` 解释；游标只由服务端确认的持久化位置推进（概要设计 §6.3）。登录、Gateway 切换、在线路由变更、机房切换都继续同一流程。

## 5. 跨机房用户视图写入与群元数据

- `PersistUserView`：供 dataWriter 经 interGate 调用；校验调用方 `owner_epoch` 与本地归属，按 `(msg_id, owner_uid, peer_uid)` 幂等写 `chatdata.user_inbox`、`user_msg_list`、`user_conv_list`，返回写入位点进度；失败只影响该副本重试。
- `GetGroupMeta`：读 `cache:group:{gid}`（未命中读 MongoDB `groups` + `chatgroup.members` 回填），返回 `member_count`、`group_type`、`status`、`home_region`，供 clientGate 选择 `ingress_*` Topic 和判定大群门槛（500/2000，etcd 动态配置）。

## 6. 与 v1 的差异与可复用点

- 复用 `v1/server/core/queryhandler.go` 的查询类型分派、好友记录→`FriendOpResult` 与群记录→`GroupOpResult` 的独立转换、群管理员权限校验逻辑；v2 不再把群邀请混进好友记录返回。
- 复用 `v1/server/db/scylladbchat.go` 的正向/反向/区间查询模式，v2 中按新主键（bucket + 会话维度）重写 CQL，并统一返回持久化 `high_watermark`。
- v1 的 `bsud_%d`（服务器 index）与 `bsgd_%d`（网关分布）改为带 `version + instance_id + owner_epoch + TTL` 的 Redis 结构，下线由 MQ 批量合并。

## 7. 可观测与验收

- Span：`core.SyncQuery`（标签 `query_type`、`chat_type`、`cache_hit`、`gap_reason`）、`core.RegisterRoute`（标签 `region`、`home_match`）、`core.PersistUserView`。
- Metrics：本地 Redis 命中率、未命中跨区查询次数、异步路由注册失败重试数、同步查询耗时与返回条数、游标推进延迟。
- 验收：归属注册失败导致登录失败、其他地域异步注册失败后私聊仍可在归属地推送并触发补注册、旧 `version`/`instance_id` 清理被拒、用户视图落后时按会话视图补齐、错连用户在非归属机房经 interGate 查询归属数据。
