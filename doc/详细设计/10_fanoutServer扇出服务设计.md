# 10 fanoutServer 扇出服务详细设计

> 对应开发流程：概要设计 §11-10「fanout 扇出服务功能与模块划分；区分不同类型数据处理」  
> 约束来源：概要设计 §1.3、§3.5、§4.3、§6.2、§9、§12；v1 基础：`v1/server/core/chatmsghandler.go`（trySendMsgToUser / trySendMsgToMe）、`v1/server/db/rediskeys.go`（群在线分布）  
> 定位：消费 `fanout_*`，按私聊/小群/大群/跨区/状态分资源池执行实时推送；**推送是加速，不是可靠性底线**，丢失由客户端按游标补齐。

## 1. 两层架构与资源池隔离

```text
fanoutServer
├── 分发路由层 DispatchRouter
│   ├── 消费 fanout_direct / fanout_group_small / fanout_group_large / fanout_cross_region / fanout_state
│   ├── 策略接口 FanoutStrategy（by pool：direct / small / large / cross_region / state）
│   └── 目标解析：查本地 Redis route:term:{uid}:{tid}、route:idx:{uid}、group_online:*
└── 扇出执行器层 Executor（共用一套框架代码，配置+策略区分）
    ├── DirectExecutor   : 私聊 ≤5 终端，延迟优先，独立实例/线程池
    ├── SmallGroupExecutor : ≤500 人写扩散，按 gateway_id 批量打包 RPC
    ├── LargeGroupExecutor : >500 人读扩散/分段，按 Cell/成员段/网关分片并行，独立限流可降级
    ├── CrossRegionExecutor : 经 interGate 调目标地域 clientGate，与本地池隔离
    └── StateExecutor    : 撤回/已读/踢下线状态事件分发
```

私聊、小群、大群分别部署独立资源池（独立实例组 + 独立消费组 + 独立线程池），互不牵连；跨区任务进入 `fanout_cross_region`，避免专线抖动拖慢本地消费进度（概要设计 §3.5.2）。

## 2. 分发路由与目标解析

1. 从消息属性恢复 `trace context`，校验 `owner_id/owner_epoch`。
2. **私聊**：直接以 `ChatMessage.to_uid`（与 `receiver_uid` 等价）查 `route:idx:{to_uid}` 枚举在线 `terminal_session_id`，逐个查 `route:term:{to_uid}:{tid}` 得到 `gateway_id`、`instance_id`、`version`、`owner_epoch`、`region`；同时枚举 `from_uid` 其他在线终端（给自己多端同步）。
3. **小群**：读 `group_online:cnt:{gid}` 得到群成员分布的网关集合；对每个投递成员填 `to_uid`，按 `gateway_id` 分组后每网关只发一次批量 `DeliverPush`（内含 `to_uid + tid + visible_position` 列表），减少 RPC 次数。
4. **大群**：按 `group_msg_segment` 与成员分段遍历，每个下行副本填 `to_uid`；只推送 `PushNotify(visible_position)`，不携带消息正文；客户端按 `conv + visible_position` 走 `SyncQuery` 读扩散拉取。
5. **跨区**：目标 `region != 本地 region` 时投递 `fanout_cross_region`（或由 CrossRegionExecutor 经本地 interGate 转发到目标地域 interGate → 目标 clientGate）；分区键 `target_region + to_uid` 防跨区乱序。
6. **流量方向统计**：入站按 `from_uid → to_uid` 计数（群聊上行 `to_uid=0`，记 `from_uid → gid`），出站按每条下行副本的 `from_uid → to_uid` 累加消息数与字节数，供出站带宽独立评估与扩容（概要设计 §1.3）。
7. **归属兜底**：其他地域异步路由注册失败时，私聊推送一定在**归属地**执行下行推送并激发再次异步注册；群聊推送按用户归属地查询是否在线（概要设计 §3.3）。

## 3. 各类型处理策略

| 池 | Topic | 扇出方式 | 推送内容 | 限流与降级 |
| -- | ----- | -------- | -------- | ---------- |
| direct | `fanout_direct` | ≤5 终端逐终端送达 | 可直接带 `ChatMessage` 或 `PushNotify`，延迟优先 | 单用户突发令牌桶；超限转 `PushNotify` |
| small | `fanout_group_small` | 写扩散，按网关批量打包 | `PushNotify + visible_position` | 批量上限 100 目标/包；包大小上限 64KB |
| large | `fanout_group_large` | 读扩散/分段，按 Cell/成员段/网关并行 | 仅 `PushNotify` | 令牌桶 + 并发上限；过载时只允许高优先级群，其余仅落持久化不做实时提示 |
| cross_region | `fanout_cross_region` | interGate RPC | 同 direct/small 策略 | 超时 500ms、熔断 10s；失败入延迟重试或死信，不阻塞本地池 |
| state | `fanout_state` | 按事件目标定向 | `StateEvent`（撤回/已读/踢下线） | 踢下线为最高优先级；已读位置乱序旧事件直接丢弃 |

## 4. 推送失败与陈旧路由清理

- 目标 clientGate 返回 `ROUTE_MISS`（本地连接表查无 `uid + tid`）或 RPC 超时：按 `tid + version + instance_id` 调用 `coreServer.UnregisterRoute` 清理陈旧项，并清除 `group_online` 对应计数；**不要求客户端重发**。
- 推送失败不撤销 Accepted 状态；客户端重连或切网关后按 MongoDB/ScyllaDB 持久化游标执行 `SyncQuery` 补齐，因此在线提示允许不准（概要设计 §4.3、§8.2）。
- 推送重试有界：`fanout_direct` 最多 8 次、`fanout_group_*` 最多 5 次、`fanout_cross_region` 最多 5 次，指数退避后进入 `%DLQ%cg_fanout_*`；DLQ 必须告警并人工/补偿处理。
- `group_online:cnt` 允许短暂偏高，clientGate 本地连接表是最终校验闸门；推送逐成员日志汇总为计数上报，避免日志淹没 VictoriaLogs（概要设计 §12.4）。

## 5. 幂等与顺序

- 推送幂等键：`msg_id + terminal_session_id`；状态事件幂等键 `event_id` + `read_position` 单调检查。重复消费不得重复下发消息或回退已读位置。
- 群消息按 `group_id` 分区消费，配合客户端 `display_seq` 缓冲窗口与迟到消息处理（概要设计 §5.1）解决多网关 `msg_id` 到达乱序。
- 投递与持久化解耦：dataWriter 先写权威消息，再写 fanout Topic；即便 fanout 滞后，消息在 `Persisted` 后即可被同步接口读取。

## 6. 可观测与验收

- Span：`fanout.Consume` → `fanout.ResolveRoute` → `RPC.ClientGate.DeliverPush` 或 `RPC.InterGate.Forward`；标签 `pool`、`gid`、`target_region`、`gateway_id`。
- Metrics：分 Topic 扇出耗时/吞吐、路由未命中率、跨区 RPC 超时率/熔断次数、DLQ 增长、每消息平均目标终端数（监控群扇出放大）。
- 告警：扇出堆积持续增长、死信速率 > 0、跨区超时率/熔断超阈值、归属地路由注册失败率升高（见 19）。
- 验收：私聊单消息 ≤5 终端送达、小群按网关批量打包、大群过载降级后离线成员可拉取补齐、跨区抖动不影响私聊池、陈旧 `instance_id` 路由被清理且不误删新连接。
