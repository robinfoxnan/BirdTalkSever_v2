import { useState } from 'react';
import { dlqMessages, topics } from '../api';
import type { DlqMessage } from '../types';
import { Badge, Button, Card, PageHeader, toneOf } from '../components/Ui';

export function MqOps({ notify }: { notify: (m: string) => void }) {
  const [dlq, setDlq] = useState<DlqMessage[]>(dlqMessages);

  const replay = (m: DlqMessage) => {
    setDlq(prev => prev.filter(x => x.msgId !== m.msgId));
    notify(`已按原 msg_id=${m.msgId} 幂等补偿至 ${m.topic}，由消费端幂等表去重，不自动全量回灌`);
  };

  return (
    <>
      <PageHeader title="MQ 运维与死信补偿" desc="按会话形态分流的 Topic 监控；人工审阅后按原 msg_id 幂等补偿"
        right={<Badge tone="danger">待处理 DLQ {dlq.length} 条</Badge>} />

      <Card title="Topic 堆积与消费速率" subtitle="ingress / fanout / state / group_online_delta / audit_event / stat_event 分类隔离">
        <table>
          <thead><tr><th>Topic</th><th>Consumer Group</th><th>分区</th><th>堆积 Lag</th><th>消费速率 /s</th><th>DLQ 速率</th><th>状态</th></tr></thead>
          <tbody>
            {topics.map(t => (
              <tr key={t.topic}>
                <td className="mono" style={{ fontWeight: 600 }}>{t.topic}</td>
                <td className="mono muted">{t.group}</td>
                <td className="mono">{t.partitions}</td>
                <td className="mono" style={{ color: t.lag > 10000 ? 'var(--danger)' : undefined }}>{t.lag.toLocaleString()}</td>
                <td className="mono">{t.consumeRate.toLocaleString()}</td>
                <td className="mono">{t.dlqRate}</td>
                <td><Badge tone={toneOf(t.status)}>{t.status === 'healthy' ? '正常' : t.status === 'warning' ? '告警' : '严重'}</Badge></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <div className="grid-2">
        <Card title="死信队列（DLQ）" subtitle="仅 super_admin 可执行单条人工补偿">
          <table>
            <thead><tr><th>msg_id</th><th>topic</th><th>失败原因</th><th>重试</th><th>操作</th></tr></thead>
            <tbody>
              {dlq.length === 0 ? <tr><td colSpan={5} className="empty">当前无待处理死信</td></tr> : dlq.map(m => (
                <tr key={m.msgId}>
                  <td className="mono" style={{ fontWeight: 600 }}>{m.msgId}</td>
                  <td className="mono">{m.topic}</td>
                  <td className="muted">{m.reason}</td>
                  <td className="mono">{m.retryCount}</td>
                  <td><Button size="sm" variant="primary" onClick={() => replay(m)}>幂等补偿</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>

        <Card title="Topic 与业务类型正交设计">
          <div className="card-body muted" style={{ lineHeight: 1.9 }}>
            · Topic 按消费隔离维度拆分：私聊直投、小群、大群、跨区、状态、群在线增量、审核旁路、统计旁路；<br />
            · 业务类型由消息体 <span className="mono">biz_type</span> 编码，不为每种业务新增 Topic；<br />
            · 分区键：私聊 <span className="mono">to_uid</span>，群聊 <span className="mono">group_id</span>，跨区 <span className="mono">target_region + to_uid</span>；<br />
            · 连续失败进入 <span className="mono">retry_delay</span>，超限落 <span className="mono">%DLQ%...</span> 并触发告警；<br />
            · 投递幂等依赖 <span className="mono">msg_id + terminal_session_id</span> 去重。
          </div>
        </Card>
      </div>
    </>
  );
}
