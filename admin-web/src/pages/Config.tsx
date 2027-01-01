import { useState } from 'react';
import { configs } from '../api';
import type { ConfigItem } from '../types';
import { Badge, Button, Card, Modal, PageHeader, Toolbar, toneOf } from '../components/Ui';

export function Config({ notify }: { notify: (m: string) => void }) {
  const [items, setItems] = useState<ConfigItem[]>(configs);
  const [filter, setFilter] = useState('');
  const [editing, setEditing] = useState<ConfigItem | null>(null);
  const [draftValue, setDraftValue] = useState('');
  const [draftWeight, setDraftWeight] = useState(100);

  const openEdit = (item: ConfigItem) => {
    setEditing(item);
    setDraftValue(item.value);
    setDraftWeight(item.grayWeight);
  };

  const save = () => {
    if (!editing) return;
    setItems(prev => prev.map(x => x.key === editing.key
      ? { ...x, value: draftValue, grayWeight: draftWeight, version: x.version + 1, updatedAt: '刚刚', updatedBy: 'admin.li' }
      : x));
    notify(`已发布配置 ${editing.key} v${editing.version + 1}（灰度 ${draftWeight}%），各服务 Watch 热更新`);
    setEditing(null);
  };

  const rollback = (item: ConfigItem) => {
    setItems(prev => prev.map(x => x.key === item.key ? { ...x, version: x.version + 1, updatedAt: '刚刚' } : x));
    notify(`已回滚 ${item.key} 至上一版本快照`);
  };

  const list = items.filter(x => x.key.includes(filter) || x.scope.includes(filter));

  return (
    <>
      <PageHeader title="配置与灰度发布" desc="etcd /birdtalk/v2/config/... 分层合并（global < region < service/version），Watch 热更新、不重启"
        right={<Button variant="primary" onClick={() => notify('配置发布需经 schema 校验与 super_admin 二次确认（演示）')}>新建配置项</Button>} />

      <Card title="当前生效配置" subtitle="修改后立即按 version / weight 灰度下发，异常可一键回滚">
        <Toolbar>
          <input className="search" style={{ minWidth: 260 }} placeholder="按 key 或 scope 过滤…" value={filter} onChange={e => setFilter(e.target.value)} />
          <span className="muted">共 {list.length} 项 · 版本快照保留 30 天</span>
        </Toolbar>
        <table>
          <thead><tr><th>Scope</th><th>配置 Key</th><th>当前值</th><th>版本</th><th>灰度权重</th><th>更新时间 / 操作人</th><th>操作</th></tr></thead>
          <tbody>
            {list.map(item => (
              <tr key={item.key}>
                <td><Badge tone={item.scope === 'global' ? 'info' : 'neutral'}>{item.scope}</Badge></td>
                <td className="mono" style={{ fontWeight: 600 }}>{item.key}</td>
                <td className="mono">{item.value}</td>
                <td className="mono">v{item.version}</td>
                <td style={{ minWidth: 130 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <div className="progress" style={{ marginTop: 0, flex: 1, width: 70 }}><div style={{ width: `${item.grayWeight}%` }} /></div>
                    <span className="mono">{item.grayWeight}%</span>
                  </div>
                </td>
                <td className="muted">{item.updatedAt} · {item.updatedBy}</td>
                <td>
                  <div className="actions">
                    <Button size="sm" onClick={() => openEdit(item)}>编辑/灰度</Button>
                    <Button size="sm" variant="ghost" onClick={() => rollback(item)}>回滚</Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <div className="grid-2">
        <Card title="灰度发布流程">
          <div className="card-body muted" style={{ lineHeight: 1.9 }}>
            1. adminApi 写入 etcd 前做 schema 校验并保存回滚快照；<br />
            2. 按 <span className="mono">version / weight</span> 逐步提升灰度比例（15% → 30% → 100%）；<br />
            3. 各服务 Watch 对应前缀，校验 → 原子替换内存配置 → 记录审计日志；<br />
            4. 指标异常时将权重置 0 一键回滚，不需要重启进程。
          </div>
        </Card>
        <Card title="动态配置清单（摘自设计文档）">
          <div className="card-body muted" style={{ lineHeight: 1.9 }}>
            · 群规模阈值：大群 500 / 物理分段 2000 / 热点读副本 ≤3<br />
            · 入口限流：用户级 QPS、IP 级 QPS、机器人配额<br />
            · 降级开关：<span className="mono">fanout_group_large.degrade_enabled</span><br />
            · 熔断阈值：<span className="mono">fanout_cross_region</span> 超时与熔断触发次数
          </div>
        </Card>
      </div>

      <Modal open={!!editing} title={`编辑配置 · ${editing?.key}`} onClose={() => setEditing(null)}
        footer={<><Button onClick={() => setEditing(null)}>取消</Button><Button variant="primary" onClick={save}>发布并热更新</Button></>}>
        {editing && (
          <>
            <div className="field"><label>配置值（当前 v{editing.version} = {editing.value}）</label>
              <input value={draftValue} onChange={e => setDraftValue(e.target.value)} /></div>
            <div className="field"><label>灰度权重：{draftWeight}%</label>
              <input type="range" min={0} max={100} step={5} value={draftWeight} onChange={e => setDraftWeight(Number(e.target.value))} />
              <div className="hint">0% 等同于暂停发布；非法值会被服务拒绝并告警，不会导致全集群热更新事故。</div></div>
            <div className="hint">操作需 super_admin 权限并记录 trace_id 审计日志。</div>
          </>
        )}
      </Modal>
    </>
  );
}
