import { useState } from 'react';
import { bots } from '../api';
import type { BotApp } from '../types';
import { Badge, Button, Card, Modal, PageHeader, SearchInput, toneOf } from '../components/Ui';

export function KeysBots({ notify }: { notify: (m: string) => void }) {
  const [items, setItems] = useState<BotApp[]>(bots);
  const [kw, setKw] = useState('');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newAlgo, setNewAlgo] = useState<BotApp['keyAlgo']>('ed25519');
  const [newQps, setNewQps] = useState(10);

  const create = () => {
    const id = `bot_${Math.floor(1000 + Math.random() * 9000)}`;
    setItems(prev => [...prev, {
      botId: id, name: newName || '新机器人', keyAlgo: newAlgo,
      pubPrint: String(Math.floor(1000000000000000 + Math.random() * 8000000000000000)),
      qpsLimit: newQps, dailyLimit: newQps * 5000, status: 'active', ownerUid: '100086',
    }]);
    notify(`已创建 ${id}（${newAlgo}），SPKI PEM 与 pub_print 已写入 bot_apps / user_pubkeys`);
    setCreating(false);
    setNewName('');
  };

  const toggle = (b: BotApp) => {
    const status = b.status === 'active' ? 'frozen' : 'active';
    setItems(prev => prev.map(x => x.botId === b.botId ? { ...x, status } : x));
    notify(`机器人 ${b.botId} 已${status === 'active' ? '恢复' : '冻结'}`);
  };

  const list = items.filter(b => b.botId.includes(kw) || b.name.includes(kw) || b.pubPrint.includes(kw));

  return (
    <>
      <PageHeader title="机器人与公钥管理" desc="多算法身份密钥档案（rsa_2048 / ecdsa_p256 / ed25519 / sm2），pub_print 不绑定算法"
        right={<Button variant="primary" onClick={() => setCreating(true)}>新建机器人 / 注册公钥</Button>} />

      <div className="grid-3">
        <Card title="机器人与公钥档案" subtitle="POST /api/v2/keys 上传 SPKI PEM，服务端解析 OID 并与 key_algo 交叉校验">
          <table>
            <thead><tr><th>bot_id</th><th>名称</th><th>key_algo</th><th>pub_print</th><th>QPS / 日限额</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>
              {list.map(b => (
                <tr key={b.botId}>
                  <td className="mono" style={{ fontWeight: 600 }}>{b.botId}</td>
                  <td>{b.name}</td>
                  <td><Badge tone="info">{b.keyAlgo}</Badge></td>
                  <td className="mono">{b.pubPrint}</td>
                  <td className="mono">{b.qpsLimit} / {b.dailyLimit.toLocaleString()}</td>
                  <td><Badge tone={toneOf(b.status)}>{b.status === 'active' ? '启用' : '冻结'}</Badge></td>
                  <td><Button size="sm" onClick={() => toggle(b)}>{b.status === 'active' ? '冻结' : '恢复'}</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="toolbar" style={{ borderBottom: 0, borderTop: '1px solid var(--border)' }}>
            <SearchInput value={kw} onChange={setKw} placeholder="搜索 bot_id / 名称 / pub_print…" />
            <span className="muted">共 {list.length} 个</span>
          </div>
        </Card>

        <Card title="算法与安全约束">
          <div className="card-body muted" style={{ lineHeight: 1.9 }}>
            · <span className="mono">pub_print = SHA256(alg_id || SPKI_DER)</span> 低 64 位；<br />
            · 登录优先 ed25519 &gt; ecdsa_p256 &gt; rsa_2048；<br />
            · DH 曲线优先 X25519 &gt; P-256；<br />
            · 挑战-应答签名覆盖 <span className="mono">nonce|pub_key|temp_key|key_print</span>，TTL 60s 防重放；<br />
            · 指纹冲突返回 <span className="mono">ERR_PUB_PRINT(6)</span>，避免中间人替换公钥。
          </div>
        </Card>
      </div>

      <Modal open={creating} title="新建机器人 / 注册公钥" onClose={() => setCreating(false)}
        footer={<><Button onClick={() => setCreating(false)}>取消</Button><Button variant="primary" onClick={create}>注册并生效</Button></>}>
        <div className="field"><label>机器人名称</label><input value={newName} onChange={e => setNewName(e.target.value)} placeholder="例如：告警通知机器人" /></div>
        <div className="field"><label>非对称算法 key_algo</label>
          <select value={newAlgo} onChange={e => setNewAlgo(e.target.value as BotApp['keyAlgo'])}>
            <option value="ed25519">ed25519（推荐）</option>
            <option value="ecdsa_p256">ecdsa_p256</option>
            <option value="rsa_2048">rsa_2048（兼容 v1）</option>
            <option value="sm2">sm2（国密场景）</option>
          </select></div>
        <div className="field"><label>QPS 限额</label><input type="number" min={1} value={newQps} onChange={e => setNewQps(Number(e.target.value))} /></div>
        <div className="field"><label>SPKI PEM 公钥（演示省略）</label>
          <textarea rows={3} placeholder="-----BEGIN PUBLIC KEY-----" /></div>
        <div className="hint">私钥仅由调用方/KMS 持有，管理平台不接收或保存私钥；轮换时保留旧 pub_print 直至宽限期结束。</div>
      </Modal>
    </>
  );
}
