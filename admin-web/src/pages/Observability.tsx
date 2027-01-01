import { alerts, auditLogs } from '../api';
import { Badge, Card, PageHeader, toneOf } from '../components/Ui';

export function Observability() {
  return (
    <>
      <PageHeader title="可观测与告警" desc="Metrics → Logs → Trace 按 trace_id 闭环；对应详细设计 19 APM 与联调清单"
        right={<Badge tone="info">Prometheus · vmalert · Jaeger · Loki</Badge>} />

      <div className="grid-2">
        <Card title="活跃告警规则" subtitle="影响消息可靠性与扇出时延的核心规则">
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

        <Card title="核心 SLO 与流量方向指标" subtitle="按 from_uid → to_uid 标注入站与出站消息数/字节数">
          <div className="card-body muted" style={{ lineHeight: 2 }}>
            <div><b>Accepted → Persisted P99</b>：目标 ≤ 120 ms，当前 84 ms <Badge tone="ok">达标</Badge></div>
            <div><b>扇出投递成功率</b>：目标 ≥ 99.95%，当前 99.982% <Badge tone="ok">达标</Badge></div>
            <div><b>归属切换旧 epoch 拒绝率</b>：切换后 60s 内观察 ERR_OWNER_EPOCH_STALE <Badge tone="info">监控中</Badge></div>
            <div><b>入站流量</b>：按 (from_uid, to_uid) 与 (from_uid, group_id) 聚合</div>
            <div><b>出站流量</b>：按每条群聊下行副本的 (from_uid, to_uid) 累加，与 ChatMessage.to_uid 对齐</div>
            <div><b>Trace 上下文</b>：W3C traceparent 经 clientGate → dataWriter → fanoutServer → interGate 透传</div>
          </div>
        </Card>
      </div>

      <Card title="管理操作审计（可按 trace_id 跳转）" subtitle="所有写操作保留 operator、目标、结果与链路标识">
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
