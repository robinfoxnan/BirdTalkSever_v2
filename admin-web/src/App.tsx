import { useEffect, useState } from 'react';
import { alerts, dlqMessages } from './api';
import { Badge, Icon, type IconName } from './components/Ui';
import { Config } from './pages/Config';
import { Dashboard } from './pages/Dashboard';
import { KeysBots } from './pages/KeysBots';
import { Moderation } from './pages/Moderation';
import { MqOps } from './pages/MqOps';
import { Observability } from './pages/Observability';
import { OwnerRoutes } from './pages/OwnerRoutes';
import { UsersGroups } from './pages/UsersGroups';

type PageId = 'dashboard' | 'config' | 'owners' | 'users' | 'moderation' | 'keys' | 'mq' | 'observability';

interface NavGroup { label: string; items: { id: PageId; label: string; icon: IconName; count?: number }[] }

export default function App() {
  const [page, setPage] = useState<PageId>('dashboard');
  const [toast, setToast] = useState<string | null>(null);
  const [mobileNav, setMobileNav] = useState(false);

  const notify = (msg: string) => setToast(msg);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3600);
    return () => clearTimeout(t);
  }, [toast]);

  const nav: NavGroup[] = [
    { label: '运行态势', items: [{ id: 'dashboard', label: '运行总览', icon: 'dashboard' }] },
    { label: '架构治理', items: [
      { id: 'config', label: '配置与灰度', icon: 'sliders' },
      { id: 'owners', label: '归属与 Epoch', icon: 'route' },
    ] },
    { label: '业务治理', items: [
      { id: 'users', label: '用户与群组', icon: 'users' },
      { id: 'moderation', label: '内容审核', icon: 'shield' },
      { id: 'keys', label: '机器人与公钥', icon: 'bot' },
    ] },
    { label: '运维排障', items: [
      { id: 'mq', label: 'MQ 与死信', icon: 'queue', count: dlqMessages.length },
      { id: 'observability', label: '可观测与告警', icon: 'chart', count: alerts.length },
    ] },
  ];

  const titles: Record<PageId, string> = {
    dashboard: '运行总览', config: '配置与灰度发布', owners: '归属路由与 Epoch 切换',
    users: '用户与群组治理', moderation: '内容审核处置', keys: '机器人与公钥管理',
    mq: 'MQ 运维与死信补偿', observability: '可观测与告警',
  };

  const go = (id: PageId) => { setPage(id); setMobileNav(false); };

  return (
    <div className="app">
      <aside className={`sidebar ${mobileNav ? 'open' : ''}`}>
        <div className="brand">
          <div className="brand-mark">BT</div>
          <div>
            <div className="brand-title">BirdTalk IM v2</div>
            <div className="brand-sub">平台管理控制台</div>
          </div>
        </div>
        <nav className="nav">
          {nav.map(g => (
            <div key={g.label}>
              <div className="nav-group">{g.label}</div>
              {g.items.map(item => (
                <button key={item.id} className={`nav-item ${page === item.id ? 'active' : ''}`} onClick={() => go(item.id)}>
                  <Icon name={item.icon} size={16} />
                  <span>{item.label}</span>
                  {item.count !== undefined && <span className="count">{item.count}</span>}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="avatar">AL</div>
          <div className="who"><b>admin.li</b><span>super_admin · 内网访问</span></div>
          <Icon name="logout" size={16} />
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="topbar-left">
            <button className="icon-btn" onClick={() => setMobileNav(v => !v)} aria-label="切换导航"><Icon name="menu" /></button>
            <div className="breadcrumb">BirdTalk v2 / <b>{titles[page]}</b></div>
          </div>
          <div className="topbar-right">
            <span className="demo-tag">React 原型 · Mock 数据</span>
            <div className="region-pill"><span className="dot" /> 三地域在线 <span className="mono">cn_hz / cn_sn / cn_hb</span></div>
            <div className="bell-wrap">
              <button className="icon-btn" onClick={() => go('observability')} aria-label="查看告警">
                <Icon name="bell" />
                {alerts.length > 0 && <span className="bell-count">{alerts.length}</span>}
              </button>
            </div>
          </div>
        </header>

        <main className="content">
          {page === 'dashboard' && <Dashboard />}
          {page === 'config' && <Config notify={notify} />}
          {page === 'owners' && <OwnerRoutes notify={notify} />}
          {page === 'users' && <UsersGroups notify={notify} />}
          {page === 'moderation' && <Moderation notify={notify} />}
          {page === 'keys' && <KeysBots notify={notify} />}
          {page === 'mq' && <MqOps notify={notify} />}
          {page === 'observability' && <Observability />}
        </main>
      </div>

      {toast && <div className="toast"><Badge tone="ok"><Icon name="check" size={12} /></Badge><span>{toast}</span></div>}
    </div>
  );
}
