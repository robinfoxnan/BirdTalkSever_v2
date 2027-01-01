# 02 ScyllaDB 详细设计

> 对应开发流程：概要设计 §11-2「私聊 2 类数据、个人消息列表（含系统通知）、个人私聊会话消息列表（uid + fid）、关注/粉丝表、群成员表、群消息表（含群通知）、群成员变更记录表」  
> 约束来源：概要设计 §6.1、§7.1；v1 基础：`v1/server/db/scylladb.go`、`scylladbchat.go`、`scylladbuser.go`、`scylladbgroup.go`、`scylladbuserop.go`、`scyllagroupop.go`  
> 核心边界：ScyllaDB 是消息与关系的**权威持久化**；按归属单元单写本机房集群，禁止跨机房直写；禁止全表扫描与临时二级索引。

## 1. Keyspace、副本与一致性

| Keyspace | 内容 | Replication（单机房） | 一致性策略 |
| -------- | ---- | --------------------- | ---------- |
| `chatdata` | 私聊会话视图/用户视图/会话列表、群消息、群通知、控制记录、幂等表 | `SimpleStrategy, RF=3`（主机房 3 节点，同 rack 感知用 `NetworkTopologyStrategy` 单 DC） | 权威写 `LOCAL_QUORUM`；派生用户视图写 `LOCAL_QUORUM`；读 `LOCAL_QUORUM`（历史冷读可 `LOCAL_ONE`） |
| `chatuser` | 关注、粉丝、双向好友、拉黑 | 同上 | 写 `LOCAL_QUORUM`，读 `LOCAL_QUORUM` |
| `chatgroup` | 群成员、用户所在群、群成员变更记录 | 同上 | 写 `LOCAL_QUORUM`，读 `LOCAL_QUORUM` |

- 每机房独立集群；同地域备机房通过异步复制/CDC 做灾备，不参与写 quorum；切换时手动提升并接受 RPO > 0。
- 消息表 compaction = `TimeWindowCompactionStrategy`（窗口 1 天，热数据 30 天，之后转冷归档）；关系表 = `LeveledCompactionStrategy`。
- 客户端驱动沿用 v1 `gocqlx`（`v1/server/db/scylladb.go`），v2 增加 `Consistency` 显式设置、超时与有界重试、按 `owner_epoch` 校验写前守卫。
- 分区桶 `bucket smallint`：避免单个热点分区无限增长。私聊 `bucket = hash(uid_a, uid_b) % 64`；用户视图 `bucket = hash(uid) % 64`；群消息 `bucket = hash(gid) % 16`；大群分段另加 `seg_id`。v1 `db.ComputePk(id) = int16(id)` 会把同一用户全部消息压进单分区，v2 改为桶 + 聚簇键。

## 2. 私聊：会话视图 + 用户视图（3 份物理记录）

按概要设计 §6.1 修正后的结论：普通两人私聊 = **1 份会话视图 + 2 份用户视图 = 3 份物理记录**。v1 用 `chatdata.pchat` + 物化视图 `chatdata.pchat_topic` 导致实际 4 份且 MV 维护代价高，v2 取消物化视图，显式写独立表。

### 2.1 会话视图（权威）

```sql
CREATE TABLE IF NOT EXISTS chatdata.p2p_conv_msg (
    bucket smallint,
    uid_a  bigint,      -- min(from_uid, to_uid)
    uid_b  bigint,      -- max(from_uid, to_uid)
    msg_id bigint,      -- 归属单元雪花 ID，DESC 聚簇
    sender_msg_id bigint,
    from_uid bigint,
    tm     bigint,      -- 服务端受理时间（毫秒）
    biz_type tinyint,
    sub_type int,
    enc_type tinyint,
    key_print bigint,
    ref_msg_id bigint,
    payload blob,       -- 业务消息体/密文
    params map<text,text>,
    state  tinyint,     -- 0=正常 1=撤回墓碑 2=删除墓碑
    PRIMARY KEY ((bucket, uid_a, uid_b), msg_id)
) WITH CLUSTERING ORDER BY (msg_id DESC)
  AND compaction = {'class':'TimeWindowCompactionStrategy','compaction_window_unit':'DAYS','compaction_window_size':'1'};
```

访问模式：按会话双向拉取历史（`WHERE bucket=? AND uid_a=? AND uid_b=? AND msg_id < ? LIMIT ?`）；撤回/删除以 `state` 墓碑更新，不物理删除；会话顺序与撤回判定以此表为准。

### 2.2 用户视图（可同步冗余）

```sql
CREATE TABLE IF NOT EXISTS chatdata.user_inbox (
    bucket smallint,    -- hash(owner_uid) % 64
    owner_uid bigint,   -- 消息副本归属用户（其 Home）
    peer_uid  bigint,   -- 会话对端；系统通知用固定 system_uid=1000
    msg_id    bigint,
    from_uid  bigint,
    tm        bigint,
    biz_type  tinyint,
    enc_type  tinyint,
    key_print bigint,
    ref_msg_id bigint,
    payload   blob,
    params    map<text,text>,
    state     tinyint,
    conv_seq  bigint,   -- 会话视图位置，用于判断是否落后
    PRIMARY KEY ((bucket, owner_uid, peer_uid), msg_id)
) WITH CLUSTERING ORDER BY (msg_id DESC)
  AND compaction = {'class':'TimeWindowCompactionStrategy','compaction_window_unit':'DAYS','compaction_window_size':'1'};
```

- 登录同步首选：`WHERE bucket=? AND owner_uid=? AND peer_uid=? AND msg_id > ? LIMIT 100`，按用户维度一次加载指定会话条目，不需要遍历所有会话（对应 v1 `chatdata.pchat_topic` 的设计意图）。
- 用户视图**不是权威**：若 `conv_seq` 落后于会话视图或与会话视图 `state` 不一致，按 `msg_id` + `conv_seq` 从 `p2p_conv_msg` 补齐；禁止据用户视图改写会话视图。
- 两位参与者分别归属不同 Cell/IDC 时，由 dataWriter 通过 interGate RPC 调目标 Home 的 `coreServer.PersistUserView`，目标机房幂等写本地 `user_inbox`；各目标单元独立记录写入进度，失败只重试未完成副本。

### 2.3 个人消息列表与会话列表（含系统通知）

```sql
-- 个人按时间轴的全量可同步条目（含私聊、系统通知），用于"登录后按 uid 加载指定条目"
CREATE TABLE IF NOT EXISTS chatdata.user_msg_list (
    bucket smallint,
    owner_uid bigint,
    msg_id bigint,
    conv_type tinyint,   -- 1=p2p 2=group 3=system
    peer_uid bigint,     -- p2p 对端 / system=1000
    gid      bigint,     -- group 时填写
    biz_type tinyint,
    payload  blob,
    state    tinyint,
    tm       bigint,
    PRIMARY KEY ((bucket, owner_uid), msg_id)
) WITH CLUSTERING ORDER BY (msg_id DESC)
  AND compaction = {'class':'TimeWindowCompactionStrategy','compaction_window_unit':'DAYS','compaction_window_size':'1'};

-- 会话列表摘要：按用户拉取最近的会话，避免遍历
CREATE TABLE IF NOT EXISTS chatdata.user_conv_list (
    bucket smallint,
    owner_uid bigint,
    last_msg_id bigint,  -- 会话最新 msg_id，DESC 排序
    conv_type tinyint,
    peer_uid bigint,
    gid      bigint,
    unread   bigint,
    read_position bigint,
    muted    tinyint,
    updated_tm bigint,
    PRIMARY KEY ((bucket, owner_uid), last_msg_id, conv_type, peer_uid, gid)
) WITH CLUSTERING ORDER BY (last_msg_id DESC);
```

系统通知（账号安全、审核结果、群公告触达）以 `conv_type=3, peer_uid=1000` 写入 `user_msg_list` 与 `user_inbox`，与普通私聊共用同步游标解释，不产生"未知空洞"。

### 2.4 幂等与控制记录

```sql
CREATE TABLE IF NOT EXISTS chatdata.msg_idem (
    bucket smallint,
    owner_uid bigint,       -- 发送者 uid
    sender_msg_id bigint,
    msg_id bigint,
    accepted_tm bigint,
    PRIMARY KEY ((bucket, owner_uid), sender_msg_id)
) WITH default_time_to_live = 7776000;  -- 90 天，足够覆盖客户端重试窗口

CREATE TABLE IF NOT EXISTS chatdata.msg_control (
    bucket smallint,
    gid    bigint,          -- 群聊填 gid，私聊填 0
    uid_a  bigint,
    uid_b  bigint,
    event_id bigint,        -- 状态事件雪花 ID
    msg_id bigint,          -- 目标消息；已读位置时为 0
    ctrl_type tinyint,      -- 1=撤回 2=删除墓碑 3=已读位置 4=权限变化
    read_position bigint,
    from_uid bigint,
    tm     bigint,
    params map<text,text>,
    PRIMARY KEY ((bucket, gid, uid_a, uid_b), event_id)
) WITH CLUSTERING ORDER BY (event_id DESC);
```

`msg_idem` 支持"相同 `sender_msg_id` 返回原 `msg_id`"（概要设计 §5.3）；`msg_control` 提供持久化控制记录，保证删除/撤回/权限变化后同步位点可解释。回执不修改消息正文，送达与已读只追加 `msg_control` 或更新 `user_conv_list.read_position` / `p2p_conv_msg.state`（仅状态字段，非正文）。

## 3. 群聊：一份逻辑消息 + 大群分段/读副本

```sql
-- 普通群/小群：按会话一份逻辑记录
CREATE TABLE IF NOT EXISTS chatdata.group_msg (
    bucket smallint,      -- hash(gid) % 16
    gid    bigint,
    seg_id bigint,        -- 普通群恒为 0；大群按时间段/分段拆分
    msg_id bigint,
    from_uid bigint,
    tm     bigint,
    biz_type tinyint,
    sub_type int,
    enc_type tinyint,
    key_print bigint,
    ref_msg_id bigint,
    payload blob,
    params map<text,text>,
    state  tinyint,       -- 墓碑
    PRIMARY KEY ((bucket, gid, seg_id), msg_id)
) WITH CLUSTERING ORDER BY (msg_id DESC)
  AND compaction = {'class':'TimeWindowCompactionStrategy','compaction_window_unit':'DAYS','compaction_window_size':'1'};

-- 群通知（公告、系统提示），与群消息分离，避免打扰主时间线
CREATE TABLE IF NOT EXISTS chatdata.group_notice (
    bucket smallint,
    gid    bigint,
    notice_id bigint,
    from_uid bigint,
    tm     bigint,
    payload blob,
    state  tinyint,
    PRIMARY KEY ((bucket, gid), notice_id)
) WITH CLUSTERING ORDER BY (notice_id DESC);

-- 大群分段索引：按时间段定位 seg_id，客户端从游标段向前逐段拉取
CREATE TABLE IF NOT EXISTS chatdata.group_msg_segment (
    bucket smallint,
    gid    bigint,
    seg_id bigint,        -- 时间分段编号（如按天/按 10 万条）
    min_msg_id bigint,
    max_msg_id bigint,
    replicas tinyint,     -- 热点分段物理读副本数 ≤3，仅同地域
    PRIMARY KEY ((bucket, gid), seg_id)
) WITH CLUSTERING ORDER BY (seg_id DESC);
```

- 大群（>500 人）仍只有一份逻辑权威消息，允许按 `seg_id` 拆物理分区或加热点读副本；**不按成员写扩散，不产生多个写所有者**。
- 分段触发阈值 2000 人、热点副本最大 3 副本、大群门槛 500 人均为 etcd 动态配置（概要设计 §2.2）。
- 用户侧的群关系与每会话游标放 `chatgroup.user_groups` 与 MongoDB `user_sync_cursors`，不发每人一份群消息正文。

## 4. 关系表（关注、粉丝、好友、拉黑、群成员、用户群、成员变更）

```sql
-- 关注 / 粉丝 / 双向好友：v1 以 uid1 为查询主体，v2 增加 bucket
CREATE TABLE IF NOT EXISTS chatuser.following (
    bucket smallint, uid1 bigint, uid2 bigint, tm bigint, nick text,
    PRIMARY KEY ((bucket, uid1), uid2)
);
CREATE TABLE IF NOT EXISTS chatuser.fans (
    bucket smallint, uid1 bigint, uid2 bigint, tm bigint, nick text,
    PRIMARY KEY ((bucket, uid1), uid2)
);
CREATE TABLE IF NOT EXISTS chatuser.friends (
    bucket smallint, uid1 bigint, uid2 bigint, tm bigint, nick text, label text, perm int,
    PRIMARY KEY ((bucket, uid1), uid2)
);
CREATE TABLE IF NOT EXISTS chatuser.block (
    bucket smallint, uid1 bigint, uid2 bigint, tm bigint, perm int,
    PRIMARY KEY ((bucket, uid1), uid2)
);

-- 群成员：按群查询；>2000 人按 member_seg 拆分
CREATE TABLE IF NOT EXISTS chatgroup.members (
    bucket smallint, member_seg smallint, gid bigint, uid bigint,
    role smallint, tm bigint, nick text,
    PRIMARY KEY ((bucket, member_seg, gid), uid)
);
-- 用户加入的群：按用户查询，登录时一次取群列表
CREATE TABLE IF NOT EXISTS chatgroup.user_groups (
    bucket smallint, uid bigint, gid bigint, role smallint, joined_tm bigint,
    PRIMARY KEY ((bucket, uid), gid)
);
-- 群成员变更记录：审批、邀请码、踢人、退群可追溯，对应 v1 chatuserop.groupop 成员部分
CREATE TABLE IF NOT EXISTS chatgroup.group_member_op (
    bucket smallint, gid bigint, event_id bigint, uid1 bigint, uid2 bigint,
    cmd tinyint, ret tinyint, invite_code bigint, tm bigint, detail text,
    PRIMARY KEY ((bucket, gid), event_id)
) WITH CLUSTERING ORDER BY (event_id DESC);

-- 好友操作记录（仅 FriendOperationType，按用户维度同步，对应 v1 chatuserop.userop 的好友申请部分）
CREATE TABLE IF NOT EXISTS chatuser.user_op_log (
    bucket smallint, uid1 bigint, event_id bigint, uid2 bigint,
    cmd tinyint, ret tinyint, mask int, usid bigint, tm bigint, draft blob,
    PRIMARY KEY ((bucket, uid1), event_id)
) WITH CLUSTERING ORDER BY (event_id DESC);
-- 用户收到的群邀请/群操作通知（按被邀请人查询，与好友记录分离，对应 GroupOpResult）
CREATE TABLE IF NOT EXISTS chatuser.group_invite_log (
    bucket smallint, uid1 bigint, event_id bigint, gid bigint, uid2 bigint,
    cmd tinyint, ret tinyint, usid bigint, tm bigint, draft blob,
    PRIMARY KEY ((bucket, uid1), event_id)
) WITH CLUSTERING ORDER BY (event_id DESC);
-- 群成员/入群申请操作记录（仅 GroupOperationType，群管理员按 gid 查询）
CREATE TABLE IF NOT EXISTS chatgroup.group_op_log (
    bucket smallint, gid bigint, event_id bigint, uid1 bigint, uid2 bigint,
    cmd tinyint, ret tinyint, usid bigint, tm bigint, draft blob,
    PRIMARY KEY ((bucket, gid), event_id)
) WITH CLUSTERING ORDER BY (event_id DESC);
```

## 5. 写入与读取流程要点

1. **私聊写入（归属会话单元）**：dataWriter 依次写 `p2p_conv_msg`（权威，LOCAL_QUORUM）→ 写本机 `user_inbox`/`user_msg_list`/`user_conv_list` → 对异地参与者通过 interGate RPC 调目标 Home `coreServer.PersistUserView` 幂等写 → 写 `fanout_direct` 推送提示。任一步失败由 MQ 重投，幂等键 `msg_id + owner_uid + peer_uid`。
2. **群聊写入（群会话 Home）**：dataWriter 写 `group_msg`（或大群 `seg_id`）→ 更新 `group_msg_segment` → 更新 `chatdata` 群通知（如有）→ 写 `fanout_group_small`/`fanout_group_large`。
3. **状态事件**：`msg_control` 追加 + 按需更新权威消息 `state` 字段（仅状态列）或 `user_conv_list.read_position`，不更改 `payload`。已读位置按 `read_position` 单调更新（CAS：`IF read_position < ?`）。
4. **同步查询**：coreServer 按 `SyncQuery.query_type` 选择表；私聊按 `user_inbox`/`user_msg_list` 增量，群聊按 `group_msg` + `group_msg_segment` 倒序，`QUERY_FRIEND_OP` 只读 `chatuser.user_op_log`（返回 `FriendOpResult`），`QUERY_GROUP_OP` 读 `chatgroup.group_op_log` 或 `chatuser.group_invite_log`（返回 `GroupOpResult`）；返回 `high_watermark` 为服务端确认位置，空洞用 `msg_control`、权限过滤结果或 `has_more=true + gap_reason` 解释。

## 6. 容量与迁移

- 写入放大：普通两人私聊 3 份物理记录；群聊 1 份逻辑记录（大群按分段/副本系数放大）；单机房写 QPS 按 5 万 msg/s 峰值估算并预留 3 倍突发。
- 冷热分层：热 30 天在 ScyllaDB 本地 SSD，温 1 年归档冷存储，冷数据按需回灌；删除与撤回为软删除墓碑，永不物理清理同步位点。
- v1 迁移：`pchat` → `p2p_conv_msg` + `user_inbox` + `user_msg_list`；`pchat_topic`（MV）废弃；`gchat` → `group_msg`；`following/fans/friends/block/members/uing/userop/groupop` 按新主键映射，双写 + 灰度切流 + 回滚窗口（概要设计 §2.2），由离线对账任务校验 3 份私聊记录一致后才切读。
