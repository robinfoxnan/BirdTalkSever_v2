import { useState } from 'react';
import { auditEvents } from '../api';
import type { AuditEvent } from '../types';
import { Badge, Button, Card, PageHeader, SearchInput, toneOf } from '../components/Ui';

export function Moderation({ notify }: { notify: (m: string) => void }) {
  const [items, setItems] = useState<AuditEvent[]>(auditEvents);
  const [kw, setKw] = useState('');
  const [filter, setFilter] = useState('all');

  const decide = (ev: AuditEvent, status: 'pass' | 'reject') => {
    setItems(prev => prev.map(x => x.eventId === ev.eventId ? { ...x, auditStatus: status } : x));
    if (status === 'reject') {
      notify(`已驳回 msg=${ev.eventId}，下发 BIZ_RECALL 墓碑经 fanout_state 扇出，不物理删除`);
    } else {
      notify(`审核通过 msg=${ev.eventId}，更新 file_meta.audit_status=pass`);
    }
  };

  const list = items.filter(x =>
    (filter === 'all' || x.auditStatus === filter) &&
    (x.eventId.includes(kw) || x.fromUid.includes(kw) || x.toUid.includes(kw) || x.resourceId.includes(kw)));

  return (
    <>
      <PageHeader title="内容审核处置" desc="消费 audit_event 旁路消息；处置产生墓碑/撤回状态事件，保留审计留痕"
        right={<Badge tone="warning">待审 {items.filter(x => x.auditStatus === 'pending').length} 条</Badge>} />

      <Card title="审核队列" subtitle="仅展示脱敏片段与资源 ID，不记录消息正文与密钥">
        <div className="toolbar">
          <SearchInput value={kw} onChange={setKw} placeholder="搜索 event_id / from_uid / to_uid / resource_id…" />
          <select className="filter" value={filter} onChange={e => setFilter(e.target.value)}>
            <option value="all">全部状态</option>
            <option value="pending">待审核</option>
            <option value="pass">已通过</option>
            <option value="reject">已驳回 / 召回</option>
          </select>
          <span className="muted">共 {list.length} 条</span>
        </div>
        <table>
          <thead><tr><th>event_id</th><th>biz_type</th><th>from_uid → to_uid</th><th>resource_id</th><th>脱敏预览</th><th>状态</th><th>时间</th><th>操作</th></tr></thead>
          <tbody>
            {list.map(x => (
              <tr key={x.eventId}>
                <td className="mono" style={{ fontWeight: 600 }}>{x.eventId}</td>
                <td><Badge tone="info">{x.bizType}</Badge></td>
                <td className="mono">{x.fromUid} → {x.toUid}</td>
                <td className="mono">{x.resourceId}</td>
                <td className="muted">{x.preview}</td>
                <td><Badge tone={toneOf(x.auditStatus)}>{x.auditStatus === 'pending' ? '待审核' : x.auditStatus === 'pass' ? '通过' : '召回'}</Badge></td>
                <td className="muted">{x.createdAt}</td>
                <td>
                  <div className="actions">
                    <Button size="sm" disabled={x.auditStatus !== 'pending'} onClick={() => decide(x, 'pass')}>通过</Button>
                    <Button size="sm" variant="danger" disabled={x.auditStatus !== 'pending'} onClick={() => decide(x, 'reject')}>召回</Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Card title="审核与文件访问联动">
        <div className="card-body muted" style={{ lineHeight: 1.9 }}>
          · dataWriter 旁路生成 <span className="mono">audit_event</span>，file_meta 初始 <span className="mono">audit_status=pending</span>；<br />
          · 审核召回通过 <span className="mono">BIZ_RECALL</span> + <span className="mono">StateEvent(STATE_RECALL)</span> 走 <span className="mono">fanout_state</span> 下发墓碑；<br />
          · 文件 CDN 签名 URL 绑定 uid 与过期时间，召回后同步失效对象访问授权，不物理删除 Silo 不可变对象。
        </div>
      </Card>
    </>
  );
}
