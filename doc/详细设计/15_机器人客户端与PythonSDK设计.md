# 15 机器人客户端与 Python SDK 详细设计

> 对应开发流程：概要设计 §11-15「机器人客户端：兼容公私钥登录或授权码登录等机制，做配额限制」；§11 备注「协议确定后，每个流程用 Python 编写客户端 SDK 相应功能并执行功能性测试；最终 Python SDK 可作为聊天机器人开发包」  
> 约束来源：概要设计 §10；v1 基础：`v1/proto/py/msg_pb2.py`、`user_pb2.py`、`v1/doc/使用python编写客户端.md`、`v1/server/utils/diffiehellman.go`

## 1. 双层定位

1. **功能测试 SDK**：协议（01）冻结后，按开发阶段 01~13 为每个流程编写可执行的 Python 功能测试，作为服务端联调与回归基线。
2. **机器人开发包**：同一 SDK 封装机器人鉴权、收发消息、事件订阅、限流退避与重连，供第三方 bot 使用。

## 2. SDK 分层结构

```text
birdtalk_sdk/
├── pb/                : protoc 生成的 v2 *_pb2.py（int64 以字符串传输）
├── transport.py       : WSS 连接、[4B 长度] 帧编解码、心跳、有界发送队列、自动重连
├── crypto.py          : 多算法签名/验签（RSA-PSS、ECDSA P-256、Ed25519、SM2 可选）、
│                       ECDH P-256/X25519 与 DH 四步握手、SPKI 编解码与 pub_print 计算
├── auth.py            : 密码/邮箱码/指纹/机器人公私钥/授权码登录、access 刷新
├── client.py          : Msg 构造与 ComMsgType 分发、request_id/trace_id 注入
├── api/
│   ├── user.py        : 注册、查找用户（UserOpReq/UserOpResult）
│   ├── friend.py      : 好友申请/审批/删除、权限掩码、备注、拉黑、好友/关注/粉丝列表（FriendOpReq/FriendOpResult）
│   ├── group.py       : 创建/入群/邀请/踢人/角色/搜索（GroupOpReq/GroupOpResult）
│   ├── chat.py        : 发私聊/群聊、sender_msg_id 生成、ChatReply 等待
│   ├── sync.py        : SyncQuery、游标推进、display_seq 缓冲与迟到消息处理
│   ├── state.py       : 送达/已读/撤回事件
│   └── file.py        : 上传授权、预签名直传 Silo、下载签名 URL
└── bot.py             : BotClient（事件回调、命令处理、配额退避）
```

## 3. 机器人鉴权与配额

| 模式 | `AuthMode` | 流程 |
| ---- | ---------- | ---- |
| 公私钥登录 | `AUTH_MODE_PUBKEY` | 管理员在 adminWeb 注册 `bot_apps`（`bot_id`、`key_algo`、SPKI PEM、`pub_print`）或用户登记 `user_pubkeys`；ssoServer 下发一次性 `nonce`（TTL 60s），SDK 按声明算法用私钥对 `nonce|device_id|account` 签名返回，ssoServer 按 `pub_print` 选择对应验签器；通过后签发绑定 `terminal_session_id` 的令牌 |
| 授权码登录 | `AUTH_MODE_BOT_CODE` | 管理员生成短时一次性授权码；bot 提交授权码换取令牌；授权码使用一次即失效 |
| 令牌刷新 | `AUTH_MODE_REFRESH` | 30 天滑动续期、90 天绝对上限；与 ssoServer 规范一致 |

**配额限制**（由 ssoServer 签发令牌时写入声明，clientGate 与 Redis `rate:bot:{bot_id}` 执行）：
- 默认单 bot QPS ≤ 20 msg/s、日消息量 ≤ 10 万、并发终端 ≤ 2、单群发送频率独立限流；
- 超限返回 `ERR_RATE_LIMIT` 并带 `retry_after`，SDK 指数退避；
- 连续违规由 adminApi 冻结 `bot_apps.status`，撤销全部终端会话。

## 3.1 被请求添加好友 / 被邀请入群的识别与本地保存

### 识别规则

| 场景 | 在线下行帧 | 离线同步 | 关键判定字段 |
| ---- | ---------- | -------- | ------------ |
| 别人申请加我为好友 | `MSG_T_FRIEND_OP_RET` / `FriendOpResult` | `SyncQuery(QUERY_FRIEND_OP)` → `SyncResult.friend_op_list` | `operation = ADD_FRIEND(10)`、`result = "wait"/"question"`、`params["direction"] = "in"`、`user` = 申请者 |
| 别人邀请我入群 | `MSG_T_GROUP_OP_RET` / `GroupOpResult` | `SyncQuery(QUERY_GROUP_OP, conv.group_id=0)` → `SyncResult.group_op_list` | `operation = GROUP_INVITE_REQUEST(5)`、`result = "wait"`、`params["direction"] = "in"`、`group` = 目标群、`req_mem` = 邀请人 |
| 别人申请入我管理的群 | `MSG_T_GROUP_OP_RET` / `GroupOpResult` | `SyncQuery(QUERY_GROUP_OP, conv.group_id=gid)`（仅管理员） | `operation = GROUP_JOIN_REQUEST(7)`、`req_mem` = 申请人 |

判定顺序：**先按 `ComMsgType` / `SyncResult` 列表域分域（好友 vs 群），再按 `operation` 分动作，最后按 `params["direction"]` 分待我处理 vs 我发出的回执**。这类请求**不进 `messages` 聊天消息表**，按域分别落入本地"待处理请求"表，UI 上对应"好友申请"和"群邀请"两个独立入口与角标，不混算聊天未读。去重主键用服务端 `msg_id`（即操作日志 `event_id`）。

### 示例 1：收到好友申请

```protobuf
Msg {
  version: 2, biz_domain: BIZ_DOMAIN_IM, msg_type: MSG_T_FRIEND_OP_RET,
  plain_msg: { friend_op_ret: {
    operation: ADD_FRIEND,             // FriendOperationType = 10
    result: "wait", status: "question",
    user: { user_id: 100099, nick_name: "Bob" },   // 发起者
    users: [{ user_id: 100086 }],                  // 被申请者（本人）
    send_id: 9007199254743001,
    msg_id: 1966080000201,             // = chatuser.user_op_log.event_id，本地去重/排序主键
    params: { "direction": "in", "reason": "我是 Bob", "expire_tm": "1762600000000" }
  }}
}
```
本地 `friend_requests` 记录（SQLite / Room 字段一致）：

| msg_id | operation | from_uid | to_uid | status | note | created_tm | handled_tm |
| ------ | --------- | -------- | ------ | ------ | ---- | ---------- | ---------- |
| 1966080000201 | 10 | 100099 | 100086 | pending | 我是 Bob | 1760000000201 | 0 |

用户点击同意后发送 `FriendOpReq(operation=APPROVE_FRIEND, user={user_id:100099}, params={"ref_event_id":"1966080000201","result":"accept"})`，服务端更新 `user_op_log.ret` 并推送终态结果，本地 `status` 置 `accepted`。

### 示例 2：收到群邀请

```protobuf
Msg {
  version: 2, biz_domain: BIZ_DOMAIN_IM, msg_type: MSG_T_GROUP_OP_RET,
  plain_msg: { group_op_ret: {
    operation: GROUP_INVITE_REQUEST,   // GroupOperationType = 5
    result: "wait",
    req_mem: { user_id: 100099, nick: "Bob" },     // 邀请人
    group: { group_id: 20001, group_name: "BirdTalk Dev", member_count: 380 },
    send_id: 9007199254743002,
    msg_id: 1966080000202,             // = chatuser.group_invite_log.event_id
    params: { "direction": "in", "invite_code": "837291", "expire_tm": "1762600000000" }
  }}
}
```
本地 `group_invites` 记录：

| msg_id | operation | inviter_uid | group_id | group_name | status | created_tm | handled_tm |
| ------ | --------- | ----------- | -------- | ---------- | ------ | ---------- | ---------- |
| 1966080000202 | 5 | 100099 | 20001 | BirdTalk Dev | pending | 1760000000202 | 0 |

同意时发送 `GroupOpReq(operation=GROUP_INVITE_ANSWER, group={group_id:20001}, params={"ref_event_id":"1966080000202","answer":"accept"})`；拒绝为 `"refuse"`。

### 同步与状态机

登录或切换网关后，分别以本地 `friend_req_cursor`、`group_invite_cursor` 调用 `QUERY_FRIEND_OP` 与 `QUERY_GROUP_OP(group_id=0)`，按 `msg_id` upsert 待办表并推进 `high_watermark`；服务端已审批/撤回的记录把本地 `status` 同步为 `accepted/refused/expired`。本地状态机：`pending → accepted | refused | ignored | expired`（默认有效期由 `params.expire_tm` 决定）。

## 4. 可靠性与重试语义

- 发送时由终端雪花算法生成 `sender_msg_id` 并本地持久化；网络超时或收到 `ERR_BUSY`/`ERR_RATE_LIMIT` 时使用**相同 `sender_msg_id` 重试**，服务端返回原 `msg_id`（概要设计 §5.3）。
- 收到 `PushNotify` 后按 `conv + visible_position` 调用 `SyncQuery`；客户端维护每会话 `display_seq`：新消息入 500ms 缓冲窗口 → 按 `msg_id` 排序键排列 → 大于已渲染尾部则追加，小于尾部作为迟到消息放尾部并提示或触发历史拉取（概要设计 §5.1）。
- 重连任意 Gateway 后从持久化 `high_watermark` 继续同步，不依赖旧连接是否转发成功。

## 5. 功能性测试矩阵（按流程逐个覆盖）

| 覆盖文档 | 测试用例 |
| -------- | -------- |
| 01/07 | Hello 版本校验、DH 四阶段与算法协商（ed25519+x25519 / ecdsa_p256+p256 / rsa_2048+OAEP）、密码/邮箱码/多算法公私钥授权码鉴权、错误 `pub_print` 与重放 `nonce` 拒绝、刷新、多终端独立踢下线 |
| 02/03/09/11 | 私聊发送 3 份物理记录、重复 `sender_msg_id` 返回原 `msg_id`、撤回与已读墓碑、离线补齐、用户视图落后补齐 |
| 01/02/11/15 | 好友申请与群邀请在线投递 + 离线 `SyncQuery` 补拉、`direction=in` 分表保存、按 `ref_event_id` 审批后状态机终态同步、重复 `msg_id` 不重复生成待办 |
| 04/11 | 路由注册/续租/注销、`version` 与 `instance_id` 冲突保护、Redis 重建后补注册 |
| 05/09/10 | 私聊/小群/大群 Topic 分流、群按 `group_id` 保序、扇出资源隔离、DLQ 幂等补偿 |
| 06/08/12 | `owner_epoch` 切换后旧请求被拒、跨区错连查询与写入、跨区 trace 连续、网关优雅下线补齐 |
| 13 | 未知 `biz_type` 降级、`biz_domain=community` 不写 IM MQ、状态事件不重复计未读 |
| 14/15 | 配额超限退避、bot 授权码一次性、公私钥错误拒绝 |

测试脚本以 `pytest` 组织，输出 `trace_id` 与关键指标，作为 CI 回归套件；所有用例可并发执行且互不污染账号（独立测试 uid 段）。
