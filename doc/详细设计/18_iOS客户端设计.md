# 18 iOS 客户端详细设计（TODO）

> 对应开发流程：概要设计 §11-18「iOS: TODO」  
> 状态：**尚未启动**，本文仅记录规划边界与前置依赖，不形成实现约束。

## 1. 规划范围

- 语言与框架：Swift + SwiftUI（待确认最低支持系统版本）。
- 网络层：URLSession WebSocketTask（WSS/TLS 1.3）或成熟第三方库，复用 01 协议的 `[4B 长度][Envelope]` 帧与 Protobuf 生成代码。
- 本地存储：SwiftData/Core Data 或 SQLite，保存会话、消息、`high_watermark`、待确认 `sender_msg_id`、`device_id` 与令牌（Keychain）。
- 业务语义：与 16（PC）、17（Android）完全一致——多终端会话、Accepted/Persisted/Delivered/Read 状态、`display_seq` 缓冲窗口、未知 `biz_type` 降级、按游标补齐。

## 2. 前置依赖与待决项

1. 01 协议冻结、07 ssoServer 与 08 clientGate 联调通过；
2. 15 Python SDK 完成服务端功能测试基线；
3. APNs 推送与本地通知策略（与"PushNotify 仅作提示、拉取兜底"语义对齐）；
4. 端到端加密密钥的 Keychain 托管与多设备同步策略；
5. App Store 合规要求（内容审核接口对接 14 的审核处置链路）。

启动开发时按 16/17 的章节结构补全模块划分、关键流程、异常与验收用例。
