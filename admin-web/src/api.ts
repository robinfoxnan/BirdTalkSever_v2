// 演示数据层：后续对接 adminApi 时，将各函数体替换为 fetch(`${API_BASE}/...`) 即可
import type {
  AlertItem, AuditEvent, AuditLogEntry, BotApp, ConfigItem, DlqMessage,
  GroupItem, Kpi, OwnerRoute, RegionState, TopicStat, UserItem,
} from './types';

export const API_BASE = '/api/v2';

export const regions: RegionState[] = [
  { region: 'cn_hz', name: '华中 · 主写入机房', connections: 3_682_410, capacity: 5_000_000, qps: 48_320, etcd: 'healthy', mq: 'healthy' },
  { region: 'cn_sn', name: '华南 · 主写入机房', connections: 3_421_880, capacity: 5_000_000, qps: 42_910, etcd: 'healthy', mq: 'healthy' },
  { region: 'cn_hb', name: '华北 · 主写入机房', connections: 3_197_650, capacity: 5_000_000, qps: 39_640, etcd: 'healthy', mq: 'degraded' },
];

export const kpis: Kpi[] = [
  { label: '在线长连接', value: '10,301,940', delta: '+4.2%', trend: 'up', series: [62, 68, 71, 66, 75, 79, 84, 82, 88, 91] },
  { label: '消息写入 QPS', value: '130,870', delta: '+2.8%', trend: 'up', series: [40, 45, 43, 51, 48, 55, 58, 54, 61, 64] },
  { label: 'Accepted→Persisted P99', value: '84 ms', delta: '-11 ms', trend: 'down', series: [78, 82, 95, 90, 88, 84, 81, 86, 80, 84] },
  { label: '扇出投递成功率', value: '99.982%', delta: '+0.006%', trend: 'up', series: [96, 97, 97, 98, 98, 99, 99, 99, 100, 100] },
  { label: '死信队列待处理', value: '37', delta: '+12', trend: 'up', series: [4, 6, 3, 8, 11, 9, 14, 20, 25, 37] },
  { label: '活跃机器人', value: '1,284', delta: '+18', trend: 'up', series: [30, 32, 33, 35, 34, 37, 39, 40, 42, 44] },
];

export const configs: ConfigItem[] = [
  { scope: 'global', key: 'group.large_threshold', value: '500', version: 12, grayWeight: 100, updatedAt: '2027-01-01 10:24', updatedBy: 'ops.zhang' },
  { scope: 'global', key: 'group.segment_threshold', value: '2000', version: 4, grayWeight: 100, updatedAt: '2026-12-20 16:02', updatedBy: 'admin.li' },
  { scope: 'global', key: 'group.hot_read_replicas', value: '3', version: 3, grayWeight: 100, updatedAt: '2026-12-18 09:15', updatedBy: 'admin.li' },
  { scope: 'region', key: 'cn_hb.gateway.rate_limit_per_uid', value: '20', version: 7, grayWeight: 30, updatedAt: '2027-01-01 18:41', updatedBy: 'ops.zhang' },
  { scope: 'service', key: 'clientGate/v2.3.0.overload.shed_level', value: '2', version: 9, grayWeight: 15, updatedAt: '2027-01-01 19:10', updatedBy: 'admin.li' },
  { scope: 'service', key: 'fanoutServer/large_group.degrade_enabled', value: 'true', version: 5, grayWeight: 100, updatedAt: '2026-12-29 11:32', updatedBy: 'ops.wang' },
];

export const ownerRoutes: OwnerRoute[] = [
  { ownerId: 'cn_hz:p2p_conv:100086', domain: 'p2p_conv', entityId: '100086', ownerEpoch: 7, targetRegion: 'cn_hz', status: 'active', updatedAt: '2027-01-01 09:12' },
  { ownerId: 'cn_hz:group_conv:20001', domain: 'group_conv', entityId: '20001', ownerEpoch: 3, targetRegion: 'cn_hz', status: 'active', updatedAt: '2026-12-28 14:05' },
  { ownerId: 'cn_sn:p2p_conv:200319', domain: 'p2p_conv', entityId: '200319', ownerEpoch: 12, targetRegion: 'cn_sn', status: 'migrating', updatedAt: '2027-01-01 20:03' },
  { ownerId: 'cn_hb:group_conv:31008', domain: 'group_conv', entityId: '31008', ownerEpoch: 2, targetRegion: 'cn_hb', status: 'active', updatedAt: '2026-12-19 17:48' },
  { ownerId: 'cn_hz:user:100086', domain: 'user', entityId: '100086', ownerEpoch: 1, targetRegion: 'cn_hz', status: 'active', updatedAt: '2026-11-02 08:30' },
  { ownerId: 'cn_sn:group_conv:22090', domain: 'group_conv', entityId: '22090', ownerEpoch: 5, targetRegion: 'cn_sn', status: 'stale', updatedAt: '2026-12-11 22:17' },
];

export const users: UserItem[] = [
  { uid: '100086', userName: 'alice', nickName: 'Alice', homeRegion: 'cn_hz', status: 'ok', terminals: 3, lastActive: '2027-01-01 20:18' },
  { uid: '100099', userName: 'bob', nickName: 'Bob', homeRegion: 'cn_sn', status: 'ok', terminals: 2, lastActive: '2027-01-01 20:15' },
  { uid: '200319', userName: 'carol', nickName: 'Carol', homeRegion: 'cn_sn', status: 'disabled', terminals: 0, lastActive: '2026-12-30 13:40' },
  { uid: '310004', userName: 'dave', nickName: 'Dave', homeRegion: 'cn_hb', status: 'ok', terminals: 1, lastActive: '2027-01-01 19:57' },
  { uid: '408812', userName: 'erin', nickName: 'Erin', homeRegion: 'cn_hz', status: 'ok', terminals: 4, lastActive: '2027-01-01 20:21' },
  { uid: '501903', userName: 'frank', nickName: 'Frank', homeRegion: 'cn_hb', status: 'deleted', terminals: 0, lastActive: '2026-11-11 10:02' },
];

export const groups: GroupItem[] = [
  { gid: '20001', groupName: 'BirdTalk Dev', groupType: 'chat', homeRegion: 'cn_hz', memberCount: 380, ownerUid: '100086', status: 'ok' },
  { gid: '20002', groupName: 'Go 后端交流', groupType: 'chat', homeRegion: 'cn_hz', memberCount: 1840, ownerUid: '408812', status: 'ok' },
  { gid: '22090', groupName: '产品公告频道', groupType: 'channel', homeRegion: 'cn_sn', memberCount: 12400, ownerUid: '100099', status: 'ok' },
  { gid: '31008', groupName: '华北同城交友', groupType: 'chat', homeRegion: 'cn_hb', memberCount: 276, ownerUid: '310004', status: 'ok' },
  { gid: '33001', groupName: '旧版测试群', groupType: 'chat', homeRegion: 'cn_hb', memberCount: 12, ownerUid: '501903', status: 'dissolved' },
];

export const auditEvents: AuditEvent[] = [
  { eventId: '1966080000912', bizType: 'BIZ_IMAGE', fromUid: '100086', toUid: '20001', resourceId: 'r-8c1f2a', auditStatus: 'pending', createdAt: '2027-01-01 20:22:08', preview: 'image/jpeg · 248 KB' },
  { eventId: '1966080000911', bizType: 'BIZ_TEXT', fromUid: '408812', toUid: '100099', resourceId: 'r-7b0d41', auditStatus: 'pending', createdAt: '2027-01-01 20:21:47', preview: '文本消息片段（脱敏）' },
  { eventId: '1966080000908', bizType: 'BIZ_FILE', fromUid: '310004', toUid: '31008', resourceId: 'r-2e9a03', auditStatus: 'reject', createdAt: '2027-01-01 20:18:12', preview: 'application/octet-stream · 4.2 MB' },
  { eventId: '1966080000902', bizType: 'BIZ_IMAGE', fromUid: '100099', toUid: '100086', resourceId: 'r-5f2c77', auditStatus: 'pass', createdAt: '2027-01-01 20:11:35', preview: 'image/png · 112 KB' },
];

export const bots: BotApp[] = [
  { botId: 'bot_news', name: '每日资讯机器人', keyAlgo: 'ed25519', pubPrint: '4829103756120948', qpsLimit: 20, dailyLimit: 100000, status: 'active', ownerUid: '100086' },
  { botId: 'bot_helper', name: '群管理助手', keyAlgo: 'ecdsa_p256', pubPrint: '9102837465120987', qpsLimit: 10, dailyLimit: 50000, status: 'active', ownerUid: '408812' },
  { botId: 'bot_ci', name: 'CI 通知机器人', keyAlgo: 'rsa_2048', pubPrint: '6627381940528811', qpsLimit: 5, dailyLimit: 10000, status: 'frozen', ownerUid: '100099' },
];

export const topics: TopicStat[] = [
  { topic: 'ingress_direct', group: 'cg_dw_direct', partitions: 32, lag: 120, consumeRate: 18420, dlqRate: 0, status: 'healthy' },
  { topic: 'ingress_group_small', group: 'cg_dw_group_small', partitions: 32, lag: 430, consumeRate: 9210, dlqRate: 0, status: 'healthy' },
  { topic: 'ingress_group_large', group: 'cg_dw_group_large', partitions: 64, lag: 26800, consumeRate: 6120, dlqRate: 0.4, status: 'warning' },
  { topic: 'fanout_direct', group: 'cg_fanout_direct', partitions: 32, lag: 88, consumeRate: 21140, dlqRate: 0, status: 'healthy' },
  { topic: 'fanout_group_small', group: 'cg_fanout_small', partitions: 32, lag: 310, consumeRate: 13400, dlqRate: 0, status: 'healthy' },
  { topic: 'fanout_group_large', group: 'cg_fanout_large', partitions: 64, lag: 41200, consumeRate: 4980, dlqRate: 1.2, status: 'danger' },
  { topic: 'fanout_cross_region', group: 'cg_fanout_cross_region', partitions: 32, lag: 1950, consumeRate: 2310, dlqRate: 0.3, status: 'warning' },
  { topic: 'fanout_state', group: 'cg_fanout_state', partitions: 16, lag: 46, consumeRate: 7820, dlqRate: 0, status: 'healthy' },
];

export const dlqMessages: DlqMessage[] = [
  { msgId: '1966080000877', topic: 'fanout_group_large', group: 'cg_fanout_large', reason: 'ROUTE_MISS 连续 5 次', retryCount: 5, createdAt: '2027-01-01 20:09' },
  { msgId: '1966080000841', topic: 'fanout_cross_region', group: 'cg_fanout_cross_region', reason: 'interGate 熔断', retryCount: 5, createdAt: '2027-01-01 19:54' },
  { msgId: '1966080000799', topic: 'ingress_group_large', group: 'cg_dw_group_large', reason: 'PersistUserView RPC 超时', retryCount: 16, createdAt: '2027-01-01 19:31' },
];

export const alerts: AlertItem[] = [
  { id: 'a1', severity: 'critical', rule: 'FanoutGroupLargeLag', target: 'cn_hb · cg_fanout_large', detail: '消费堆积 41,200 且持续增长 6min，已触发大群降级', time: '20:21:04' },
  { id: 'a2', severity: 'warning', rule: 'CrossRegionRpcTimeout', target: 'cn_hb → interGate(cn_hz)', detail: '跨区 RPC 超时率 6.3%（阈值 5%），熔断半开探测中', time: '20:14:39' },
  { id: 'a3', severity: 'warning', rule: 'DlqGrowthRate', target: 'cn_hb · RocketMQ', detail: '死信速率 0.4 条/分钟，请检查补偿任务', time: '20:09:12' },
  { id: 'a4', severity: 'info', rule: 'OwnerEpochPromoted', target: 'cn_sn:p2p_conv:200319', detail: '归属 epoch 7 → 12，受控切换进入对账阶段', time: '20:03:20' },
];

export const auditLogs: AuditLogEntry[] = [
  { id: 'l1', operator: 'admin.li', action: 'owner_epoch.promote', target: 'cn_sn:p2p_conv:200319 (7→12)', result: 'success', traceId: '4bf92f3577b34da6', time: '2027-01-01 20:03' },
  { id: 'l2', operator: 'ops.zhang', action: 'config.gray_release', target: 'cn_hb.gateway.rate_limit_per_uid = 20 (30%)', result: 'success', traceId: '8a3c11e0a4f24b91', time: '2027-01-01 18:41' },
  { id: 'l3', operator: 'ops.wang', action: 'user.disable', target: 'uid=200319', result: 'success', traceId: 'c1e7d2090f884e12', time: '2026-12-30 14:27' },
  { id: 'l4', operator: 'reviewer.chen', action: 'audit.recall', target: 'msg=1966080000908', result: 'success', traceId: '91d4a2cc3b0f47e5', time: '2027-01-01 20:19' },
];
