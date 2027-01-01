# 17 Android Kotlin 客户端详细设计

> 对应开发流程：概要设计 §11-17「android 端：使用 kotlin 原生开发」  
> 依赖：01 协议、07 ssoServer、15 Python SDK 功能基线；与 16 共用同一服务端语义。

## 1. 分层架构

```text
UI (Jetpack Compose / ViewModel / StateFlow)
   └── Domain (UseCase: Auth, Chat, Sync, Group, Friend, File)
        └── Data
            ├── WsClient       : OkHttp WebSocket + TLS1.3，[4B 长度] Protobuf 帧
            ├── ProtoCodec     : v2 *_pb2 / Kotlin 生成类，int64 按字符串处理
            ├── RoomDatabase   : 会话、消息、游标、待确认发送、状态事件
            ├── TokenStore     : EncryptedSharedPreferences 保存 access/refresh_token
            └── FileRepository : 预签名直传 Silo / CDN 签名下载、分片断点续传
```

协程 + Flow 管理后台任务；WorkManager 处理文件传输与离线补偿；通知栏使用系统推送/前台服务保活（不依赖 Google FCM 可用性）。

## 2. 关键流程

- **登录与 token**：`AuthMode`（密码/邮箱码/机器人）→ ssoServer 返回 `access_token`、`refresh_token`、`terminal_session_id`、`home_region`；HTTPS 刷新，WSS 建连时由 clientGate 校验 token 并绑定 `uid + device_id + tid`。
- **发送与重试**：终端雪花 `sender_msg_id` 先入 Room `pending_sends`，发送后等待 `ChatReply(accepted)`；网络失败用相同 `sender_msg_id` 重试，收到 `ERR_RATE_LIMIT` 按 `retry_after` 退避。
- **同步与排序**：登录后和每次重连从 Room 保存的 `high_watermark` 发起 `SyncQuery`；界面维护每会话 `display_seq`，500ms 缓冲窗口按 `msg_id` 排序键单调追加，迟到消息放尾部提示（概要设计 §5.1）。
- **多端与已读**：`device_id` 安装时生成并持久化；已读位置提交 `StateEvent(STATE_READ, read_position)`，单调不回退；服务端 `STATE_KICK_OFFLINE` 收到后立即关闭 WSS 并跳登录页。
- **待处理请求**：收到 `MSG_T_FRIEND_OP_RET` / `MSG_T_GROUP_OP_RET` 且 `params["direction"]="in"` 时，分别写 Room 表 `FriendRequestEntity`（主键 `msg_id`，字段 `operation/from_uid/to_uid/status/note/created_tm/handled_tm`）与 `GroupInviteEntity`（主键 `msg_id`，字段 `operation/inviter_uid/group_id/group_name/status/created_tm/handled_tm`），并独立维护 `friend_req_cursor` / `group_invite_cursor` 用于 `QUERY_FRIEND_OP` 与 `QUERY_GROUP_OP(group_id=0)` 补拉；不写入消息表，也不混入聊天未读数。完整识别规则与帧示例见 15 §3.1。
- **离线与弱网**：推送仅作提示，Room 游标是同步底线；图片/文件按 `resource_id` 延迟加载并校验哈希（`hash_code` 秒传语义沿用 v1）。

## 3. 安全与测试

- 证书校验不跳过；令牌与 DH 私钥存 Keystore/EncryptedSharedPreferences；日志脱敏，不输出正文与完整下载链接（概要设计 §10）。
- 使用 15 的 Python SDK 作为服务端对照组执行功能回归：前后台切换重连、弱网重发幂等、多端已读同步、大群倒序加载、未知消息类型降级、踢下线。
