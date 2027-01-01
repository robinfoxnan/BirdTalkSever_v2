# 06 etcd 服务发现与配置详细设计

> 对应开发流程：概要设计 §11-6「etcd 用于内部服务发现」  
> 约束来源：概要设计 §2.2、§3.7、§4.1、§7.4、§12；v1 基础：`v1/server/core/config.go`（静态 config.yaml 与集群配置），v2 迁移至 etcd 动态治理  
> 范围：每地域独立 etcd 集群；承载服务发现、归属路由权威表、配置与灰度、节点号分配、分布式锁/epoch 提升。

## 1. 键空间布局

```text
/birdtalk/v2/
  regions/                                  # 地域到机房映射（静态强一致）
    cn_hz                                   # {idc: "hz-idc-1", cidr: [...], mq: "...", scylla: "..."}
    cn_sn
    cn_hb
  services/{region}/{service}/{instance_id} # 服务实例注册（带 Lease）
    -> {ip, port, region, instance_id, version, zone, weight, capabilities, started_tm}
  owners/{domain}/{entity_id}               # 归属路由权威表
    -> {owner_id, owner_epoch, updated_tm, operator}
  snowflake/nodes/{node_id}                 # 雪花节点号租约（≤1024）
  config/{scope}/{key}                      # 配置与灰度
    global/...                              # 全局默认：群规模阈值、保留天数等
    {region}/...                            # 机房覆盖：RocketMQ 地址、限流阈值
    {service}/{version}/...                 # 服务级开关与灰度规则
  locks/owner/{domain}/{entity_id}          # 归属切换互斥锁
  locks/config/{key}                        # 配置发布串行化
```

服务名：`ssoServer`、`clientGate`、`coreServer`、`dataWriter`、`fanoutServer`、`interGate`、`fileService`、`adminWeb`。

## 2. 服务发现机制

1. 实例启动后创建 Lease（TTL 10s），以 `/birdtalk/v2/services/{region}/{service}/{instance_id}` 写入自身元数据并绑定 Lease；定期每 3s KeepAlive。
2. 消费者用 `Watch` 监听对应前缀，维护本地服务实例表（含 `version`、`weight`、`capabilities`），**热路径只读本地缓存**，不每次访问 etcd。
3. 心跳丢失或进程优雅退出（撤销 Lease）后，Watch 立即推送删除；本地表剔除实例，防止 clientGate 向已下线实例发 RPC。
4. 灰度路由：`version` 与 `weight` 参与本地负载均衡；新版本实例按配置权重逐步接入，异常时通过 adminWeb 一键将权重置 0 回滚（概要设计 §3.7）。
5. etcd 短时不可用时，所有服务继续使用本地缓存的实例表与归属路由；只有未知归属或 `owner_epoch` 需要提升时才阻塞等待恢复（概要设计 §8.2）。

## 3. 归属路由与 owner_epoch 切换

```json
{
  "owner_id": "cn_hz:p2p_conv:100086",
  "owner_epoch": 7,
  "updated_tm": 1760000000000,
  "operator": "admin"
}
```

- 归属服务读 etcd `owners/` 为权威，结果回填 Redis `owner:route:{domain}:{id}`（TTL 300s）；clientGate 查询 `coreServer.GetOwnerRoute` 后本地缓存。
- 每次请求携带 `owner_epoch`；归属服务写前校验，若小于 etcd 中的 epoch，返回 `ERR_OWNER_EPOCH_STALE` 并要求刷新路由；旧所有者恢复后的延迟写入因此被拒绝，防止双写（概要设计 §4.1、§8.2）。
- **受控切换流程**（由 adminWeb 触发，见 14）：
  1. 在 `locks/owner/{domain}/{entity_id}` 获取互斥锁；
  2. 提升 `owner_epoch = epoch + 1`，目标机房暂停受理该归属的写入并启动数据订正/对账；
  3. 停止旧机房对应写入者，确认其 MQ 消费位点追平且延迟请求不再落库；
  4. 完成数据校验后更新 `owner_id` 为新机房并对外生效；
  5. 释放锁，写入 `owner_route_audit`（MongoDB）。完成前不把异步副本当新权威写入点。

## 4. 雪花节点号分配

- 节点号范围 0~1023（概要设计 §1.2.2 编号服务器 ≤1024 台）；服务启动时在 `/birdtalk/v2/snowflake/nodes/` 下通过租约抢占最小可用号，进程退出或租约过期释放。
- 各服务器通过时统服务（NTP/Chrony）保持时钟同步；节点号唯一性与时钟约束共同保证 `msg_id` 不冲突且趋势递增。

## 5. 配置中心与灰度热更新

- 配置分层合并：`global` < `{region}` < `{service}/{version}`；由 adminWeb 写入 etcd，各服务 Watch 对应前缀，收到变更后校验 schema → 原子替换内存配置 → 记录审计日志，不重启进程。
- 典型动态配置项：
  - 群规模阈值（500 大群门槛、2000 物理分段阈值）、热点读副本上限 3；
  - 入口限流阈值（用户级 QPS、IP 级 QPS、机器人配额）、网关过载等级阈值；
  - `fanout_group_large` 降级开关、`fanout_cross_region` 熔断阈值；
  - MQ Topic 限流与消费并发上限、灰度版本权重。
- 变更需带版本号与回滚快照；非法配置拒绝写入并告警，避免全集群热更新事故。

## 6. 安全、性能与运维

- 开启 etcd RBAC：服务账号按 region 与 key 前缀最小授权；客户端启用 TLS/mTLS；密钥通过 KMS 注入（概要设计 §10），不入仓库。
- 每地域 3 或 5 节点 Raft 集群，独立部署于主机房，不使用跨地域单一 etcd 集群避免专线抖动引发全局不可用。
- 配置变更与归属切换事件写入 `slog` 结构化日志（带 `trace_id`），关键指标（Lease 续约失败、Watch 断连、epoch 提升次数）上报 VictoriaMetrics 并配置告警（见 19）。
- 定期快照备份至同地域对象存储；恢复演练纳入运维流程。
