# 04 Redis 详细设计

> 对应开发流程：概要设计 §11-4「用户基本信息、用户路由信息、用户好友信息、群基本信息、群成员信息、群在线成员信息」  
> 约束来源：概要设计 §3.3、§4.3、§7.2；v1 基础：`v1/server/db/rediskeys.go`、`redisch.go`、`redisuser.go`、`redisgroup.go`、`redistoken.go`  
> 核心原则：每机房独立 Redis Cluster，不跨机房组 Cluster、不做协议层双向同步；Redis **只做瞬态和加速**，丢失不影响消息不丢，只降低推送命中率，由持久化同步兜底。

## 1. Key 命名总规范

`birdtalk:v2:<类别>:<实体>`；类别前缀：`route:`（终端路由）、`group_online:`（群在线分布）、`cache:`（热点缓存）、`rate:`（限流）、`idem:`（短期幂等）、`sso:`（撤销/令牌缓存）、`owner:`（归属路由缓存）。所有 key 必须设置 TTL 或带版本/epoch；禁止大 key（单 set/hash 元素数上限 1000，超限走 ScyllaDB 分页）、禁止无界高基数字典。

| Key | 类型 | 字段/值 | TTL | 写入方 | 说明 |
| --- | ---- | ------- | --- | ------ | ---- |
| `route:term:{uid}:{tid}` | Hash | `gateway_id`、`instance_id`、`version`、`owner_epoch`、`region`、`tm` | 90s，20s 续租 | coreServer（由 clientGate 调用） | 单个终端会话的在线路由；`tid=terminal_session_id` |
| `route:idx:{uid}` | Set | `terminal_session_id` 列表 | 120s，续租 | coreServer | 枚举用户所有在线终端（≤5） |
| `group_online:cnt:{gid}` | Hash | `field=gateway_id`, `value=在线终端数` | 无 TTL（群解散清理） | coreServer（上线原子 INCR，下线 MQ 批量合并 DECR） | 允许短暂偏高；计数为 0 时不转发 |
| `group_online:detail:{gid}:{gw}` | Set | `uid` 列表 | 无 TTL（解清理） | coreServer | 按网关定位群在线成员，单网关 ≤1000 人分片 |
| `cache:user:{uid}` | Hash | `user_name`、`nick_name`、`icon`、`status`、`home_region` 等 | 7d，写时续期 | coreServer / ssoServer | 用户基本信息缓存，对应 v1 `bsui_%d` |
| `cache:friend:{uid}:{peer}` | Hash | `perm`、`label`、`relation`（following/fans/friends/block） | 7d | coreServer | 权限过滤器，对应 v1 `bsufb_` / `bsumu_` |
| `cache:group:{gid}` | Hash | `group_name`、`group_type`、`member_count`、`home_region`、`params` | 7d | coreServer | 群基本信息，对应 v1 `bsgi_%d`；`member_count` 供 clientGate 选 Topic |
| `cache:group_member:{gid}` | Hash | `field=uid`, `value=role|nick|tm` | 7d（>1000 人不缓存全量） | coreServer | 群成员角色缓存，对应 v1 `bsgu_%d` |
| `owner:route:{domain}:{id}` | String | JSON `{owner_id, owner_epoch, updated_tm}` | 300s | coreServer（读 etcd 权威归属表回填） | 归属路由缓存；epoch 失效立即删除 |
| `rate:uid:{uid}` / `rate:ip:{ip}` / `rate:bot:{bot_id}` | String(计数) | 滑动窗口计数 | 60s / 3600s | clientGate / ssoServer | 用户级、IP 级、机器人配额限流 |
| `idem:send:{uid}:{sender_msg_id}` | String | `msg_id` | 90d | clientGate（归属单元） | 重复提交快速返回原 `msg_id`；与 `chatdata.msg_idem` 双保险 |
| `sso:token:{jti}` | Hash | `uid`、`terminal_session_id`、`device_id`、`status`、`expires_at` | 至 token 过期 + 5min | ssoServer | clientGate 建连本地验签/缓存校验 |
| `sso:revoke:{tid}` | String | `1` | 300s | ssoServer | 撤销标记；配合 Pub/Sub `sso:revoke` 推送给在线 clientGate |

## 2. 终端在线路由注册与冲突消解（核心）

概要设计 §4.3 明确：**TTL、版本、实例身份三者不能合并**。路由项由 coreServer 用 Lua 原子脚本读写，保证注册/续租/注销的线性化。

```lua
-- KEYS[1] = route:term:{uid}:{tid}, KEYS[2] = route:idx:{uid}
-- ARGV: gw_id, instance_id, new_version, owner_epoch, region, ttl, tid
local cur = redis.call('HMGET', KEYS[1], 'version', 'instance_id')
local v = tonumber(cur[1] or '0')
local inst = cur[2] or ''
if v > 0 then
  if tonumber(ARGV[3]) < v then return {0, 'STALE_VERSION'} end
  if tonumber(ARGV[3]) == v and inst ~= ARGV[2] then return {0, 'INSTANCE_CONFLICT'} end
end
redis.call('HSET', KEYS[1], 'gateway_id', ARGV[1], 'instance_id', ARGV[2],
  'version', ARGV[3], 'owner_epoch', ARGV[4], 'region', ARGV[5], 'tm', ARGV[6])
redis.call('EXPIRE', KEYS[1], ARGV[7])
redis.call('SADD', KEYS[2], ARGV[8])
redis.call('EXPIRE', KEYS[2], ARGV[7] + 30)
return {1, 'OK'}
```

- **版本**：每次注册递增，跨网关迁移时旧网关延迟清理携带旧 version 被拒绝，不覆盖新注册。
- **实例身份**：网关启动生成 `instance_id`；网关 A 重启后新实例注册新 `instance_id`，旧实例延迟下线消息携带旧 `instance_id`，比对后丢弃，不误删新连接。
- **TTL**：网关心跳（20s）续租 90s；网关崩溃后自动过期。
- **归属地同步注册、其他地域异步注册**：用户在任意 clientGate 登录后，调用本地 coreServer 的 `RegisterRoute`；同时通过本地 interGate 异步向其他地域 coreServer 注册。**无论登录在哪，用户 Home 地域注册成功才允许登录成功**；其他地域注册失败时，私聊推送一定在归属地执行下行推送并触发再次异步注册，群聊推送按用户归属地查询在线状态（概要设计 §3.3）。
- **注销**：`UnregisterRoute` 携带 `tid + version + instance_id`，Lua 比对三者一致才删除 `route:term` 并从 `route:idx` SREM；主动退出或强制下线只删该终端，不影响同账号其他终端。

## 3. 群在线分布维护

- 上线：`group_online:cnt:{gid}` 对该网关 `HINCRBY 1`，`group_online:detail:{gid}:{gw}` `SADD uid`（单个网关成员超过 1000 时按 `uid % N` 分片）。
- 下线：**不逐条 DECR**，由网关把下线事件批量写入 `group_online_delta` MQ Topic，coreServer 消费组按 `gid + gateway_id` 合并窗口（如 1s/100 条）批量扣减；因此计数允许短暂偏高。
- 推送侧只凭 `group_online:cnt` 选择目标网关，真正下发前由目标 clientGate 查本地连接表校验 `uid + tid` 是否存在；不存在则丢弃并回报 coreServer 清理陈旧项。推送失败不要求客户端重发，由同步游标补齐。

## 4. 缓存访问策略与重建

- **读路径**：`cache:*` 采用 Cache-Aside：先读 Redis，未命中读 ScyllaDB/MongoDB 权威数据回填并设置 TTL；`owner:route` 从 etcd 归属表回填。
- **写路径**：归属服务写权威存储成功后删除或更新对应缓存；禁止只写 Redis 不写持久化。
- **用户资料/好友缓存** TTL 7d，沿用 v1 写线程定期续期策略；权限变更（拉黑/改备注）立即失效 `cache:friend:{uid}:{peer}` 并写 `msg_control`（`STATE_PERMISSION_CHANGED`）。
- **Redis 丢失重建**：
  1. `route:*`：由各 clientGate 扫描本地连接表，通过 coreServer 重新发起归属地同步注册 + 其他地域异步注册；
  2. `group_online:*`：先置空（推送退化为按群成员归属查询 + 拉取兜底），上线心跳重新累加；
  3. `cache:*`：按访问懒加载重建，禁止从缓存恢复权威消息；
  4. `rate:*` 丢失仅短暂放宽限流，由 clientGate 本地令牌桶兜底。

## 5. 集群部署与容量

- 每机房独立 Redis Cluster（槽位分布 3 主 3 从起步），不跨机房组 Cluster；同地域备机房仅异步复制用于灾备，从库 `replica-priority 0` 防止误切。
- 内存估算：`全量在线终端路由（每 IDC 约 334 万连接 → 单终端 Hash + idx 约 250B ≈ 0.9GB） + 群在线分布 + 热点缓存 + 30% 余量`；避免 `route:idx:{uid}` 过大（单账号 ≤5）。
- Lua 脚本在启动时预加载（`SCRIPT LOAD`），避免热路径传输脚本文本；所有 Redis 调用设置连接/读写超时并有界重试。

## 6. v1 迁移对照

| v1 Key | v2 Key | 变化 |
| ------ | ------ | ---- |
| `bsud_%d`（用户会话分布） | `route:term:{uid}:{tid}` + `route:idx:{uid}` | 从"服务器 index"升级为 `gateway_id + instance_id + version + owner_epoch`，按终端会话粒度 |
| `bsgd_%d` / `bsgdi_%d_%d`（群在线分布） | `group_online:cnt:{gid}` / `group_online:detail:{gid}:{gw}` | 下线批量合并，允许偏高，网关本地表校验 |
| `bsui_%d` / `bsufb_%d` / `bsumu_%d` | `cache:user:{uid}` / `cache:friend:{uid}:{peer}` | 规范化前缀，限时 TTL，权限变更即时失效 |
| `bsgi_%d` / `bsgu_%d` | `cache:group:{gid}` / `cache:group_member:{gid}` | 增加 `member_count` 与 `home_region` 供入口分流 |
| `bsut_%d`（DH 共享密钥指纹） | `sso:token:{jti}` / `terminal_sessions` | 密钥与登录会话解耦，撤销按终端会话粒度 |
| `bsun_%d` / `user_fans` / `user_follows`（计数） | 不缓存精确计数，读 `users.follows/fans` 并定期对账 | 避免大 V 粉丝计数与 Redis 崩溃后不可修复 |
