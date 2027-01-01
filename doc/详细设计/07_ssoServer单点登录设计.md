# 07 ssoServer 单点登录服务详细设计

> 对应开发流程：概要设计 §11-7「单点登录服务；考虑后期业务扩展，使用 HTTPS 等协议传输，需做到兼容」  
> 约束来源：概要设计 §2.2、§3.1、§4.2、§10；v1 基础：`v1/server/core/userhandler.go`（注册/登录/验证码/禁用）、`v1/server/utils/diffiehellman.go`、`v1/doc/具体实现.md` §2.1~2.3  
> 定位：统一账号认证与登录会话中心，**不在消息收发热路径上**；不表示同一账号只能一个终端在线。

## 1. 对外接口与协议

对外采用 HTTPS/REST + gRPC（Kitex `transport.GRPC`）双入口，便于 Web 管理端、PC/移动端、机器人客户端与后续业务扩展；内部 gRPC 供 clientGate 调用。所有请求携带 `trace_id`/`request_id`，TLS 1.3，密钥由 KMS 注入。

| 方法 | 协议 | 用途 |
| ---- | ---- | ---- |
| `POST /v2/auth/register` / `SsoService.Register` | HTTPS/gRPC | 匿名/邮箱/手机注册，验证码两阶段（沿用 v1 `waitcode`） |
| `POST /v2/auth/login` / `SsoService.Auth` | HTTPS/gRPC | 密码/验证码/指纹/多算法公私钥/授权码登录，创建终端会话 |
| `POST /v2/auth/refresh` / `SsoService.Refresh` | HTTPS/gRPC | 刷新 access_token，90 天绝对上限 |
| `POST /v2/auth/logout` / `SsoService.RevokeSession` | HTTPS/gRPC | 按 `terminal_session_id` 撤销单终端，不影响其他终端 |
| `POST /v2/auth/kick` | HTTPS | 管理员/其他终端强制下线指定终端 |
| `GET /v2/auth/dh-pubkey` / `SsoService.KeyExchange` | HTTPS/gRPC | DH 四步握手（多算法公私钥防中间人 + ECDH P-256/X25519 协商，复用 v1 状态机） |
| `SsoService.VerifyToken` | gRPC 内部 | clientGate 建连时校验 access_token 与撤销状态 |

## 2. 令牌与终端会话

- 登录后为每次终端创建独立 `terminal_session_id`（雪花 ID），并写入 MongoDB `terminal_sessions`（见 03）：
  - `access_token`：JWT（含 `uid`、`device_id`、`terminal_session_id`、`jti`、`home_region`、`exp`），有效期 30 天滑动续期；
  - `refresh_token`：绑定 `terminal_session_id`，绝对有效期 90 天，到期强制重新认证；
  - 同账号其他终端默认继续有效（概要设计 §2.1）；并发终端上限 5 台，超限返回 `ERR_RATE_LIMIT`。
- Redis 缓存 `sso:token:{jti}` 与撤销标记 `sso:revoke:{tid}`；撤销时通过 Pub/Sub `sso:revoke` 通知所有 clientGate，本地连接表立即踢除对应 `terminal_session_id` 并关闭 WSS。
- **热路径本地验证**：clientGate 建连时用缓存的公钥验签 + 本地 `sso:token:{jti}` 校验，并订阅撤销通知；消息收发不逐条请求 ssoServer。ssoServer 短时不可用时，已签发未失效令牌继续维持现有连接；新登录与刷新待恢复（概要设计 §8.2）。

## 3. 登录与错连流程

```text
1. 客户端 → clientGate: MsgAuth(login, account, credential, device_id, client_id, region_hint)
2. clientGate → ssoServer: SsoService.Auth(RpcContext{...})（HTTPS 入口供 Web/SDK 直连）
3. ssoServer:
   3.1 校验账号状态（disabled/deleted → ERR_DISABLED/ERR_DELETED）、口令/验证码/机器人凭据
   3.2 查 users.home_region 得到用户 Home；检查 active 终端数 ≤5
   3.3 写 MongoDB terminal_sessions + user_devices + auth_audit（单归属事务）
   3.4 签发 access_token / refresh_token，写 Redis sso:token:{jti}
   3.5 返回 MsgAuthResult(uid, terminal_session_id, tokens, home_region)
4. clientGate 建连并绑定 uid + device_id + terminal_session_id（WSS）
5. clientGate → 本地 coreServer.RegisterRoute：
   归属感同步注册成功才允许登录成功（核心约束，概要设计 §3.3）；
   同时经 interGate 异步向其他地域 coreServer 注册路由，失败触发重试
6. 客户端读取 MongoDB user_sync_cursors（经 coreServer）按游标补拉离线数据
```

**公私钥鉴权扩展**（见 15）：`AUTH_MODE_PUBKEY` 支持 `rsa_2048`(RSA-PSS)、`ecdsa_p256`、`ed25519`（`sm2` 可选），以挑战-应答方式验签，用户与机器人共用同一套流程；`AUTH_MODE_BOT_CODE` 用一次性授权码。ssoServer 按 `pub_print = SHA256(alg_id || SPKI_DER)` 低 64 位查 `user_pubkeys` / `bot_apps` 中的公钥记录与 `key_algo`，选用对应验签器校验 `nonce|device_id|account`，并校验配额后签发绑定 `terminal_session_id` 的令牌（机器人令牌带 `bot_id` 与低 QPS 限额）。

## 4. DH 密钥交换与安全

- 复用 v1 四阶段 `MsgKeyExchange`：`stage=1` 客户端声明 `key_algo`/`dh_curve` 与临时公钥 → `stage=2` 服务端返回选择后的算法、公钥指纹与封装密文 → `stage=3` 客户端指纹比对与验签 → `stage=4` 服务端校验签名并回复。
- 算法协商：签名算法优先 `ed25519 > ecdsa_p256 > rsa_2048`（`sm2` 按合规开关启用）；密钥协商曲线优先 `x25519 > p256`；临时密钥封装对应 RSA-OAEP 或 ECDH-ES/HKDF 派生对称密钥；`enc_type` 为对称算法。服务端解析上传公钥的 SPKI DER OID 自动识别密钥类型/曲线，据此规范化 `key_algo` 并与客户端声明交叉校验，不一致返回 `ERR_PUB_PRINT`；OID 不能区分签名与加密用途，故用途仍以协商字段为准。服务端可保存多套 KMS 注入的签名密钥以便灰度轮换，每套对应独立 `pub_print`。
- v2 传输加密由 WSS 承担，DH 结果用于：① v1 风格免密指纹凭据（可选）；② 端到端会话密钥协商（`BIZ_KEY_EXCHANGE`，服务端不解密 `payload`）。
- 指纹不存在或算法不匹配返回 `ERR_PUB_PRINT`；不支持算法返回 `ERR_ENC_TYPE` 或 `ERR_PUB_PRINT`；指纹碰撞返回 `ERR_KEY_CONFLICT` 并重新协商；共享密钥哈希取低 64 位作为 `key_print`。
- 口令存储加盐哈希（Argon2id/bcrypt），不写入日志；验证码存 Redis 短 TTL + 错误次数锁定（沿用 v1 防暴力破解思路）；挑战串 `nonce` 一次性、TTL 60s；私钥与签名密钥仅由 KMS 注入，不入代码库。

## 5. 撤销、审计与故障

- 主动退出/强退/禁用/注销 → `RevokeSession`：更新 `terminal_sessions.status=revoked`，写 `sso:revoke:{tid}`（TTL 300s），发 Pub/Sub；clientGate 收到后关闭该终端连接并调用 `coreServer.UnregisterRoute`；`route:idx:{uid}` 中仅删除该 `tid`。
- 审计：`auth_audit` 记录 `uid`、`terminal_session_id`、`device_id`、`ip`、`login_region`、`mode`、`result`、`tm`；日志不记录令牌、口令、私钥（概要设计 §10）。
- 故障处理：ssoServer 多机房高可用部署，etcd 服务发现 + 本地健康检查；某实例故障仅影响新登录，由 clientGate 有界超时切换到健康实例。

## 6. 可观测与验收

- Metrics：登录请求 QPS/失败率/耗时 P99、令牌校验耗时、撤销通知投递成功率、活跃终端会话数。
- Trace：`sso.Auth`、`sso.VerifyToken`、`sso.RevokeSession` Span，携带 `uid`、`terminal_session_id`、`login_region`；撤销经 Pub/Sub 传递时带 `trace_id`。
- 验收用例（Python SDK，见 15）：多终端同时登录互不挤掉、第 6 台被拒、单终端撤销后其余终端消息收发正常、refresh 90 天绝对上限、错误版本/指纹/验证码、错连归属地时 `home_region` 返回正确、归属路由注册失败则登录失败。
