# 14 平台管理 Web 端详细设计

> 对应开发流程：概要设计 §11-14「平台管理的 web 端」  
> 约束来源：概要设计 §3.7、§4.1、§7.4、§8.2、§10、§12；v1 基础：`v1/server/debugapi/debug.go`、`v1/server/page/*`（单机调试页）  
> 定位：运维与治理控制台，通过后端管理 API 操作 etcd 配置、归属路由、账号/群组治理、MQ 死信与可观测面板；**不直接访问数据库或 MQ**。

## 1. 技术形态与模块

- 前端：Web SPA（静态资源由管理网关托管），下拉刷新/轮询 + SSE 告警；不暴露公网管理端口，仅内网/VPN 访问。
- 后端 `adminApi`：独立服务，使用 ssoServer 管理员账号鉴权 + RBAC；所有操作写 `auth_audit` / `owner_route_audit` 并输出结构化日志（带 `trace_id`）。

```text
adminWeb (SPA)
  └── adminApi (HTTPS/gRPC)
       ├── Authz & RBAC        （角色：super_admin / ops / reviewer / support）
       ├── ConfigManager       （etcd 配置读写、schema 校验、灰度发布与回滚）
       ├── OwnerManager        （owner_epoch 提升与受控切换流程）
       ├── UserGroupModeration （禁用/恢复/注销用户、解散群、审核处置）
       ├── KeyManager          （用户/机器人公钥档案：算法、SPKI、指纹、轮换与吊销；授权码、配额）
       ├── MqOps               （Topic 堆积、死信查询与人工补偿）
       └── Observability       （Grafana 面板嵌入、告警规则、Trace 跳转）
```

## 2. 核心功能与 API

| 功能 | API | 后端动作 |
| ---- | --- | -------- |
| 配置与灰度 | `GET/PUT /api/v2/config/{scope}/{key}`、`POST /api/v2/gray/release` | 写 etcd `/birdtalk/v2/config/...`，按 schema 校验、保存回滚快照、按 `version`/`weight` 灰度滚动，各服务 Watch 热更新（见 06/§3.7） |
| 归属切换 | `GET /api/v2/owners/{domain}/{id}`、`POST /api/v2/owners/{domain}/{id}/promote` | 读取 etcd 归属表；执行受控切换 5 步（取锁 → 提升 epoch → 停旧写 → 数据对账 → 更新 owner_id），全程写审计 |
| 用户治理 | `GET /api/v2/users`、`POST /api/v2/users/{uid}/disable|recover|delete`、`POST /api/v2/users/{uid}/kick` | 调 ssoServer `RevokeSession` 撤销所有终端并广播踢下线，更新 MongoDB `users.status`，垃圾信息由审核员处置 |
| 群组治理 | `GET /api/v2/groups`、`POST /api/v2/groups/{gid}/dissolve|set-info` | 调归属 coreServer 执行并写 `group_member_op` / `group_notice` |
| 内容审核 | `GET /api/v2/audit/events`、`POST /api/v2/audit/recall` | 消费 `audit_event` 落审核队列；处置触发 `BIZ_RECALL` 走 `fanout_state` 墓碑，不物理删除 |
| 机器人与公钥管理 | `POST /api/v2/bots`、`PUT /api/v2/bots/{bot_id}/quota`、`POST /api/v2/keys` | 维护 `bot_apps` 与 `user_pubkeys` 集合，选择 `key_algo`（rsa_2048/ecdsa_p256/ed25519/sm2）、上传 SPKI PEM 并计算 `pub_print`，配置 QPS 配额与吊销（见 15） |
| MQ 运维 | `GET /api/v2/mq/stats`、`GET /api/v2/mq/dlq`、`POST /api/v2/mq/dlq/replay` | 查询 Broker `:5557` 指标与死信；**人工审阅后按原 `msg_id` 幂等补偿，不自动回灌主队列** |
| 可观测 | 嵌入 Grafana 面板、vmalert 告警列表、Jaeger Trace 跳转 | 指标→日志→Trace 按 `trace_id` 闭环（见 19） |

## 3. 关键流程：owner_epoch 受控提升

```text
1. 管理员选择归属对象（如 cn_hz:p2p_conv:100086），填写目标机房与原因，二次确认
2. adminApi 获取 etcd 分布式锁 /locks/owner/{domain}/{id}
3. 提升 owner_epoch（先提升 epoch，使旧所有者延迟请求失效）
4. 旧机房停止该归属写入，等待 ingress 消费位点追平；对账私聊 3 份物理记录与游标
5. 更新 owner_id 为目标机房并通知各服务刷新 owner:route 缓存；删除旧缓存
6. 记录 owner_route_audit，释放锁；监控旧请求被拒次数（ERR_OWNER_EPOCH_STALE）
```
完成受控接管前，不把备机房的缓存或异步副本当作新权威写入点（概要设计 §8.2）。

## 4. 安全与权限

- 管理员登录走 ssoServer 独立策略（强制 MFA/验证码，令牌不与普通用户混用）；RBAC 最小权限，归属切换、配置发布、死信回放需 `super_admin` 且二次确认。
- 管理操作不记录隐私正文、令牌、密钥；查询用户资料时按权限脱敏（邮箱/手机号部分掩码）。
- 所有写操作带幂等 `request_id` 与审计留痕；密钥由 KMS 注入，前端不接触数据库凭据。

## 5. 可观测与验收

- adminApi 自身 Span 与指标：配置发布次数/生效延迟、归属切换耗时、审核处置量、死信补偿量。
- 验收：灰度配置秒级热更新且可一键回滚、提升 epoch 后旧机房延迟写入被拒且无双写、禁用用户后其全部终端实时下线而其他用户不受影响、死信补偿幂等不产生重复消息。
