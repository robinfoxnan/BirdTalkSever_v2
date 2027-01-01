import { alerts, auditLogs, kpis, regions } from '../api';
import { Badge, Card, Icon, PageHeader, Sparkline, toneOf } from '../components/Ui';

export function Dashboard() {
  return (
    <>
      <PageHeader title="运行总览" desc="三地域实时连接、消息吞吐、扇出健康与告警态势（演示数据）"
        right={<><span className="demo-tag">Mock 数据 · 未连接 adminApi</span></>} />

      <div className="kpi-grid">
        {kpis.map(k => (
          <Card key={k.label} className="kpi">
            <div className="kpi-label">{k.label}</div>
            <div className="kpi-row">
              <div>
                <div className="kpi-val">{k.value}</div>
                <div className={`kpi-delta trend-${k.trend}`}>{k.delta} <span className="muted">较昨日</span></div>
              </div>
              <Sparkline values={k.series} color={k.trend === 'up' ? '#4f46e5' : '#0d9f6e'} />
            </div>
          </Card>
        ))}
      </div>

      <div className="grid-2">
        <Card title="地域连接与容量" subtitle="单地域 500 万长连接配额；接入层、消息 QPS、出站带宽独立评估">
          <div className="card-body">
            {regions.map(r => {
              const pct = Math.round(r.connections / r.capacity * 100);
              return (
                <div key={r.region} style={{ marginBottom: 18 }}>
                  <div className="region-row">
                    <div>
                      <span className="mono" style={{ fontWeight: 700 }}>{r.region}</span>
                      <span className="muted" style={{ marginLeft: 8 }}>{r.name}</span>
                    </div>
                    <b>{r.connections.toLocaleString()} <span className="muted" style={{ fontWeight: 400 }}>/ {r.capacity.toLocaleString()}</span></b>
                  </div>
                  <div className="progress"><div style={{ width: `${pct}%`, background: pct > 80 ? '#d9820b' : '#4f46e5' }} /></div>
                  <div className="region-sub">
                    <span>占用 {pct}%</span>
                    <span>入口 QPS {r.qps.toLocaleString()}</span>
                    <span>etcd <span className={`dot ${r.etcd === 'healthy' ? '' : 'warning'}`} /> {r.etcd === 'healthy' ? '正常' : '降级'}</span>
                    <span>MQ <span className={`dot ${r.mq === 'healthy' ? '' : 'warning'}`} /> {r.mq === 'healthy' ? '正常' : '积压'}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </Card>

        <Card title="实时告警" subtitle="vmalert + Alertmanager · Trace / Metrics / Logs 闭环"
          right={<Badge tone="danger">{alerts.filter(a => a.severity === 'critical').length} 条严重</Badge>}>
          <div className="card-body">
            {alerts.map(a => (
              <div className="alert-item" key={a.id}>
                <div className={`alert-bar ${a.severity}`} />
                <div style={{ flex: 1 }}>
                  <div><b>{a.rule}</b> <Badge tone={toneOf(a.severity)}>{a.severity}</Badge></div>
                  <p>{a.detail}</p>
                  <p className="mono">{a.target}</p>
                </div>
                <div className="alert-time">{a.time}</div>
              </div>
            ))}
          </div>
        </Card>
      </div>

      <Card title="最近管理操作" subtitle="所有写操作记录到 auth_audit / owner_route_audit，带 trace_id 可追溯">
        <table>
          <thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>对象</th><th>结果</th><th>Trace ID</th></tr></thead>
          <tbody>
            {auditLogs.map(l => (
              <tr key={l.id}>
                <td className="mono">{l.time}</td>
                <td>{l.operator}</td>
                <td className="mono">{l.action}</td>
                <td>{l.target}</td>
                <td><Badge tone={toneOf(l.result)}>{l.result === 'success' ? '成功' : '拒绝'}</Badge></td>
                <td className="mono">{l.traceId}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}
