# 12 interGate 内部跨区网关详细设计

> 对应开发流程：概要设计 §11-12「interGate 内部跨区网关是一个通用的类型的 RPC 代理，通过本地 etcd 注册的服务来发现可用的服务，然后透传」  
> 约束来源：概要设计 §3.2.2、§3.3、§7.4、§8.1、§12.2；v1 基础：无（单机版无跨区调用）  
> 定位：把"发现"和"调用"收拢到一层；源机房服务只需指定目标 `region` 与逻辑服务名，不维护远端实例列表、不感知对端扩缩容。

## 1. 部署形态与透明代理模型

- 每个地域部署本地 `interGate` 集群，并在 etcd 注册为稳定入口；跨区调用方可调用**本机房 interGate**（推荐，近端接入）或直接调**目标地域 interGate 稳定入口**。
- 目标 `region` 由请求显式指定，或由 `owner_id`/`target_uid` 解析得到；跨区只做业务 RPC 转发，**不代理数据库/MQ/Redis 协议**。
- 通用透传：`InterGateProxy.Forward(ForwardRequest)` 携带 `target_region`、`target_service`、`method`、`payload`、`RpcContext`；不做任何业务逻辑，只做鉴权、服务发现、负载均衡、熔断与 trace 传播。

```protobuf
message ForwardRequest {
  string target_region = 1;      // cn_hz / cn_sn / cn_hb
  string target_service = 2;     // coreServer / clientGate / fileService ...
  string method = 3;             // RPC 方法名
  bytes  payload = 4;            // 原始请求序列化字节（透传，不解析）
  RpcContext ctx = 5;            // 含 trace_id、uid、owner_id、owner_epoch
}
message ForwardResponse {
  int32 code = 1;
  string detail = 2;
  bytes payload = 3;
}
```

## 2. 服务发现与转发流程

```text
1. 调用方 → 本机房 interGate: Forward(target_region="cn_hb", target_service="clientGate", method="DeliverPush", ...)
2. interGate 校验 mTLS 服务身份、target_region 白名单、method 白名单
3. 若 target_region == 本机房：查本地 etcd /birdtalk/v2/services/{region}/{target_service}/，
   直接负载均衡转发（避免跨区绕行）；否则通过专线调用目标地域 interGate 稳定入口
4. 目标地域 interGate 查本地 etcd 得到健康实例列表（带 version/weight），
   按权重 + 最少连接选择实例，发起 Kitex(GRPC transport) 调用
5. 结果原样回传；记录目标 region、服务名、耗时、状态码
```

典型链路：
1. **跨区推送**：华南 fanoutServer 查到目标用户在华北 → 调华南 interGate（或华北 interGate 稳定入口）→ 华北 interGate 查本地 etcd → 华北 clientGate（或 coreServer 路由读取）→ 华北 clientGate 下发（`CoreGateService.DeliverPush`）。
2. **跨区拉取**：华南 clientGate 收到查询，用户数据在华北 → 不直连华北 ScyllaDB，经 interGate 调华北 `coreServer.SyncQuery`，由华北 coreServer 查本地 ScyllaDB 返回。
3. **跨区用户视图落库**：dataWriter 为用户副本经 interGate 调目标 Home `coreServer.PersistUserView`。
4. **登录路由异步注册**：clientGate 经 interGate 向其他地域 `coreServer.RegisterRoute` 异步注册；Home 地域注册为同步强依赖。

## 3. 有界资源、熔断与重试

- 连接池按 `(target_region, target_service)` 预建并有界；单请求超时默认 800ms（跨区）/300ms（本机房），跨区重试 1 次（仅限幂等或带幂等键的调用）。
- 熔断按目标 `region + service`：连续失败 10s 内达阈值触发熔断，半开探测恢复；熔断期间立即返回 `ERR_OWNER_UNAVAILABLE` 或投递延迟重试，不堆积协程。
- 入站并发与单目标并发均设硬上限；过载时优先保证 `RegisterRoute(Home)`、`KickOffline`、`fanout_state`，其次普通推送与查询；拒绝返回 `ERR_BUSY`，不创建无限队列。
- 专线抖动只影响 `fanout_cross_region` 与跨区 RPC 资源池，不拖慢本地消费进度（概要设计 §3.5.2）。

## 4. 安全与 Trace 传播

- 服务间 mTLS + 受控服务身份（不信任内网来源），调用方需具备 `(target_region, target_service, method)` 白名单权限；管理接口仅 adminWeb 可访问（概要设计 §10）。
- Kitex/gRPC 拦截器自动传播 W3C `traceparent`；interGate 自身记录 `target_region`、`target_service`、`method` Span 属性，保证跨 Kitex/gRPC 交界 trace 不分裂（概要设计 §12.2、§12.6）。
- 日志使用 `slog` + Context，字段含 `trace_id`、`source_region`、`target_region`、`target_service`、`code`；禁止记录业务载荷与令牌。

## 5. 可观测与验收

- Metrics：跨区 RPC QPS/耗时 P99、超时率、熔断触发次数、连接池使用率、按目标地域的失败率、etcd 实例表刷新延迟（见 19）。
- 告警：跨区超时率或熔断触发次数超阈值（概要设计 §12.5）。
- 验收：目标地域扩缩容后 interGate 无感知自动更新路由、跨区查询返回权威数据且不直连对端 DB、跨区 trace 连续不分裂、专线中断时熔断生效且本地链路不受影响、未授权服务调用被拒绝。
