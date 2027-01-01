# 01 用户消息协议 Proto 详细设计

> 对应开发流程：概要设计 §11-1「用户消息协议 proto 设计，包括登录、认证、用户管理、通信簿管理、群组管理、群成员管理、聊天消息、扩展等」  
> v1 基础：`v1/proto/msg.proto`、`v1/proto/user.proto`、`v1/doc/具体实现.md`  
> 结论：v2 不兼容 v1 协议帧，但完整复用其业务动作语义（用户/好友/群/聊天/查询/文件六类）、DH 握手思路与错误分类。

## 1. 协议分层与传输约定

```text
客户端 ── WSS(TLS1.3) ── clientGate      : client/v2.proto (Envelope + Payload)
clientGate ── Kitex(GRPC transport) ── ssoServer/coreServer : rpc/sso.proto, rpc/core.proto
dataWriter/fanoutServer ── RocketMQ ── 消费端 : 消息体为 Protobuf 二进制，属性透传 traceparent
fanoutServer → interGate → 目标地域 clientGate : rpc/intergate.proto
```

- 帧格式：`[4 字节大端长度][Envelope 序列化字节]`，单帧默认上限 64KB（文件走带外 HTTP/Silo，不再带内传文件二进制）；沿用 `v1/server/core/encoderbin.go` 的定长头思路。
- 序列化：Protobuf3；JS/TS 端 `int64` 全部 `[jstype = JS_STRING]`（沿用 v1 约定）。
- 加密分层：WSS 负责传输加密；`MsgKeyExchange` 保留用于 v1 兼容的免密凭据与端到端会话密钥协商；`MsgChat.payload` 为业务密文时服务端不解密。
- 链路字段：每个请求包在 gRPC Metadata / MQ Properties 携带 `trace_id`(W3C traceparent)、`request_id`、`uid`、`terminal_session_id`、`device_id`、`protocol_version`、`region`、`owner_id`、`owner_epoch`。

## 2. 通用信封 Envelope

```protobuf
syntax = "proto3";
package birdtalk.v2;
option go_package = "birdtalk/v2/pb;pb";

// 业务域：入口按此字段做第一层分发，老客户端不传默认为 IM
enum BizDomain {
  BIZ_DOMAIN_UNSPECIFIED = 0; // 默认按 IM 处理
  BIZ_DOMAIN_IM = 1;
  BIZ_DOMAIN_COMMUNITY = 2;   // 社区扩展，见 13
  BIZ_DOMAIN_SYSTEM = 3;
}

enum ComMsgType {
  MSG_T_UNUSED = 0;
  MSG_T_HELLO = 1;
  MSG_T_HEARTBEAT = 2;
  MSG_T_ERROR = 3;
  MSG_T_KEY_EXCHANGE = 4;
  MSG_T_AUTH = 5;             // 登录、刷新、退出、踢下线（对接 ssoServer）
  MSG_T_CHAT = 11;
  MSG_T_CHAT_REPLY = 12;
  MSG_T_SYNC_QUERY = 13;
  MSG_T_SYNC_RESULT = 14;
  MSG_T_STATE_EVENT = 15;     // 撤回/删除/已读/权限变更事件
  MSG_T_PUSH_NOTIFY = 16;     // 服务端下行新消息提示
  MSG_T_FILE_REQ = 21;        // 上传授权、下载签名（带外传输）
  MSG_T_FILE_RESP = 22;
  MSG_T_USER_OP = 31;           // 用户管理请求（账号资料）
  MSG_T_USER_OP_RET = 32;
  MSG_T_FRIEND_OP = 33;         // 好友操作/通信簿请求
  MSG_T_FRIEND_OP_RET = 34;     // 好友操作/通信簿结果
  MSG_T_GROUP_OP = 35;          // 群组管理 / 群成员管理请求
  MSG_T_GROUP_OP_RET = 36;
  MSG_T_EXT = 100;            // 扩展业务透传
}

message Msg {
  int32 version = 1;                 // 协议版本，v2 = 2；不匹配返回 ERR_VERSION
  BizDomain biz_domain = 2;          // 入口分发
  int64 tm = 3 [jstype = JS_STRING]; // 毫秒时间戳
  ComMsgType msg_type = 4;
  int32 sub_type = 5;                // MSG_T_EXT 时由扩展模块定义
  string request_id = 6;             // 客户端请求 ID，用于链路追踪与去重
  int64 key_print = 7 [jstype = JS_STRING]; // 0=不加密；非0=应用密钥指纹
  OwnerRef owner = 8;                // 客户端缓存的归属信息，可为空
  oneof body {
    bytes cipher = 11;               // 密钥协商后二次加密的 MsgPlain 字节流
    MsgPlain plain = 12;
  }
}

message OwnerRef {
  string owner_id = 1;               // 如 cn_hz:p2p_conv:100086
  uint64 owner_epoch = 2;
}

message MsgPlain {
  oneof message {
    MsgHello hello = 1;
    MsgHeartBeat heartbeat = 2;
    MsgError error = 3;
    MsgKeyExchange key_exchange = 4;
    MsgAuth auth = 5;
    MsgAuthResult auth_result = 6;
    
    ChatMessage chat = 11;
    ChatReply chat_reply = 12;
    SyncQuery sync_query = 13;
    SyncResult sync_result = 14;
    StateEvent state_event = 15;
    PushNotify push_notify = 16;
    FileReq file_req = 21;
    FileResp file_resp = 22;
    UserOpReq user_op = 31;
    UserOpResult user_op_ret = 32;
    FriendOpReq friend_op = 33;         // 好友操作请求消息
    FriendOpResult friend_op_ret = 34;   // 好友操作结果消息
    GroupOpReq group_op = 35;
    GroupOpResult group_op_ret = 36;
    bytes ext_payload = 100;
  }
}
```

**版本策略**：`version` 不一致直接返回 `ERR_VERSION` 并携带服务端最低/最高支持版本；字段只增不删、不复用 tag；老客户端遇到未知 `biz_type`/`ComMsgType` 时展示降级文案"暂不支持的消息类型"。

## 3. 握手、心跳、密钥交换与认证

```protobuf
message MsgHello {
  string client_id = 1;       // 客户端标识
  string version = 2;
  string platform = 3;        // android/ios/web/pc/bot
  string stage = 4;           // client_hello / server_hello
  int64 key_print = 5  [jstype = JS_STRING];    // 共享密钥指纹，如果存在则免登录
  int64 pub_print = 7  [jstype = JS_STRING];    // 自己的公钥指纹（不绑定具体算法），也可用于公私钥登录
  string region_hint = 6;     // 客户端期望接入地域（DNS/协商记录）
  string key_algo = 8;        // 客户端首选非对称算法：rsa_2048 / ecdsa_p256 / ed25519 / sm2
  map<string, string> params = 30; // check_token_data、lang、country_code、supported_key_algos、dh_curves
}

message MsgHeartBeat {
  int64 tm = 1 [jstype = JS_STRING];
  int64 last_ack_msg_id = 2 [jstype = JS_STRING]; //  Used for keepalive/liveness only，同步游标另走 SyncQuery
}

// 非对称算法能力：身份验签与密钥封装/协商可分别选择，不再限定 RSA
enum PubKeyAlgo {
  PUB_KEY_ALGO_UNSPECIFIED = 0;
  RSA_2048 = 1;      // RSA-PSS(SHA-256) 验签；RSA-OAEP 封装（兼容 v1 客户端）
  ECDSA_P256 = 2;    // ECDSA P-256 + SHA-256 验签；配合 ECDH P-256 封装
  ED25519 = 3;       // Ed25519 验签；配合 X25519 封装
  SM2 = 4;           // SM2 签名/加密（可选，需国密合规场景开启）
}
enum DhCurve {
  DH_CURVE_UNSPECIFIED = 0;
  DH_P256 = 1;       // ECDH P-256
  DH_X25519 = 2;     // X25519
}

// 沿用 v1 四阶段 DH 握手，算法由双方协商；服务端用协商的签名算法防中间人
message MsgKeyExchange {
  int64 key_print = 1 [jstype = JS_STRING];
  int64 pub_print = 2 [jstype = JS_STRING];  // 对端公钥指纹 = SHA256(alg_id || SPKI_DER) 低 64 位
  int32 stage = 3;            // 1..4
  bytes temp_key = 4;         // 临时密钥封装密文：RSA-OAEP 或 ECDH-ES/HKDF 派生 AEAD
  bytes pub_key = 5;          // 临时 DH 公钥（SPKI / raw 32B）
  string enc_type = 6;        // chacha20 / aes-ctr / twofish
  string status = 7;          // ok / fail
  string detail = 8;
  string key_algo = 9;        // 协商后的身份签名算法，见 PubKeyAlgo
  string dh_curve = 10;       // 协商后的密钥协商曲线，见 DhCurve
  bytes nonce = 11;           // 一次性挑战串，防重放
  bytes signature = 12;       // 对 nonce|pub_key|temp_key|key_print 的签名（按 key_algo 验签）
}

enum AuthMode {
  AUTH_MODE_UNSPECIFIED = 0;
  AUTH_MODE_PASSWORD = 1;
  AUTH_MODE_EMAIL_CODE = 2;
  AUTH_MODE_PHONE_CODE = 3;
  AUTH_MODE_REFRESH = 4;
  AUTH_MODE_KEYPRINT = 5;     // v1 免密指纹凭据
  AUTH_MODE_PUBKEY = 6;       // 公私钥签名登录（用户/机器人通用，见 15）
  AUTH_MODE_BOT_CODE = 7;     // 机器人授权码
}

message MsgAuth {
  AuthMode mode = 1;
  string account = 2;         // uid / username / email / phone / bot_id
  string credential = 3;      // 口令哈希输入 / 验证码 / refresh_token；公私钥登录时为 base64 签名串
  string device_id = 4;
  string client_id = 5;
  string action = 6;          // login / challenge / refresh / logout / kick_device
  int64 target_session_id = 7 [jstype = JS_STRING]; // kick_device 目标
  map<string, string> params = 30; // 公私钥登录携带 key_algo、pub_print、nonce、signature
}

message MsgAuthResult {
  string result = 1;          // ok / waitcode / fail
  string status = 2;          // loginok / needlogin / unregok / disabled / waitcode
  string access_token = 3;    // 服务端签发，绑定 uid+terminal_session_id+device_id
  string refresh_token = 4;
  int64 uid = 5 [jstype = JS_STRING];
  int64 terminal_session_id = 6 [jstype = JS_STRING];
  int64 expires_at = 7 [jstype = JS_STRING];
  string home_region = 8;     // 用户归属地域，供客户端缓存
  string nonce = 9;           // action=challenge 时下发的一次性挑战串（TTL 60s）
  map<string, string> params = 30;
}
```

**多算法公私钥规范**（不绑定 RSA）：
- 身份验签支持 `rsa_2048`(RSA-PSS/SHA-256)、`ecdsa_p256`、`ed25519`（`sm2` 可选）；密钥协商曲线支持 `p256`、`x25519`；`enc_type` 仍为对称算法（chacha20/aes-ctr/twofish）。双方通过 `MsgHello.key_algo`、`params.supported_key_algos`、`params.dh_curves` 协商，取交集并优先 `ed25519 + x25519`。
- 公钥统一以 SPKI（X.509 SubjectPublicKeyInfo）PEM/DER 提交与存储；`pub_print = SHA-256(alg_id || SPKI_DER)` 低 64 位，跨算法不碰撞。`-----BEGIN PUBLIC KEY-----` 这类 PEM 头本身**不携带算法信息**，但解析 SPKI DER 的 ASN.1 `AlgorithmIdentifier` OID 即可确定密钥类型与曲线（`1.2.840.113549.1.1.1` RSA、`1.2.840.10045.2.1` EC + `1.2.840.10045.3.1.7` P-256、`1.3.101.112` Ed25519、`1.3.101.110` X25519、SM2 `1.2.156.10197.1.301`）；OpenSSL 可用 `openssl pkey -pubin -in pub.pem -text -noout` 查看。OID 只说明密钥类型，不规定用途（同一 RSA 密钥可用于 PSS 验签或 OAEP 封装；ECDSA P-256 与 ECDH P-256 用途不同），因此 `key_algo`/`dh_curve` 仍需显式协商并与 OID 解析结果交叉校验，不一致返回 `ERR_PUB_PRINT`。PKCS#1 `-----BEGIN RSA PUBLIC KEY-----`（无 OID）仅作 v1 兼容导入，导入时统一转换为 SPKI 存储。
- DH 握手四阶段沿用 v1：临时密钥封装按协商算法选择 RSA-OAEP 或 ECDH-ES/HKDF 派生 AEAD；`signature` 由本端私钥对 `nonce|pub_key|temp_key|key_print` 签名，对端按 `key_algo` 验签，防中间人且防重放。
- 公私钥登录采用挑战-应答：`MsgAuth(action=challenge)` 领取 `nonce` → 客户端按 `key_algo` 对 `nonce|device_id|account` 签名 → `MsgAuth(action=login, mode=AUTH_MODE_PUBKEY, params={key_algo, pub_print, nonce, signature})`；服务端按 `pub_print` 查公钥并选用对应算法验签。

`MsgAuthResult` 复用在 `MSG_T_AUTH` 下行帧中；令牌撤销与强推下线由 `StateEvent`（`STATE_KICK_OFFLINE`）承载，clientGate 收到后立即关闭 TCP/WSS。

## 4. 用户管理、通信簿与群组管理

沿用 `v1/proto/user.proto` 的六类消息结构（31~36）：**用户管理、好友/通信簿、群组管理各自有独立的请求与结果消息**，不互相替代，避免把好友语义混进用户或群组操作导致含义不清。命令号按域拆分为 `UserOperationType`、`FriendOperationType`、`GroupOperationType`。

```protobuf
enum UserOperationType {
  USER_NONE = 0;
  REGISTER_USER = 1;
  UNREGISTER_USER = 2;
  DISABLE_USER = 3;
  RECOVER_USER = 4;
  SET_USER_INFO = 5;
  REAL_NAME_VERIFICATION = 6;
  FIND_USER = 9;
}

message UserInfo {
  int64 user_id = 1 [jstype = JS_STRING];
  string user_name = 2;
  string nick_name = 3;
  string email = 4;
  string phone = 5;
  string gender = 6;
  int32 age = 7;
  string region = 8;          // 资料地区，非机房归属
  string icon = 9;
  string intro = 10;
  int64 follows = 11 [jstype = JS_STRING];
  int64 fans = 12 [jstype = JS_STRING];
  string home_region = 13;    // 用户数据归属地
  map<string, string> params = 20;   // status、friendaddmode、friendaddanswer、pwd_hash 等
  map<string, string> privacy = 21;
}

message UserOpReq {
  UserOperationType operation = 1;
  UserInfo user = 2;
  int64 send_id = 3 [jstype = JS_STRING];
  int64 msg_id = 4 [jstype = JS_STRING];  // 服务端转发时填写
  map<string, string> params = 5;         // mode/value/permission/memo/code 等
}
message UserOpResult {
  UserOperationType operation = 1;
  string result = 2;          // ok / reject / question / wait / fail
  string status = 3;          // waitcode / needlogin / ok
  repeated UserInfo users = 4;
  int64 send_id = 5 [jstype = JS_STRING];
  int64 msg_id = 6 [jstype = JS_STRING];
  map<string, string> params = 7;
}

// 好友/通信簿操作类型：数值与 v1/proto/user.proto 中对应条目保持一致
enum FriendOperationType {
  FRIEND_NONE = 0;
  ADD_FRIEND = 10;              // 申请好友
  APPROVE_FRIEND = 11;          // 同意/拒绝/忽略好友申请
  REMOVE_FRIEND = 12;           // 删除好友
  BLOCK_FRIEND = 13;            // 拉黑
  UNBLOCK_FRIEND = 14;          // 解除拉黑
  SET_FRIEND_PERMISSION = 15;   // 设置好友权限掩码
  SET_FRIEND_MEMO = 16;         // 设置好友备注
  LIST_FRIENDS = 17;            // 双向好友列表
  LIST_FOLLOWS = 18;            // 关注列表
  LIST_FANS = 19;               // 粉丝列表
}

// 好友操作请求消息
message FriendOpReq {
  FriendOperationType operation = 1;  // 申请好友、同意好友、删除好友、屏蔽好友等
  UserInfo user = 2;                  // 目标用户；LIST_* 时为分页起始游标
  int64 send_id = 3 [jstype = JS_STRING]; // 客户端发送 ID，转发时用于去重
  int64 msg_id = 4 [jstype = JS_STRING];  // 服务端转发时填写
  map<string, string> params = 5;     // mode/value/permission/memo/cursor 等
}

// 好友操作结果消息
message FriendOpResult {
  FriendOperationType operation = 1;
  string result = 2;                  // ok / reject / question / fail
  UserInfo user = 3;                  // 消息发起者
  repeated UserInfo users = 4;        // 涉及的用户信息列表
  int64 send_id = 5 [jstype = JS_STRING];
  int64 msg_id = 6 [jstype = JS_STRING];
  map<string, string> params = 7;     // 列出好友时候，这里服务端告知limit
}

// 群组管理 / 群成员管理操作
message GroupMember {
  int64 user_id = 1 [jstype = JS_STRING];
  string nick = 2;
  string icon = 3;
  string role = 4;            // o(群主)/a(管理员)/r(只读)/u(读写)
  string home_region = 5;     // 用户归属地
  int64 group_id = 6 [jstype = JS_STRING];
  map<string, string> params = 7;
}
message GroupInfo {
  int64 group_id = 1 [jstype = JS_STRING];
  repeated string tags = 2;
  string group_name = 3;
  string group_type = 4;      // chat / channel
  int64 member_count = 5;     // 群规模，供 clientGate 选 ingress Topic
  string home_region = 6;
  map<string, string> params = 7; // visibility、jointype、joinquestion、joinanswer、brief、icon
}

enum GroupOperationType {
  GROUP_NONE = 0;
  GROUP_CREATE = 1;
  GROUP_DISSOLVE = 2;
  GROUP_SET_INFO = 3;
  GROUP_KICK_MEMBER = 4;
  GROUP_INVITE_REQUEST = 5;
  GROUP_INVITE_ANSWER = 6;
  GROUP_JOIN_REQUEST = 7;
  GROUP_JOIN_ANSWER = 8;
  GROUP_QUIT = 9;
  GROUP_ADD_ADMIN = 10;
  GROUP_DEL_ADMIN = 11;
  GROUP_TRANSFER_OWNER = 12;
  GROUP_SET_MEMBER_INFO = 13;
  GROUP_SEARCH = 14;
  GROUP_SEARCH_MEMBER = 15;
  GROUP_LIST_IN = 16;
}
message GroupOpReq {
  GroupOperationType operation = 1;
  GroupMember req_mem = 2;
  GroupInfo group = 3;
  repeated GroupMember members = 4;
  int64 send_id = 6 [jstype = JS_STRING];
  int64 msg_id = 7 [jstype = JS_STRING];
  map<string, string> params = 8;
}
message GroupOpResult {
  GroupOperationType operation = 1;
  GroupMember req_mem = 2;
  string result = 3;          // ok / refuse / wait / fail
  string detail = 4;
  GroupInfo group = 5;
  int64 send_id = 6 [jstype = JS_STRING];
  int64 msg_id = 7 [jstype = JS_STRING];
  repeated GroupMember members = 8;
  repeated GroupInfo groups = 10;
  map<string, string> params = 9;
}
```

**消息与命令域对应关系**（严格一一对应，不交叉复用）：

| ComMsgType | oneof 字段 | 请求/结果消息 | 命令枚举 |
| ---------- | ---------- | ------------- | -------- |
| `MSG_T_USER_OP` / `MSG_T_USER_OP_RET` | `user_op` / `user_op_ret` | `UserOpReq` / `UserOpResult` | `UserOperationType` |
| `MSG_T_FRIEND_OP` / `MSG_T_FRIEND_OP_RET` | `friend_op` / `friend_op_ret` | `FriendOpReq` / `FriendOpResult` | `FriendOperationType` |
| `MSG_T_GROUP_OP` / `MSG_T_GROUP_OP_RET` | `group_op` / `group_op_ret` | `GroupOpReq` / `GroupOpResult` | `GroupOperationType` |

**请求类通知（好友申请、群邀请、入群申请）的方向与识别约定**：
- 在线投递：服务端把请求以对应结果消息下行——好友申请走 `MSG_T_FRIEND_OP_RET(FriendOpResult{operation=ADD_FRIEND, result="wait"/"question"})`，群邀请/入群申请走 `MSG_T_GROUP_OP_RET(GroupOpResult{operation=GROUP_INVITE_REQUEST / GROUP_JOIN_REQUEST, result="wait"/"question"})`；`msg_id` 为服务端操作日志的 `event_id`，`send_id` 为请求方原始 `send_id`；`params["direction"] = "in"` 表示待本人处理，`"out"` 表示自己发出的申请回执。
- 离线补齐：`SyncQuery(query_type=QUERY_FRIEND_OP)` 返回 `SyncResult.friend_op_list`（`FriendOpResult`），`SyncQuery(query_type=QUERY_GROUP_OP, conv.group_id=0)` 返回 `SyncResult.group_op_list`（`GroupOpResult`，本人收到的群邀请）；`group_id > 0` 时为群管理员查询入群申请（见 11 §4）。
- 客户端识别顺序：先按 `ComMsgType` / `SyncResult` 列表域区分"好友请求"与"群请求"，再按 `operation`（`ADD_FRIEND=10`、`GROUP_INVITE_REQUEST=5`、`GROUP_JOIN_REQUEST=7`…）和 `params["direction"]` 区分待办方向；**不进入聊天消息表**，单独落本地待处理请求表（见 15/16/17）。
- 处理应答：`FriendOpReq(APPROVE_FRIEND)`、`GroupOpReq(GROUP_INVITE_ANSWER)` 或 `GROUP_JOIN_ANSWER`，在 `params["ref_event_id"]` 带回原 `msg_id`，服务端更新操作日志 `ret` 并向双方推送终态结果。

**权限掩码**（沿用 `v1/doc/具体实现.md` §2.3.12，低 16 位表示自己给对方的权限，高 16 位表示对方给自己的权限）：`PermissionMaskFriend/Chat/ViewInfo/ViewArt/Add/ViewLoc/Exist`；`Exist` 位置 1 其余为 0 表示拉黑。好友申请策略 `friendaddmode = direct|require|reject|question`，入群策略 `jointype = any|invite|admin|question`。

## 5. 聊天消息、回执、同步与状态事件

```protobuf
enum ChatType { CHAT_TYPE_NONE = 0; CHAT_TYPE_P2P = 1; CHAT_TYPE_GROUP = 2; CHAT_TYPE_SYSTEM = 3; }
enum BizType {                      // 业务类型编码在消息体内，不拆 Topic
  BIZ_TEXT = 0;
  BIZ_IMAGE = 1;
  BIZ_VOICE = 2;
  BIZ_VIDEO = 3;
  BIZ_FILE = 4;
  BIZ_RECALL = 5;                   // 撤回：控制记录，不占新消息序号
  BIZ_KEY_EXCHANGE = 6;             // 会话密钥协商
  BIZ_SYSTEM_NOTICE = 7;            // 群成员变更/解散等系统通知；sub_type = GroupOperationType
  BIZ_GROUP_NOTICE = 8;             // 群公告与群信息变更；sub_type = GroupOperationType
  BIZ_PLUGIN = 100;                 // sub_type 区分插件
}
enum EncryptType { ENC_PLAIN = 0; ENC_CUSTOM = 1; ENC_CHACHA20 = 2; ENC_TWOFISH = 3; ENC_AES = 4; }
enum MsgPriority { PRIORITY_LOW = 0; PRIORITY_NORMAL = 1; PRIORITY_HIGH = 2; }

message ConversationKey {
  ChatType chat_type = 1;
  int64 peer_uid = 2 [jstype = JS_STRING];   // P2P 对方 uid；自己发自己时等于自己
  int64 group_id = 3 [jstype = JS_STRING];   // 群聊 gid
}

message ChatMessage {
  int64 sender_msg_id = 1 [jstype = JS_STRING]; // 终端雪花 ID，必填，用于幂等
  int64 msg_id = 2 [jstype = JS_STRING];        // 服务端归属单元分配，Accepted 时返回
  int64 from_uid = 3 [jstype = JS_STRING];
  ConversationKey conv = 4;
  int64 tm = 5 [jstype = JS_STRING];            // 服务端受理时间
  string device_id = 6;
  int64 terminal_session_id = 7 [jstype = JS_STRING];
  BizType biz_type = 8;
  int32 sub_type = 9;
  bytes payload = 10;                           // 文本/媒体 JSON/二进制；端到端加密时为密文
  MsgPriority priority = 11;
  int64 ref_msg_id = 12 [jstype = JS_STRING];   // 引用/撤回目标
  EncryptType enc_type = 13;
  int64 key_print = 14 [jstype = JS_STRING];
  int64 to_uid = 15 [jstype = JS_STRING];       // 本次投递的目标用户 uid（见下方流向约定）
  map<string, string> params = 30;              // 文件 resource_id、short_url、扩展字段
}
```

**`to_uid` 语义与数据流向约定**（新增字段，tag=15 追加，不改动既有 tag）：
- **私聊**：`to_uid` 为接收方 uid（自己发自己时等于自己），必填；归属单元校验 `to_uid == conv.peer_uid`，不一致返回 `ERR_MSG_CONTENT`。clientGate 直接以 `to_uid` 作为 `ingress_direct` 分区键，dataWriter 用它定位接收方的 `user_inbox`/用户副本归属。
- **群聊上行**：`to_uid = 0`，用 `conv.group_id` 表示会话，入口按 `gid` 选 `ingress_group_small`/`ingress_group_large`。
- **群聊下行/扇出副本**：fanoutServer 按群成员为每个投递目标构造下行消息时填入该成员的 `to_uid`；跨区任务按 `target_region + to_uid` 分区路由。
- **流量与带宽统计**：`from_uid → to_uid` 是唯一的流量方向标签，按 `(from_uid, to_uid, biz_type)` 累加入站/出站消息数与字节数；群聊出站带宽按每个下行副本的 `to_uid` 分别计量，与概要设计 §1.3"出站带宽独立评估、分别扩容"对齐。

#### 5.1 群公告与群成员变更的通知表达

两类事件**用 `ChatMessage` 作为统一通知载体投递给在线端和同步链路，但权威状态另存**：群公告权威在 `chatdata.group_notice`，成员变更权威在 `chatgroup.group_member_op` 与 `chatgroup.members`/`chatgroup.user_groups`（见 02、09 §4）。`ChatMessage` 只是可重建的通知视图，允许不占普通消息未读计数。

**`sub_type` 不另立编号，直接取 `GroupOperationType` 的整数值**（即 `(int32)GroupOperationType`，与 `GroupOpReq.operation` 一一对应，唯一真源）：

| `biz_type` | `sub_type`（= `GroupOperationType`） | 含义 | 权威落表 |
| ---------- | ----------------------------------- | ---- | -------- |
| `BIZ_GROUP_NOTICE = 8` | `GROUP_SET_INFO = 3` | 发布/修订/撤销群公告（由 `params["notice_action"]=publish\|update\|revoke` 区分） | `chatdata.group_notice` |
| `BIZ_SYSTEM_NOTICE = 7` | `GROUP_INVITE_REQUEST = 5` / `GROUP_INVITE_ANSWER = 6` | 邀请入群与应答 | `chatgroup.user_op_log` / `chatuser.group_invite_log` |
| `BIZ_SYSTEM_NOTICE = 7` | `GROUP_JOIN_REQUEST = 7` / `GROUP_JOIN_ANSWER = 8` | 申请入群与审批 | `chatgroup.group_op_log` |
| `BIZ_SYSTEM_NOTICE = 7` | `GROUP_QUIT = 9`、`GROUP_KICK_MEMBER = 4` | 退群、踢人 | `chatgroup.group_member_op` |
| `BIZ_SYSTEM_NOTICE = 7` | `GROUP_ADD_ADMIN = 10` / `GROUP_DEL_ADMIN = 11` / `GROUP_TRANSFER_OWNER = 12` | 管理员变更、转让群主 | `chatgroup.group_member_op` |
| `BIZ_SYSTEM_NOTICE = 7` | `GROUP_SET_MEMBER_INFO = 13`、`GROUP_DISSOLVE = 2` | 成员资料变更、解散群 | `chatgroup.group_member_op` / MongoDB `groups` |

示例 1 —— 群主发布公告（`sub_type=GROUP_SET_INFO=3`，上行 `to_uid=0`；下行由 fanoutServer 为每个成员填 `to_uid`）：
```protobuf
Msg {
  version: 2, biz_domain: BIZ_DOMAIN_IM, msg_type: MSG_T_CHAT,
  plain_msg: { chat: {
    sender_msg_id: 9007199254741001,   // 客户端生成，用于幂等
    msg_id: 0,                          // 服务端归属单元分配
    from_uid: 100086,                   // 群主 uid
    to_uid: 0,                          // 群聊上行固定 0
    conv: { chat_type: CHAT_TYPE_GROUP, group_id: 20001 },
    biz_type: BIZ_GROUP_NOTICE, sub_type: 3,   // GroupOperationType.GROUP_SET_INFO
    payload: "{\"notice_id\":9007199254742001,\"text\":\"本周六 20:00 语音会议\",\"pinned\":true}",
    params: { "notice_action": "publish" }
  }}
}
```
示例 2 —— 管理员踢出成员（`sub_type=GROUP_KICK_MEMBER=4`，系统账号 `from_uid=1000`，沿用 v1 `<10000` 系统账号约定）：
```protobuf
Msg {
  version: 2, biz_domain: BIZ_DOMAIN_IM, msg_type: MSG_T_CHAT,
  plain_msg: { chat: {
    msg_id: 1966080000123,              // 服务端分配；离线端按游标同步同一条
    from_uid: 1000,                     // 系统账号
    to_uid: 0,
    conv: { chat_type: CHAT_TYPE_GROUP, group_id: 20001 },
    biz_type: BIZ_SYSTEM_NOTICE, sub_type: 4,  // GroupOperationType.GROUP_KICK_MEMBER
    payload: "{\"event_id\":1966080000122,\"op_uid\":100086,\"target_uid\":100099,\"reason\":\"violation\"}",
    params: { "display_text": "管理员 100086 将 100099 移出群聊" }
  }}
}
```
在线端经 `PushNotify(visible_position=msg_id)` 触发 `SyncQuery` 拉取；离线端登录按 `group_notice` / `group_member_op` + 游标补齐同一视图。成员变更同时发 `StateEvent(STATE_PERMISSION_CHANGED)` 使被踢者刷新权限，避免只靠聊天提示做权限判断。

```protobuf
message ChatReply {
  int64 msg_id = 1 [jstype = JS_STRING];
  int64 sender_msg_id = 2 [jstype = JS_STRING];
  string result = 3;          // accepted / rejected
  string detail = 4;
  int64 accepted_tm = 5 [jstype = JS_STRING];
  int64 delivered_tm = 6 [jstype = JS_STRING];
  int64 read_tm = 7 [jstype = JS_STRING];
  ConversationKey conv = 8;
  map<string, string> params = 30;
}

enum SyncDirection { SYNC_FORWARD = 0; SYNC_BACKWARD = 1; SYNC_BETWEEN = 2; }
enum QueryDataType {
  QUERY_CHAT_DATA = 0;
  QUERY_CHAT_REPLY = 1;
  QUERY_FRIEND_OP = 2;
  QUERY_GROUP_OP = 3;
  QUERY_STATE_EVENT = 4;
}

message SyncQuery {
  QueryDataType query_type = 1;
  ChatType chat_type = 2;
  ConversationKey conv = 3;
  SyncDirection direction = 4;
  int64 from_msg_id = 5 [jstype = JS_STRING];   // 游标（不含）
  int64 to_msg_id = 6 [jstype = JS_STRING];     // BETWEEN 上界
  int32 limit = 7;                             // 默认 100，上限 200
  map<string, string> params = 30;             // device_sync_cursor、known_high_watermark
}

message SyncResult {
  QueryDataType query_type = 1;
  ConversationKey conv = 2;
  SyncDirection direction = 3;
  int64 high_watermark = 4 [jstype = JS_STRING]; // 服务端确认的持久化位置
  bool has_more = 5;
  repeated ChatMessage chat_list = 11;
  repeated ChatReply reply_list = 12;
  repeated StateEvent state_list = 13;
  repeated FriendOpResult friend_op_list = 14;
  repeated GroupOpResult group_op_list = 15;
  map<string, string> params = 30;               // gap_reason: deleted|permission|cutoff
}

enum StateEventType {
  STATE_UNSPECIFIED = 0;
  STATE_DELIVERED = 1;
  STATE_READ = 2;               // 也可提交会话级已读位置 read_position
  STATE_RECALL = 3;
  STATE_DELETE = 4;             // 本地删除，仅本端/本设备可见时由客户端处理；服务端删除为墓碑
  STATE_PERMISSION_CHANGED = 5;
  STATE_KICK_OFFLINE = 6;       // 强制下线，携带 terminal_session_id
}
message StateEvent {
  int64 event_id = 1 [jstype = JS_STRING];       // 雪花 ID，幂等与排序
  StateEventType type = 2;
  int64 msg_id = 3 [jstype = JS_STRING];         // 目标消息（已读位置时为 0）
  int64 read_position = 4 [jstype = JS_STRING];  // 会话级已读位置，防回退
  ConversationKey conv = 5;
  int64 from_uid = 6 [jstype = JS_STRING];
  int64 tm = 7 [jstype = JS_STRING];
  int64 terminal_session_id = 8 [jstype = JS_STRING];
  map<string, string> params = 30;
}

message PushNotify {
  int64 msg_id = 1 [jstype = JS_STRING];
  ConversationKey conv = 2;
  BizType biz_type = 3;
  int64 visible_position = 4 [jstype = JS_STRING]; // 提示客户端来拉取的位点
  int64 tm = 5 [jstype = JS_STRING];
  string owner_id = 6;
}
```

**关键语义**：
- 发送方上行只带 `sender_msg_id`，`msg_id = 0`；重复提交相同 `sender_msg_id` 返回原 `msg_id`（Accepted 语义，不重复落库）。
- `ChatReply` 的 `accepted_tm` 仅代表写入归属单元本地持久化 MQ；`delivered_tm`/`read_tm` 由接收端通过 `StateEvent` 上报后再分发回发送方。
- `StateEvent` 只追加状态或会话级已读位置，不修改消息正文；乱序旧已读位置不得导致 `read_position` 回退。
- `PushNotify` 是"来拉取"的轻量提示，不是消息本体；客户端按 `conv + visible_position` 调用 `SyncQuery`，靠持久化位点兜底，允许推送丢失。

#### 5.2 为什么新增这两个消息，以及怎么用

v1 没有独立的状态事件与推送提示：`v1/proto/msg.proto` 用 `MsgChatReply` 的 `sendOk/recvOk/readOk` 表达回执、用 `ChatMsgType.DELETE` 伪装成聊天消息表达撤回，在线时由 `v1/server/core/chatmsghandler.go` 的 `trySendMsgToUser` **直接把完整 `MsgChat` 推到对端管道**。v2 把"状态变更"和"新消息提示"拆开，以支撑千万连接、大群读扩散和推送与持久化解耦：

| 消息 | 职责 | 可靠性 | 服务端落点 |
| ---- | ---- | ------ | ---------- |
| `StateEvent` | 只追加状态或控制，不占新消息序号、不改正文：`DELIVERED`/`READ`/`RECALL`/`DELETE`/`PERMISSION_CHANGED`/`KICK_OFFLINE` | 可靠，按 `event_id` 幂等 | `chatdata.msg_control`、`user_conv_cursors` / `user_sync_cursors`，经 `fanout_state` 分发 |
| `PushNotify` | 几十字节的"有新数据，来拉取"提示，只带 `conv + visible_position` | 允许丢失/重复/乱序，不是可靠性底线 | 不落库；由 `fanout_*` 投递，丢失由 `SyncQuery` 按游标补齐 |

典型使用流程：

1. **新消息实时到达（PushNotify）**：dataWriter 写权威消息成功 → 写 `fanout_direct`/`fanout_group_small`/`fanout_group_large` → fanoutServer 按 `to_uid` 查 `route:term` → 调 `CoreGateService.DeliverPush` 下发 `PushNotify{msg_id, conv, biz_type, visible_position=msg_id, owner_id}` → 客户端发 `SyncQuery(query_type=QUERY_CHAT_DATA, conv, from_msg_id=本地游标)` 拉取真实 `ChatMessage`。离线/跨区推送失败都不影响，重连后按持久化游标同步即可。
2. **送达与已读（StateEvent）**：接收端提交 `StateEvent{type=STATE_DELIVERED}` 或 `{type=STATE_READ, msg_id=0, read_position=<会话已读位置>}` → clientGate 直达归属 coreServer，以 CAS 单调推进 `read_position`（乱序旧值丢弃）并写 `msg_control(ctrl_type=3)` → `fanout_state` 把状态事件推给发送方各在线终端，对应 `ChatReply.delivered_tm/read_tm`。
3. **撤回/删除（StateEvent + BIZ_RECALL）**：发送者上行 `ChatMessage{biz_type=BIZ_RECALL, ref_msg_id=目标msg_id}` → dataWriter 写 `msg_control(ctrl_type=1/2)`，仅更新权威消息 `state` 列（不物理删 `payload`）→ `fanout_state` 推 `StateEvent{type=STATE_RECALL/STATE_DELETE, msg_id=目标msg_id}` 给相关在线端；离线端登录 `SyncQuery(QUERY_STATE_EVENT)` 拿到墓碑，同步位点连续可解释。
4. **权限变化与强制下线（StateEvent）**：拉黑/禁言发 `STATE_PERMISSION_CHANGED`（立即失效 `cache:friend`）；ssoServer 撤销终端发 `STATE_KICK_OFFLINE{terminal_session_id}`，clientGate 收到后关闭该连接，同账号其他终端不受影响。

## 6. 文件请求（带外传输）

```protobuf
message FileReq {
  string action = 1;          // request_upload / complete_upload / request_download
  string file_name = 2;
  int64 file_size = 3 [jstype = JS_STRING];
  string hash_type = 4;       // sha256
  string hash_code = 5;       // 秒传凭据，沿用 v1 FileInfo.HashCode
  string mime_type = 6;
  int64 owner_ref = 7 [jstype = JS_STRING]; // 0=通用，uid=私聊文件，gid=群文件
  int32 chunk_index = 8;
  int32 chunk_count = 9;
  map<string, string> params = 30;
}
message FileResp {
  string result = 1;          // ok / sameok / chunkok / fileok / fail
  string detail = 2;
  string resource_id = 3;     // Silo 对象 ID，消息体 params["resource_id"] 引用
  string upload_url = 4;      // 预签名 PUT，直传 Silo
  string download_url = 5;    // CDN 短期签名 URL（绑定 uid + 过期时间）
  int64 expires_at = 6 [jstype = JS_STRING];
  map<string, string> params = 30;
}
```
下载签名沿用 `v1/server/core/filetoken.go` 的 AES-GCM token 思路，明文为 `expires|uid|resource_id`，服务端/CDN 回源校验；日志禁止输出完整 URL。

**Silo 上传的加密策略（明确决策）**：
- **传输层**：客户端预签名 PUT 与 CDN GET 全程 HTTPS/TLS 1.3，网络上不存在明文传输。
- **落盘默认（推荐）**：Silo 桶开启 **SSE-KMS（服务端加密，密钥由 KMS 托管并定期轮换）**，客户端仍直传原始文件字节，对象落盘为密文，Silo/CDN 回源对授权请求透明解密。这样不影响 SHA256 秒传、内容审核（`audit_event`/审核任务需读取明文）与 CDN 分发；`hash_code` 为明文 SHA256。
- **可选端到端加密**：私密文件可在客户端用 AES-256-GCM 加密后再 PUT（密钥经 `BIZ_KEY_EXCHANGE` 或带外协商，服务端不持有），`params["enc_mode"] = "client_e2ee"`；此时 `hash_code` 为**密文哈希**（只支持相同密文秒传），服务端无法做内容审核与缩略图，仅做元数据/大小审核，CDN 分发密文由客户端解密。
- **不使用 SSE-C**：SSE-C 要求每次 PUT/GET 附带客户密钥，CDN 回源需传递密钥，风险与复杂度高。
- 文件服务在 `FileReq.params` 中声明 `enc_mode`（`server_sse` 默认 / `client_e2ee`），MongoDB `file_meta` 记录 `enc_mode` 与 KMS 密钥版本（不记录密钥本体），详见 03 §6。

## 7. 错误码

```protobuf
enum ErrCode {
  ERR_NONE = 0;
  ERR_VERSION = 1;            // 协议版本不匹配
  ERR_KEY_PRINT = 2;          // 密钥指纹不存在/失效
  ERR_REDIRECT = 3;           // 引导重连其他网关或地域
  ERR_WRONG_PWD = 4;
  ERR_WRONG_CODE = 5;
  ERR_PUB_PRINT = 6;          // 公钥指纹不存在/不匹配（兼容 v1 ERR_RSA_PRINT=6）
  ERR_TEMP_KEY = 7;
  ERR_ENC_TYPE = 8;
  ERR_SERVER_INSIDE = 9;
  ERR_STAGE = 10;
  ERR_PUBLIC_KEY = 11;
  ERR_KEY_CONFLICT = 12;
  ERR_CHECK_DATA = 13;
  ERR_MSG_CONTENT = 14;
  ERR_NOT_LOGIN = 15;
  ERR_NOT_PERMISSION = 16;
  ERR_DISABLED = 17;
  ERR_DELETED = 18;
  ERR_EMAIL = 19;
  ERR_PHONE = 20;
  ERR_NOT_FRIEND = 21;
  ERR_RATE_LIMIT = 22;        // 用户/IP/机器人配额超限
  ERR_BUSY = 23;              // 有界队列或下游熔断，明确繁忙
  ERR_OWNER_EPOCH_STALE = 24; // 归属已切换，需刷新归属路由
  ERR_OWNER_UNAVAILABLE = 25; // 归属查询失败或归属机房不可达
  ERR_IDEMPOTENT_REPLAY = 26; // 重复 sender_msg_id，携带原 msg_id 在 params
  ERR_BIZ_UNSUPPORTED = 27;   // 未知 biz_type / biz_domain
}
message MsgError {
  int32 code = 1;             // ErrCode
  string detail = 2;
  int64 send_id = 3 [jstype = JS_STRING];
  int64 msg_id = 4 [jstype = JS_STRING];
  map<string, string> params = 9; // min_version/max_version/owner_id/msg_id 等
}
```
错误码 1~21 与 `v1/proto/msg.proto` 的 `ErrorMsgType` 一一对应，22~27 为 v2 新增分布式场景错误。

## 8. 内部 RPC Service 定义（stub）

```protobuf
service SsoService {                              // ssoServer，见 07
  rpc Auth(AuthRequest) returns (AuthResponse);
  rpc VerifyToken(VerifyTokenRequest) returns (VerifyTokenResponse);
  rpc Refresh(RefreshRequest) returns (AuthResponse);
  rpc RevokeSession(RevokeRequest) returns (RevokeResponse);
}
service CoreGateService {                         // clientGate 暴露给 fanoutServer 下行推送，见 08
  rpc DeliverPush(DeliverPushRequest) returns (DeliverPushResponse);
  rpc KickOffline(KickOfflineRequest) returns (KickOfflineResponse);
}
service CoreService {                             // coreServer，见 11
  rpc GetOwnerRoute(OwnerRouteRequest) returns (OwnerRouteResponse);
  rpc RegisterRoute(RouteRegisterRequest) returns (RouteRegisterResponse);
  rpc UnregisterRoute(RouteUnregisterRequest) returns (RouteUnregisterResponse);
  rpc SyncQuery(SyncQueryRequest) returns (SyncQueryResponse);
  rpc PersistUserView(PersistUserViewRequest) returns (PersistUserViewResponse);
  rpc GetGroupMeta(GroupMetaRequest) returns (GroupMetaResponse);
}
service InterGateProxy {                          // interGate，见 12
  rpc Forward(ForwardRequest) returns (ForwardResponse);
}
```
所有 RPC 请求公共头 `RpcContext { trace_id, request_id, uid, terminal_session_id, device_id, protocol_version, source_region, owner_id, owner_epoch }`，Kitex/gRPC 拦截器自动注入与传播 W3C `traceparent`。

## 9. 功能测试清单（Python SDK 驱动，见 15）

1. Hello/DH 四步握手/鉴权：正常登录、错误版本、错误指纹、token 过期刷新、单终端踢下线不影响其他终端。
2. 用户与通信簿：注册、查找、加好友四种策略、备注与权限掩码、拉黑与解除、好友/粉丝分页。
3. 群组：创建/解散/踢人/邀请码/入群审批/转让群主/搜索、成员变更日志。
4. 私聊：`sender_msg_id` 重放返回同一 `msg_id`、`to_uid` 与 `conv.peer_uid` 不一致被拒、离线补齐、乱序 `display_seq`、撤回墓碑、已读位置不回退。
5. 群聊：小群扇出、大群读扩散、多网关 `msg_id` 乱序、群通知同步。
6. 错连：用户在华南接入但归属华中，验证跨区 RPC 查询与写入、owner_epoch 切换后旧请求被拒。
7. 扩展：未知 `biz_type` 降级、`biz_domain=community` 分流不写 IM MQ。
