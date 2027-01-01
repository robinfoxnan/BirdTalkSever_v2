# 19 APM 可观测与联调清单

> 横切文档：概要设计 §12「APM 可观测与运维」与各详细设计文档中埋点约定的汇总  
> 核心原则：**Trace、Metrics、Log 在定义服务接口与编码阶段同步埋点**，通过 `trace_id` 贯通；异常与错误必须通过结构化日志上报，禁止静默吞错。

## 1. 技术栈与职责

| 信号 | 采集/上报 | 存储与查询 | 展示/告警 |
| ---- | --------- | ---------- | --------- |
| Metrics | DPVS Agent 共享内存；RocketMQ Broker `:5557` Exporter；ScyllaDB/Redis Exporter；服务自身埋点 | VictoriaMetrics（单节点起步，vmagent 抓取） | Grafana 面板 + vmalert |
| Logs | 标准库 `log/slog`（JSON 输出）+ OTel bridge 自动注入 `trace_id`；Promtail/Vector 采集 | VictoriaLogs（Loki 兼容推送端点） | Grafana 数据源 + Derived Fields 跳转 |
| Trace | OpenTelemetry SDK，W3C `tracecontext` 传播 | Jaeger + Elasticsearch（后续可切 VictoriaTraces） | Grafana Jaeger 数据源 |

## 2. 各服务必埋 Span 与错误字段

| 服务/阶段 | Span 名 | 必带属性 | 必报错误日志上下文 |
| --------- | ------- | -------- | ------------------ |
| clientGate | `clientGate.Recv` → `clientGate.ResolveOwner` → `clientGate.WriteIngressMQ` | `uid`、`terminal_id`、`biz_domain`、`topic`、`owner_epoch` | `code`、`msg_id`、`sender_msg_id`、`owner_id` |
| ssoServer | `sso.Auth`、`sso.VerifyToken`、`sso.RevokeSession` | `uid`、`terminal_session_id`、`login_region`、`mode` | `code`、`jti`、`ip`（不含口令/令牌） |
| interGate | `interGate.Forward` | `target_region`、`target_service`、`method`、`code` | `code`、`trace_id`、`source_region`、`target_region` |
| dataWriter | `dataWriter.Consume` → `Scylla.WriteConv`、`Scylla.WriteUserView`、`RPC.PersistUserView`、`Redis.Update`、`MQ.WriteFanout` | `msg_id`、`owner_id`、`biz_type`、`topic` | `code`、`msg_id`、`owner_epoch`、`target_region` |
| fanoutServer | `fanout.Consume` → `fanout.ResolveRoute` → `RPC.ClientGate.DeliverPush` / `RPC.InterGate.Forward` | `pool`、`gid`、`target_region`、`gateway_id` | `code`、`msg_id`、`uid`、`target_region` |
| coreServer | `core.SyncQuery`、`core.RegisterRoute`、`core.PersistUserView` | `query_type`、`chat_type`、`cache_hit`、`gap_reason`、`region` | `code`、`uid`、`owner_id` |

**传播约束**：
- Kitex/gRPC 的 OTel 拦截器自动传播 W3C `traceparent`，联调清单必须验证跨 Kitex 与 gRPC 交界 trace 不分裂；
- RocketMQ 消息属性透传 `traceparent`，消费端从消息头恢复 trace context，不新建孤立 trace；
- 所有日志用 `slog.InfoContext(ctx, ...)` / `ErrorContext`，输出 JSON 字段含 `level`、`ts`、`msg`、`trace_id`、`span_id`、`service`、`region`；高频扇出逐成员日志汇总为计数。

## 3. 关键指标清单

| 维度 | 指标 | 来源 |
| ---- | ---- | ---- |
| 接入层 | 在线连接数、建连/断连速率、登录耗时 P99、写 MQ 失败率、发送队列拒绝数 | clientGate / ssoServer |
| 路由 | 本地 Redis 命中率、未命中跨区查询次数、异步注册失败重试数、陈旧路由清理数 | coreServer / fanoutServer |
| MQ | 各 Topic 消费堆积、消费延迟、死信增长、重试速率 | RocketMQ Broker `:5557` |
| 扇出 | 私聊/小群/大群分 Topic 扇出耗时、每消息平均目标终端数、跨区 RPC 超时率/熔断次数 | fanoutServer |
| 存储 | ScyllaDB 读写延迟、MongoDB 事务耗时、Redis 内存与碎片率、Silo 请求延迟 | 各 Exporter |
| DPVS | 网关负载分数、Maglev 重建次数/失败次数、权重震荡、Agent 心跳 | DPVS Agent 共享内存导出 |
| 可靠性 | Accepted→Persisted→Delivered 各阶段延迟、同步缺口修复次数、`ERR_OWNER_EPOCH_STALE` 次数 | 全链路 |
| 流量方向 | 按 `from_uid → to_uid`（群聊下行按每成员 `to_uid`）统计入站/出站消息数与字节数，按地域、Gateway、`biz_type` 聚合，用于出站带宽评估与扩容（概要设计 §1.3） | clientGate / dataWriter / fanoutServer → `stat_event` |

## 4. 告警规则（vmalert + Alertmanager）

- Maglev 重建失败 > 0（立即告警）；DPVS Agent 心跳超时 > 3s（静态权重降级告警）；
- 任一网关负载分数持续 > 80 超过 10s；
- 扇出 Topic 消费堆积持续增长 / 死信速率 > 0；
- 跨区 RPC 超时率或熔断触发次数超阈值；
- 归属地路由注册失败率 > 阈值（直接影响登录成功率与推送可达性）；
- 消息发送 P99 延迟突增（从指标面板下钻到 Trace）。

## 5. 关联与排查闭环

1. Metrics → Trace：应用指标埋点附带 exemplar（含 `trace_id`），Grafana 面板可跳 Jaeger；
2. Trace → Log：Jaeger 数据源配置 Trace to logs，按 `trace_id` 查 VictoriaLogs；
3. Log → Trace：VictoriaLogs 配置 Derived Fields，从日志行 `trace_id` 跳 Jaeger；
4. 闭环演练：注入一个跨区写入故障，要求 3 分钟内由告警 → 面板 → Trace → 日志定位到具体服务、目标机房与错误码。

## 6. 分阶段联调验收清单

| 阶段 | 联调内容 | 通过标准 |
| ---- | -------- | -------- |
| 协议 + 存储（01~06） | Python SDK 读写各表/缓存/MQ、etcd watch 生效 | schema 一致、幂等键生效、无全表扫描 |
| 认证与接入（07/08） | 登录、多终端、限流、归属路由解析 | 归属注册失败登录失败、Accepted 仅在本地 MQ 确认后返回 |
| 写入与扇出（09/10/11） | 私聊 3 份记录、群聊单份、撤回/已读、离线补齐 | 重复消费无双写、路由失效后同步兜底成功 |
| 跨区（12） | 错连查询/写入、跨区推送、trace 传播 | 不直连对端存储/MQ，trace 不分裂，熔断有效 |
| 切换与治理（06/14） | `owner_epoch` 提升、灰度配置、死信补偿 | 旧请求被拒无双写，配置秒级生效可回滚 |
| 扩展与客户端（13~18） | `biz_type`/`biz_domain`、SDK、PC/Android | 未知类型降级、PC/移动与 SDK 行为一致 |

日志禁令（贯穿所有阶段）：不得记录消息正文、访问令牌、私钥、完整文件地址（概要设计 §10）。
