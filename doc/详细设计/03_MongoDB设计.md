# 03 MongoDB 详细设计

> 对应开发流程：概要设计 §11-3「用户基本信息表、群基本信息表、用户上传文件列表、群上传文件表」  
> 约束来源：概要设计 §4.1、§7.1；v1 基础：`v1/server/db/mongodb.go`、`v1/server/model/dbmodel.go`、`v1/server/model/user.go`、`v1/server/model/group.go`  
> 核心边界：MongoDB 保存账号、登录与终端会话、设备档案、用户/群资料、同步游标、文件元数据、权限配置；**不存消息正文、好友关系、群成员关系**（这三类在 ScyllaDB）。

## 1. 数据库、分片与写关注

- 每机房独立 MongoDB 副本集（一主两从 + 同地域异步灾备节点），按归属地域单写主机房；跨区读写由 interGate RPC 转发到归属服务。
- 数据库 `birdtalk`，按业务域分集合；用户维度集合以 `uid` 为 shard key，群维度以 `gid` 为 shard key，文件元数据以 `resource_id` 哈希分片。
- 写关注 `w: majority`（终会话/游标/资料），读关注 `readConcern: majority`（避免故障切换读到回滚数据）；审计日志可 `w: 1`。
- 所有集合字段统一 snake_case，日期用毫秒 int64（与 Protobuf `jstype=JS_STRING` 对应），不使用 ObjectId 作为业务主键。

## 2. `users` 用户基本信息

沿用 v1 `UserTableName = "users"` 与 `userid` 唯一索引、游标分页索引。

```js
{
  uid: 100086,                 // 全局唯一（uid < 10000 系统账号）
  user_name: "alice",          // 精确查找，唯一（应用层校验）
  nick_name: "Alice",
  email: "a@example.com",
  phone: "",
  gender: "f", age: 20,
  region: "cn",                // 资料地区，非机房归属
  icon: "filestore://...", intro: "",
  status: "ok",                // ok / disabled / deleted
  home_region: "cn_hz",        // 用户数据归属地（概要设计 §4.1）
  follows: 12, fans: 30,       // 计数缓存，定期与 ScyllaDB 对账
  params: { pwd_hash: "...", pwd_salt: "...", friendaddmode: "require", friendaddanswer: "" },
  privacy: {},
  created_tm: 1760000000000, updated_tm: 1760000000000
}
```

索引（与 v1 `Init()` 对齐并补充归属）：
- `{uid: 1}` unique；`{user_name: 1}` unique；`{email: 1, uid: 1}`、`{phone: 1, uid: 1}`、`{nick_name: 1, uid: 1}`（游标分页，沿用 v1 `FindUserByField`）；`{home_region: 1, uid: 1}`（运维与迁移）。

## 3. `user_devices` 设备档案与 `terminal_sessions` 终端会话

v1 将多终端信息放在会话内存和 Redis；v2 按概要设计 §2.2/§3.1 持久化到 MongoDB。

```js
// user_devices：单账号并发终端上限 5 台
{ uid: 100086, device_id: "dev-abc", platform: "android", client_id: "...",
  first_seen_tm: 1760000000000, last_seen_tm: 1760000100000,
  push_token: "", status: "active" }
// 索引：{uid:1, device_id:1} unique，{device_id:1}

// terminal_sessions：每次登录一条，独立撤销
{ terminal_session_id: 9007199254740993, uid: 100086, device_id: "dev-abc",
  access_token_id: "jti-...", refresh_token_id: "jti-...",
  home_region: "cn_hz", login_region: "cn_sn",
  status: "active",            // active / revoked / expired
  expires_at: 1762598400000,   // 30 天滑动续期
  refresh_abs_at: 1767225600000, // 90 天绝对上限
  created_tm: 1760000000000, last_active_tm: 1760000100000,
  revoked_tm: 0, revoke_reason: "" }
// 索引：{terminal_session_id:1} unique，{uid:1, status:1, expires_at:1}，{refresh_token_id:1}
```

登录时检查 `uid` 下 `status=active` 的设备数，超过 5 台返回 `ERR_RATE_LIMIT` 或按策略踢最久未活动终端；新终端登录默认不挤掉旧终端。

## 4. `user_sync_cursors` 设备同步游标与 `user_conv_cursors`

v1 把同步位置放在客户端与 Redis；v2 按概要设计 §6.3 在 MongoDB 持久化设备级与会话级游标。

```js
// user_sync_cursors：每个设备一个文档
{ uid: 100086, device_id: "dev-abc",
  last_ack_msg_id: 0,          // 已连续确认到的位置（high_watermark）
  last_sync_tm: 1760000000000,
  pending_sender_msg_ids: [],  // 未确认发送（上限 200，超限要求客户端重同步）
  updated_tm: 1760000000000 }
// 索引：{uid:1, device_id:1} unique

// user_conv_cursors：每个用户每个会话的已读位置，用于群聊读扩散
{ uid: 100086, conv_type: 2, gid: 20001, peer_uid: 0,
  read_position: 0, delivered_position: 0, updated_tm: 1760000000000 }
// 索引：{uid:1, conv_type:1, peer_uid:1, gid:1} unique，{uid:1, updated_tm:1}
```

游标推进规则：只接受服务端确认的持久化位置；`read_position` 单调不回退，乱序旧回执丢弃；登录、Gateway 切换、机房切换都读取同一份游标继续同步。

## 5. `groups` 群基本信息

沿用 v1 `GroupTableName = "groups"`、`groupid` 唯一索引与 `groupname/tags + groupid` 搜索游标索引。

```js
{
  group_id: 20001,
  group_name: "BirdTalk Dev",
  group_type: "chat",          // chat / channel
  tags: ["tech", "go"],
  owner_uid: 100086,
  home_region: "cn_hz",        // 按群主所在地确定群信息归属地（概要设计 §4.1）
  member_count: 380,            // 大群门槛 500、物理分段阈值 2000 的判定依据
  status: "ok",                // ok / dissolved
  params: { visibility: "public", jointype: "admin", joinquestion: "", joinanswer: "",
            brief: "", icon: "", invitecode_seed: "..." },
  created_tm: 1760000000000, updated_tm: 1760000000000
}
```
索引：`{group_id:1}` unique；`{group_name:1, group_id:1}`、`{tags:1, group_id:1}`（沿用 v1 `FindGroupByKeyword` 的 `$or` + `groupid > fromId` 游标分页）；`{home_region:1, status:1}`。成员关系在 `chatgroup.members`，不在此文档内嵌数组。

## 6. `user_files` 与 `group_files` 上传文件列表

v1 单一 `files` 集合（含 `hashcode` 索引，见 `v1/server/db/mongodb.go`）；v2 拆为两套列表 + 共享 `file_meta`，满足概要设计 §11-3。

```js
// file_meta：对象不可变元数据；Silo 只存字节，这里存逻辑信息
{ resource_id: "r-...", hash_type: "sha256", hash_code: "...",
  file_name: "photo.jpg", mime_type: "image/jpeg", file_size: 102400,
  storage_backend: "silo", object_key: "silo://...", status: "ready",
  enc_mode: "server_sse", sse_key_version: "kms-v3",  // 或 client_e2ee（不存密钥本体）
  audit_status: "pending", owner_uid: 100086, created_tm: 1760000000000 }

// user_files：用户上传/拥有的文件列表
{ uid: 100086, resource_id: "r-...", hash_code: "...", file_name: "...",
  file_size: 102400, tags: [], tm: 1760000000000, status: "ready" }

// group_files：群上传文件表
{ gid: 20001, uid: 100086, resource_id: "r-...", hash_code: "...",
  file_name: "...", file_size: 102400, tags: [], tm: 1760000000000, status: "ready" }
```
索引：`file_meta`: `{hash_code:1}`（非唯一，秒传取最新 ready）、`{resource_id:1}` unique、`{audit_status:1, upload_tm:1}`（按天捞待审，见《文件上传逻辑流程.md》）；`user_files`: `{uid:1, tm:-1, resource_id:1}`、`{hash_code:1, uid:1}`；`group_files`: `{gid:1, tm:-1, resource_id:1}`、`{hash_code:1, gid:1}`。消息体只放 `resource_id`/短链，不放完整文件 URL；下载由文件服务签发 CDN 短期 URL。`enc_mode=server_sse` 时对象由 Silo SSE-KMS 落盘加密且对审核/CDN 透明，`client_e2ee` 时服务端仅见密文、只做元数据审核，密钥不落库（见 01 §6）。

## 7. 其他集合与治理

| 集合 | 用途 | 关键索引 | 保留 |
| ---- | ---- | -------- | ---- |
| `auth_audit` | 登录/刷新/踢下线审计（含 `terminal_session_id`、`ip`、`region`、`result`） | `{uid:1, tm:-1}`、`{terminal_session_id:1}` | 180 天 |
| `owner_route_audit` | `owner_epoch` 提升与数据订正记录 | `{owner_id:1, epoch:-1}` | 永久 |
| `user_pubkeys` | 用户公私钥登录公钥档案：`uid`、`pub_print`、`key_algo`、`pubkey_spki`(PEM)、`status`、`created_tm` | `{pub_print:1}` unique、`{uid:1, key_algo:1}` | 按账号生命周期 |
| `bot_apps` | 机器人账号、`key_algo`、`pub_print`、`pubkey_spki`、授权码、配额 | `{bot_id:1}` unique、`{pub_print:1}` unique | 按账号生命周期 |
| `server_keys` | 服务端 DH/验签多算法公钥与轮换状态：`key_algo`、`dh_curve`、`pub_print`、`pubkey_spki`、`status`(active/retiring/retired) | `{pub_print:1}` unique、`{status:1, key_algo:1}` | 永久（仅元数据，私钥由 KMS 保管） |

`pub_print` 统一为 `SHA-256(alg_id || SPKI_DER)` 低 64 位，跨算法唯一；同一 `uid` 可登记多把不同算法的公钥，验签时按 `pub_print` 定位算法再选对应验签器。

## 8. 事务与一致性约束

- 同一归属单元内的多集合更新使用 MongoDB 多文档事务（副本集支持），例如创建终端会话同时写 `auth_audit`；跨地域不做分布式事务，走 interGate RPC 由目标机房本地落库。
- 资料变更、禁用/注销用户时，MongoDB 为权威，Redis 对应 `cache:user:*` 失效，在线连接由 ssoServer 通过撤销通知触发 clientGate 断开；消息与关系数据不因账号禁用被物理删除。
- v1 迁移：`users`/`groups`/`files` 文档按字段映射到新集合，`files` 拆分为 `file_meta` + `user_files`/`group_files`，保持 `hashcode` 秒传索引语义；双写期间以 MongoDB 为准做差异对账。
