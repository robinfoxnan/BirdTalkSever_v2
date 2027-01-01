import { useState } from 'react';
import { groups, users } from '../api';
import type { GroupItem, UserItem } from '../types';
import { Badge, Button, Card, Modal, PageHeader, SearchInput, Toolbar, toneOf } from '../components/Ui';

type ActionKind = 'disable' | 'recover' | 'delete' | 'kick' | 'dissolve';
type Target = { kind: 'user' | 'group'; item: UserItem | GroupItem; action: ActionKind };

const actionLabel: Record<ActionKind, string> = {
  disable: '禁用用户', recover: '恢复用户', delete: '注销用户', kick: '踢下线全部终端', dissolve: '解散群组',
};

export function UsersGroups({ notify }: { notify: (m: string) => void }) {
  const [tab, setTab] = useState<'users' | 'groups'>('users');
  const [kw, setKw] = useState('');
  const [userList, setUserList] = useState<UserItem[]>(users);
  const [groupList, setGroupList] = useState<GroupItem[]>(groups);
  const [target, setTarget] = useState<Target | null>(null);

  const confirm = () => {
    if (!target) return;
    if (target.kind === 'user') {
      const u = target.item as UserItem;
      const status = target.action === 'disable' ? 'disabled' : target.action === 'recover' ? 'ok' : 'deleted';
      setUserList(prev => prev.map(x => x.uid === u.uid ? {
        ...x, status, terminals: target.action === 'kick' || status !== 'ok' ? 0 : x.terminals,
      } : x));
      notify(`${actionLabel[target.action]}：uid=${u.uid}，已记录审计并广播终端会话变更`);
    } else {
      const g = target.item as GroupItem;
      setGroupList(prev => prev.map(x => x.gid === g.gid ? { ...x, status: 'dissolved' } : x));
      notify(`已解散群 gid=${g.gid}，写入 group_member_op / group_notice 并扇出系统通知`);
    }
    setTarget(null);
  };

  const filteredUsers = userList.filter(u =>
    u.uid.includes(kw) || u.userName.toLowerCase().includes(kw.toLowerCase()) || u.nickName.toLowerCase().includes(kw.toLowerCase()));
  const filteredGroups = groupList.filter(g =>
    g.gid.includes(kw) || g.groupName.toLowerCase().includes(kw.toLowerCase()));

  return (
    <>
      <PageHeader title="用户与群组治理" desc="账号状态、终端会话撤销与群资料/解散处置；所有写操作经 adminApi 审计"
        right={<Badge tone="info">RBAC · super_admin / ops / support</Badge>} />

      <Card>
        <Toolbar>
          <div className="tabs" style={{ padding: 0, borderBottom: 0 }}>
            <button className={`tab ${tab === 'users' ? 'active' : ''}`} onClick={() => setTab('users')}>用户 ({filteredUsers.length})</button>
            <button className={`tab ${tab === 'groups' ? 'active' : ''}`} onClick={() => setTab('groups')}>群组 ({filteredGroups.length})</button>
          </div>
          <div style={{ flex: 1 }} />
          <SearchInput value={kw} onChange={setKw} placeholder="搜索 uid / gid / 名称…" />
        </Toolbar>

        {tab === 'users' ? (
          <table>
            <thead><tr><th>UID</th><th>用户名 / 昵称</th><th>归属地</th><th>状态</th><th>在线终端</th><th>最近活跃</th><th>操作</th></tr></thead>
            <tbody>
              {filteredUsers.map(u => (
                <tr key={u.uid}>
                  <td className="mono" style={{ fontWeight: 600 }}>{u.uid}</td>
                  <td><b>{u.nickName}</b> <span className="muted mono">@{u.userName}</span></td>
                  <td className="mono">{u.homeRegion}</td>
                  <td><Badge tone={toneOf(u.status)}>{u.status === 'ok' ? '正常' : u.status === 'disabled' ? '已禁用' : '已注销'}</Badge></td>
                  <td className="mono">{u.terminals}</td>
                  <td className="muted">{u.lastActive}</td>
                  <td>
                    <div className="actions">
                      {u.status === 'ok' ? (
                        <Button size="sm" onClick={() => setTarget({ kind: 'user', item: u, action: 'disable' })}>禁用</Button>
                      ) : (
                        <Button size="sm" onClick={() => setTarget({ kind: 'user', item: u, action: 'recover' })}>恢复</Button>
                      )}
                      <Button size="sm" onClick={() => setTarget({ kind: 'user', item: u, action: 'kick' })}>踢下线</Button>
                      <Button size="sm" variant="danger" onClick={() => setTarget({ kind: 'user', item: u, action: 'delete' })}>注销</Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <table>
            <thead><tr><th>GID</th><th>群名称</th><th>类型</th><th>归属地</th><th>成员数</th><th>群主 UID</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>
              {filteredGroups.map(g => (
                <tr key={g.gid}>
                  <td className="mono" style={{ fontWeight: 600 }}>{g.gid}</td>
                  <td><b>{g.groupName}</b></td>
                  <td><Badge tone={g.groupType === 'channel' ? 'info' : 'neutral'}>{g.groupType}</Badge></td>
                  <td className="mono">{g.homeRegion}</td>
                  <td className="mono">{g.memberCount.toLocaleString()}</td>
                  <td className="mono">{g.ownerUid}</td>
                  <td><Badge tone={toneOf(g.status)}>{g.status === 'ok' ? '正常' : '已解散'}</Badge></td>
                  <td>
                    <Button size="sm" variant="danger" disabled={g.status === 'dissolved'}
                      onClick={() => setTarget({ kind: 'group', item: g, action: 'dissolve' })}>解散</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <div className="grid-2">
        <Card title="用户治理动作链路">
          <div className="card-body muted" style={{ lineHeight: 1.9 }}>
            · 禁用/注销：更新 MongoDB <span className="mono">users.status</span>，通知归属 coreServer；<br />
            · 踢下线：调 ssoServer <span className="mono">RevokeSession</span> 撤销所有终端令牌，clientGate 广播 <span className="mono">STATE_KICK_OFFLINE</span>；<br />
            · 按 <span className="mono">terminal_session_id</span> 精准失效，不影响该用户其他合法会话（管理员主动操作时可全量撤销）。
          </div>
        </Card>
        <Card title="群组治理动作链路">
          <div className="card-body muted" style={{ lineHeight: 1.9 }}>
            · 群资料变更/解散由归属 coreServer 单写执行；<br />
            · 权威状态写 <span className="mono">group_member_op</span> / <span className="mono">group_notice</span>；<br />
            · 同时生成 <span className="mono">BIZ_SYSTEM_NOTICE</span> / <span className="mono">BIZ_GROUP_NOTICE</span> 的 ChatMessage 通知视图，<span className="mono">sub_type = GroupOperationType</span>。
          </div>
        </Card>
      </div>

      <Modal open={!!target} title={target ? `${actionLabel[target.action]} · 二次确认` : ''} onClose={() => setTarget(null)}
        footer={<><Button onClick={() => setTarget(null)}>取消</Button><Button variant="danger" onClick={confirm}>确认执行</Button></>}>
        {target && (
          <>
            <div className="field"><label>操作对象</label>
              <div className="mono">{target.kind === 'user' ? `uid=${(target.item as UserItem).uid}` : `gid=${(target.item as GroupItem).gid}`}</div></div>
            <div className="hint">执行后写入审计日志（含 operator、trace_id），用户/群成员将收到状态事件或系统通知，不物理删除历史消息。</div>
          </>
        )}
      </Modal>
    </>
  );
}
