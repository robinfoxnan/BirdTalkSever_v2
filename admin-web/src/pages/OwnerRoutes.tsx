import { useState } from 'react';
import { ownerRoutes } from '../api';
import type { OwnerRoute, Region } from '../types';
import { Badge, Button, Card, Modal, PageHeader, SearchInput, Toolbar, toneOf } from '../components/Ui';

const steps = [
  '获取 etcd 分布式锁 /locks/owner/{domain}/{entity_id}',
  '提升 owner_epoch，旧所有者的延迟请求因 epoch 失效被拒',
  '暂停旧机房该归属写入，等待 ingress 消费位点追平',
  '对账会话视图与 2 份用户视图（3 份物理记录）及同步游标',
  '更新 owner_id 并清理 owner:route 缓存，写 owner_route_audit',
];

export function OwnerRoutes({ notify }: { notify: (m: string) => void }) {
  const [items, setItems] = useState<OwnerRoute[]>(ownerRoutes);
  const [kw, setKw] = useState('');
  const [target, setTarget] = useState<OwnerRoute | null>(null);
  const [toRegion, setToRegion] = useState<Region>('cn_hz');
  const [reason, setReason] = useState('负载均衡 / 机房故障受控接管');
  const [running, setRunning] = useState(false);

  const promote = () => {
    if (!target) return;
    setRunning(true);
    setTimeout(() => {
      setItems(prev => prev.map(x => x.ownerId === target.ownerId
        ? { ...x, ownerEpoch: x.ownerEpoch + 1, targetRegion: toRegion, ownerId: `${toRegion}:${x.domain}:${x.entityId}`, status: 'active', updatedAt: '刚刚' }
        : x));
      notify(`归属 ${target.ownerId} 已提升 epoch 并切换至 ${toRegion}，旧机房延迟写入已冻结`);
      setRunning(false);
      setTarget(null);
    }, 700);
  };

  const list = items.filter(x => x.ownerId.includes(kw) || x.entityId.includes(kw));

  return (
    <>
      <PageHeader title="归属路由与 Epoch 切换" desc="etcd /birdtalk/v2/owners 为权威；按归属单元单写，切换遵循 5 步受控流程"
        right={<Badge tone="info">owner_id + owner_epoch 双校验</Badge>} />

      <Card title="归属路由表" subtitle="切换完成前，不把备机房缓存或异步副本当作新权威写入点">
        <Toolbar>
          <SearchInput value={kw} onChange={setKw} placeholder="搜索 owner_id / entity_id…" />
          <span className="muted">共 {list.length} 条 · 缓存 TTL 300s</span>
        </Toolbar>
        <table>
          <thead><tr><th>owner_id</th><th>domain</th><th>epoch</th><th>目标机房</th><th>状态</th><th>更新时间</th><th>操作</th></tr></thead>
          <tbody>
            {list.map(x => (
              <tr key={x.ownerId}>
                <td className="mono" style={{ fontWeight: 600 }}>{x.ownerId}</td>
                <td><Badge tone="neutral">{x.domain}</Badge></td>
                <td className="mono">v{x.ownerEpoch}</td>
                <td className="mono">{x.targetRegion}</td>
                <td><Badge tone={toneOf(x.status)}>{x.status === 'active' ? '正常' : x.status === 'migrating' ? '切换中' : '待订正'}</Badge></td>
                <td className="muted">{x.updatedAt}</td>
                <td>
                  <Button size="sm" variant={x.status === 'migrating' ? 'default' : 'primary'}
                    onClick={() => { setTarget(x); setToRegion(x.targetRegion === 'cn_hz' ? 'cn_sn' : 'cn_hz'); }}>
                    提升 Epoch / 切换
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Card title="受控切换流程（概要设计 §8.2）">
        <div className="card-body steps">
          {steps.map((s, i) => <div className="step" key={i}><div className="step-n">{i + 1}</div><div>{s}</div></div>)}
        </div>
      </Card>

      <Modal open={!!target} title={`提升归属 Epoch · ${target?.ownerId}`} onClose={() => !running && setTarget(null)}
        footer={<><Button disabled={running} onClick={() => setTarget(null)}>取消</Button>
          <Button variant="primary" disabled={running} onClick={promote}>{running ? '执行中…' : '确认切换（super_admin）'}</Button></>}>
        {target && (
          <>
            <div className="field"><label>当前归属</label><div className="mono">{target.ownerId} · epoch {target.ownerEpoch}</div></div>
            <div className="field"><label>目标机房</label>
              <select value={toRegion} onChange={e => setToRegion(e.target.value as Region)}>
                <option value="cn_hz">cn_hz（华中）</option>
                <option value="cn_sn">cn_sn（华南）</option>
                <option value="cn_hb">cn_hb（华北）</option>
              </select></div>
            <div className="field"><label>切换原因（写入 owner_route_audit）</label>
              <input value={reason} onChange={e => setReason(e.target.value)} /></div>
            <div className="hint">执行期间该归属单元短暂不可写；旧所有者恢复后的延迟写入将收到 ERR_OWNER_EPOCH_STALE，不会产生双写。</div>
          </>
        )}
      </Modal>
    </>
  );
}
