import { useEffect, useState } from 'react';
import { listUsers, listUserRoles, removeUser, saveManager, type ManagedUser, type UserRole } from '../api/users';
import { listConfigurations, type ConfigurationSummary } from '../api/configurations';
import { Modal } from '../ui/Modal';

const MANAGER_ROLE = 'Configuration Manager';

export function UsersPanel({ currentUserId }: { currentUserId: number }) {
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [role, setRole] = useState<UserRole>();
  const [configs, setConfigs] = useState<ConfigurationSummary[]>([]);
  const [editing, setEditing] = useState<ManagedUser | null>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  async function load() {
    setLoading(true);
    setError('');
    try {
      const [accounts, roles, configurations] = await Promise.all([listUsers(), listUserRoles(), listConfigurations()]);
      setUsers(accounts);
      setRole(roles.find((item) => item.name === MANAGER_ROLE));
      setConfigs(configurations);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  async function deleteAccount(account: ManagedUser) {
    if (!window.confirm(`Delete account "${account.login}"?`)) return;
    try {
      await removeUser(account.id);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <h2 className="panel-title">Users &amp; permissions</h2>
        <button className="btn btn-sm btn-primary" disabled={!role || loading} onClick={() => setEditing(null)}>Add manager</button>
      </div>
      {error && <div className="banner banner-alert" role="alert">{error} <button className="btn btn-sm" onClick={() => void load()}>Retry</button></div>}
      {loading && <div className="empty">Loading accounts…</div>}
      {!loading && !role && !error && <div className="banner">The Configuration Manager role is unavailable. Update the server.</div>}
      {users.map((account) => (
        <div className="set-row" key={account.id}>
          <span className="k">
            {account.name || account.login}
            <small>{account.login} · {account.userRole.name}</small>
            <small>{account.allConfigAvailable ? 'All configurations' : (account.configurations ?? []).map((item) => item.name).join(', ') || 'No configurations assigned'}</small>
          </span>
          {account.id !== currentUserId && account.userRole.name === MANAGER_ROLE && (
            <span className="v" style={{ display: 'flex', gap: 8 }}>
              <button className="btn btn-sm" onClick={() => setEditing(account)}>Edit</button>
              <button className="btn btn-sm btn-danger" onClick={() => void deleteAccount(account)}>Delete</button>
            </span>
          )}
        </div>
      ))}
      {editing !== undefined && role && (
        <ManagerEditor account={editing} role={role} configs={configs}
          onClose={() => setEditing(undefined)} onSaved={() => { setEditing(undefined); void load(); }} />
      )}
    </section>
  );
}

function ManagerEditor({ account, role, configs, onClose, onSaved }: {
  account: ManagedUser | null;
  role: UserRole;
  configs: ConfigurationSummary[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [login, setLogin] = useState(account?.login ?? '');
  const [name, setName] = useState(account?.name ?? '');
  const [email, setEmail] = useState(account?.email ?? '');
  const [password, setPassword] = useState('');
  const [selected, setSelected] = useState(account?.configurations ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const options = [...configs, ...selected.filter((item) => !configs.some((config) => config.id === item.id))];

  async function save() {
    setBusy(true);
    setError('');
    try {
      await saveManager({ id: account?.id, login, name, email, password, role, configurations: selected });
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal ariaLabel={account ? 'Edit manager' : 'Add manager'} onClose={busy ? undefined : onClose}>
      <h3>{account ? 'Edit configuration manager' : 'Add configuration manager'}</h3>
      <form onSubmit={(e) => { e.preventDefault(); void save(); }} style={{ display: 'grid', gap: 12 }}>
        <label className="field"><span>Login</span><input className="input" value={login} required onChange={(e) => setLogin(e.target.value)} /></label>
        <label className="field"><span>Name</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="field"><span>Email</span><input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label className="field"><span>{account ? 'New password (optional)' : 'Password'}</span><input className="input" type="password" autoComplete="new-password" value={password} required={!account} onChange={(e) => setPassword(e.target.value)} /></label>
        <fieldset style={{ border: '1px solid var(--line)', borderRadius: 8, padding: 12, maxHeight: 240, overflowY: 'auto' }}>
          <legend>Assigned configurations</legend>
          {options.length === 0 && <p>No configurations available.</p>}
          {options.map((config) => (
            <label key={config.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0' }}>
              <input type="checkbox" checked={selected.some((item) => item.id === config.id)}
                onChange={(e) => setSelected((previous) => e.target.checked ? [...previous, config] : previous.filter((item) => item.id !== config.id))} />
              {config.name || 'Unavailable configuration'}{!configs.some((item) => item.id === config.id) && ' (unavailable)'}
            </label>
          ))}
        </fieldset>
        <small>Managers can edit these configurations and manage their devices. Select at least one configuration.</small>
        {error && <div className="banner banner-alert" role="alert">{error}</div>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !login.trim() || !selected.length || (!account && !password)}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </Modal>
  );
}
