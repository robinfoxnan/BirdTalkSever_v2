# 16 Qt QML PC 客户端详细设计

> 对应开发流程：概要设计 §11-16「qt pc 客户端：使用 qt qml 开发，保证在多个操作系统上保持一致，也减少开发量」  
> 依赖：01 协议、07 ssoServer、15 Python SDK 功能基线  
> 平台：Windows / macOS / Linux 同一套 QML 界面 + C++ 业务核心。

## 1. 分层架构

```text
Qt QML UI (会话列表/聊天窗口/通讯录/群管理/文件面板/设置)
   └── QAbstractListModel / QML Context 属性绑定
C++ Core Layer
   ├── NetworkService   : WSS(TLS1.3) 连接、[4B 长度] Protobuf 帧、心跳与自动重连
   ├── AuthService      : 登录/刷新/指纹凭据、DH 会话密钥（可选）
   ├── MessageEngine    : sender_msg_id 生成、display_seq 缓冲窗口、迟到消息处理
   ├── SyncEngine       : SyncQuery 游标、缺口修复、登录/重连后补拉
   ├── LocalStore       : SQLite（会话、消息、游标、未确认发送队列、文件缓存）
   ├── FileService      : Silo 预签名上传、CDN 签名下载、分片与断点续传
   └── NotifyBridge     : 系统通知、后台保活
```

QML 只做展示与交互，所有网络、加密、存储与状态机在 C++ 侧，保证三端行为一致；网络库可用 Qt WebSocket + Protobuf（或内嵌 gRPC C++ 生成代码），SQLite 采用 `QSqlDatabase`。

## 2. 关键流程

- **登录与错连**：按 DNS/协商记录选择接入地域，调 ssoServer 认证得到 `access_token`、`home_region`、`terminal_session_id`；建连后由 clientGate 完成归属路由注册；GUI 不感知归属机房。
- **发送**：生成终端雪花 `sender_msg_id` → 写本地未确认队列 → 发 `ChatMessage`；收到 `ChatReply(accepted, msg_id)` 后关联本地记录；超时用同一 `sender_msg_id` 重试。
- **接收与排序**：`PushNotify` 触发按会话 `SyncQuery`；新消息进 500ms 缓冲，按 `msg_id` 排序键与尾部比较后单调追加 `display_seq`，迟到消息置于尾部并提示"有新消息"或触发历史拉取（概要设计 §5.1）。
- **多终端**：本机作为独立 `device_id + terminal_session_id`，与其他移动端并存；已读位置由服务端 `user_conv_cursors` 统一保存，断线重连后按游标接续。
- **文件**：通过 `FileReq` 获取预签名 URL 直传 Silo，消息体仅存 `resource_id`；下载走短期签名 CDN URL，不持久化完整地址到日志。

## 3. 本地存储与一致性

SQLite 表：`conversations`、`messages(msg_id UNIQUE, sender_msg_id, conv_key, payload, state, display_seq)`、`sync_cursors`、`pending_sends`、`state_events`、`file_cache`；**待处理请求与聊天消息分表**：`friend_requests(msg_id UNIQUE, operation, from_uid, to_uid, status, note, created_tm, handled_tm)` 与 `group_invites(msg_id UNIQUE, operation, inviter_uid, group_id, group_name, status, created_tm, handled_tm)`，以及 `request_cursors`（`friend_req_cursor`、`group_invite_cursor`），识别与同步规则见 15 §3.1。启动时按服务端 `high_watermark` 与本地游标对账；撤回/删除以墓碑更新 `state`，不物理删除，避免界面顺序跳动。

## 4. 异常与测试

- 网络断开/ gw 重启：指数退避重连任意健康网关，按游标补齐；未知 `biz_type` 显示"暂不支持的消息类型"。
- 使用 15 的 Python SDK 服务端用例驱动 PC 端联调：多端同步、离线补齐、大群倒序加载、错连场景、踢下线即时断连。
- 打包：各平台安装包不内嵌任何密钥；TLS 证书与配置由安装器/启动参数注入。
