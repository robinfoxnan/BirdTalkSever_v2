# 09 dataWriter 持久化服务详细设计

> 对应开发流程：概要设计 §11-9「dataWriter 持久化服务功能与模块划分；同版本需区分处理不同类型数据的逻辑，包括消息删除和撤回」  
> 约束来源：概要设计 §3.5、§5.2、§5.3、§6.1、§6.2、§6.4、§7.3；v1 基础：`v1/server/core/chatmsghandler.go`（私聊双写、群聊单写、撤回）、`v1/server/db/scylladbchat.go`  
> 定位：归属 IDC 内的消息落库与视图扩散消费者；**每个归属单元只有一个有效写入所有者**，写前校验 `owner_epoch`。

## 1. 模块划分与消费组

```text
dataWriter
├── ConsumerDirect   : cg_dw_direct     ← ingress_direct
├── ConsumerSmall    : cg_dw_group_small ← ingress_group_small
├── ConsumerLarge    : cg_dw_group_large ← ingress_group_large
├── ConsumerState    : cg_fanout_state / 状态与回执处理（独立组）
├── HandlerRegistry  : 按 biz_type 分发（Handler: Text/Media/Recall/Delete/Notice/Plugin）
├── ConvWriter       : 写权威会话视图（p2p_conv_msg / group_msg / msg_control）
├── ViewDiffuser     : 私聊用户视图扩散（本机房直接写，异地经 interGate RPC）
├── CacheUpdater     : 更新 Redis cache:group / user_conv_list / 摘要
├── FanoutProducer   : 写 fanout_direct / fanout_group_small / fanout_group_large / fanout_state / fanout_cross_region
└── SideProducer     : 写 audit_event / stat_event（旁路审核与统计，见 3.6/6.5）
```

## 2. 私聊写入链路（会话视图 + 2 份用户视图）

```text
1. 消费 ingress_direct，从消息属性恢复 trace context，校验 owner_id/owner_epoch
2. 幂等登记：msg_idem(uid=from_uid, sender_msg_id) 不存在则插入 (sender_msg_id→msg_id)
   —— 已存在则直接提交位点，不重复写库、不重复产生未读数/回执
3. 权限校验（归属侧执行）：checkFriendPermission(from_uid, to_uid, PermissionMaskChat)
   不通过 → 写 StateEvent(拒绝) 并 ACK，不发消息
4. ConvWriter：写 chatdata.p2p_conv_msg（LOCAL_QUORUM，wwww 权威），state=0
5. ViewDiffuser：为 from_uid 与 to_uid 各写一份 chatdata.user_inbox + user_msg_list + user_conv_list
   - 同 Home：本地写
   - 异地 Home：经 interGate RPC 调目标机房 coreServer.PersistUserView，
     目标机房按 (msg_id, owner_uid, peer_uid) 幂等写本地 ScyllaDB 并写本地 fanout_direct
   - 每份副本独立记录进度，失败只重试未完成副本，不影响其他副本
6. CacheUpdater：更新 Redis 会话摘要与未读数（可重建，失败告警不回滚权威消息）
7. FanoutProducer：写 fanout_direct（key=to_uid，消息体保留 from_uid/to_uid），携带 visible_position=msg_id
8. SideProducer：异步发 audit_event / stat_event（按 from_uid→to_uid 打流量标签）；提交消费位点
```

**关键约束**：会话视图是唯一权威；用户视图落后时以 `conv_seq` 与 `msg_id` 判定补齐；实时推送与用户视图扩散解耦——不要求先写完全部用户副本才发在线提示（概要设计 §6.1-6）。

## 3. 群聊写入链路（按规模分流策略）

```
ingress_group_small (≤500)：
  1. 幂等 + 群成员/禁言权限校验（归属群 Home）
  2. 写 chatdata.group_msg（seg_id=0，一份逻辑记录，LOCAL_QUORUM）
  3. 更新 chatdata.user_conv_list 的群会话摘要（仅游标/摘要，不写正文副本）
  4. 写 fanout_group_small（key=gid）——扇出层按网关批量打包推送
  5. 写 audit_event

ingress_group_large (>500)：
  1. 同上幂等与权限校验
  2. 按动态配置 seg_id（时间段/条数分段）写 chatdata.group_msg，并更新 group_msg_segment
     热点分段可配置 ≤3 个同地域读副本，仍只有一个写所有者
  3. 按 Cell/成员段/网关分片写 fanout_group_large（或 fanout_cross_region）
  4. 独立限流；过载时只推在线提示并降级非关键通知，离线成员靠游标拉取
```

群成员变更（入群/退群/踢人/角色变化）与群公告分别写权威表 `chatgroup.group_member_op`、`chatdata.group_notice`；再按 01 §5「群公告与群成员变更的通知表达」生成 `BIZ_GROUP_NOTICE` / `BIZ_SYSTEM_NOTICE` 类型的 `ChatMessage` 作为可重建的通知视图写入群会话摘要并触发扇出，同时产生 `fanout_state` 事件（如 `STATE_PERMISSION_CHANGED`）；不把成员变更当成普通消息正文复制给每人，也不以该通知作为权限判定的依据。

## 4. 删除、撤回与回执（同版本区分处理）

| 类型 | 处理逻辑 | 存储影响 | 扇出 |
| ---- | -------- | -------- | ---- |
| `BIZ_RECALL` 撤回 | 校验发起者权限（发送者本人或群主/管理员）与时间窗；按 `ref_msg_id` 写 `msg_control(ctrl_type=1)`，并仅更新权威消息 `state=1` 状态列 | 不删除 `payload`，墓碑可解释同步位点；用户视图按 `conv_seq` 对齐补齐 | `fanout_state` 事件 `STATE_RECALL` |
| `BIZ_DELETE` 删除（服务端侧） | 写 `msg_control(ctrl_type=2)` 墓碑；只影响同步解释，不物理删除 | 同上，控制记录永久保留 | `fanout_state` 事件 `STATE_DELETE` |
| 送达回执 | 校验 `msg_id` 存在；追加状态，单调更新 `delivered_position` | `msg_control` / `user_conv_list.delivered_position`，不改正文 | `fanout_state` → 发送者终端 |
| 已读回执 | 按会话级 `read_position` CAS 单调更新（`IF read_position < ?`），乱序旧回执丢弃 | `user_conv_cursors.read_position` + `msg_control(ctrl_type=3)` | `fanout_state` → 发送者终端 |
| 权限变化 | 拉黑/解除/禁言写入关系变更后发事件，使各端同步过滤结果 | `chatuser.block` / `msg_control(ctrl_type=4)`；立即失效 `cache:friend` | `fanout_state` 事件 `STATE_PERMISSION_CHANGED` |

## 5. 幂等、顺序与失败处理

- **幂等键汇总**：消息 `msg_id`；去重 `from_uid + sender_msg_id`；用户视图 `msg_id + owner_uid + peer_uid`；状态事件 `event_id`；已读位置单调 CAS。重复消费不得产生多份消息、重复未读数或重复回执。
- **顺序**：小群按 `group_id` 分区顺序消费，保证同群入库顺序；私聊按 `receiver_uid` 分区；跨机房副本写入按 `msg_id` 幂等，允许乱序到达。
- **失败策略**：DB 写失败/跨区 RPC 失败返回消费失败，Broker 重投；有界重试（16 次指数退避）后进入 `retry_delay`，仍失败进 `%DLQ%cg_dw_*` 并告警；**不自动回灌主队列**，由补偿任务按原 `msg_id` 幂等处理。
- **写前 epoch 守卫**：消费时比对消息 `owner_epoch` 与 etcd 当前归属；epoch 已提升则拒绝写入并投递 `audit_event(owner_stale_rejected)`，防止旧所有者双写。

## 6. 旁路消费（审核、统计）

旁路 Topic 分为 `audit_event`（`cg_audit`：内容审核，按 `biz_type` 过滤文本/图片资源 ID）与 `stat_event`（`cg_stat`：消息量、扇出量、延迟统计），位点互不影响；审核结果不阻塞核心入库与推送，命中违规时通过状态链路执行撤回/禁言。

## 7. 可观测与验收

- Span：`dataWriter.Consume` → 子 Span `Scylla.WriteConv`、`Scylla.WriteUserView`、`RPC.PersistUserView`、`Redis.Update`、`MQ.WriteFanout`；携带 `msg_id`、`owner_id`、`biz_type`。
- Metrics：各消费组堆积/延迟、写入失败率、跨区副本重试数、死信数量、撤回处理耗时。
- 验收：同一 `msg_id` 重复投递只产生 3 份私聊物理记录；异地用户视图通过 interGate RPC 落库且失败可局部重试；撤回/删除后同步返回墓碑且位点连续；旧 `owner_epoch` 写入被拒；死信不自动回灌。
