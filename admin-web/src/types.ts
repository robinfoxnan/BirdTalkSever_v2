export type Region = 'cn_hz' | 'cn_sn' | 'cn_hb';
export type Status = 'ok' | 'warning' | 'danger' | 'pending' | 'disabled';

export interface RegionState {
  region: Region;
  name: string;
  connections: number;
  capacity: number;
  qps: number;
  etcd: 'healthy' | 'degraded';
  mq: 'healthy' | 'degraded';
}

export interface Kpi {
  label: string;
  value: string;
  delta: string;
  trend: 'up' | 'down' | 'flat';
  series: number[];
}

export interface ConfigItem {
  scope: 'global' | 'region' | 'service';
  key: string;
  value: string;
  version: number;
  grayWeight: number;
  updatedAt: string;
  updatedBy: string;
}

export interface OwnerRoute {
  ownerId: string;
  domain: string;
  entityId: string;
  ownerEpoch: number;
  targetRegion: Region;
  status: 'active' | 'migrating' | 'stale';
  updatedAt: string;
}

export interface UserItem {
  uid: string;
  userName: string;
  nickName: string;
  homeRegion: Region;
  status: 'ok' | 'disabled' | 'deleted';
  terminals: number;
  lastActive: string;
}

export interface GroupItem {
  gid: string;
  groupName: string;
  groupType: 'chat' | 'channel';
  homeRegion: Region;
  memberCount: number;
  ownerUid: string;
  status: 'ok' | 'dissolved';
}

export interface AuditEvent {
  eventId: string;
  bizType: string;
  fromUid: string;
  toUid: string;
  resourceId: string;
  auditStatus: 'pending' | 'pass' | 'reject';
  createdAt: string;
  preview: string;
}

export interface BotApp {
  botId: string;
  name: string;
  keyAlgo: 'ed25519' | 'ecdsa_p256' | 'rsa_2048' | 'sm2';
  pubPrint: string;
  qpsLimit: number;
  dailyLimit: number;
  status: 'active' | 'frozen';
  ownerUid: string;
}

export interface TopicStat {
  topic: string;
  group: string;
  partitions: number;
  lag: number;
  consumeRate: number;
  dlqRate: number;
  status: 'healthy' | 'warning' | 'danger';
}

export interface DlqMessage {
  msgId: string;
  topic: string;
  group: string;
  reason: string;
  retryCount: number;
  createdAt: string;
}

export interface AlertItem {
  id: string;
  severity: 'critical' | 'warning' | 'info';
  rule: string;
  target: string;
  detail: string;
  time: string;
}

export interface AuditLogEntry {
  id: string;
  operator: string;
  action: string;
  target: string;
  result: 'success' | 'rejected';
  traceId: string;
  time: string;
}
