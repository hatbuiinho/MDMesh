import { useEffect, useMemo, useState } from 'react';
import { AppShell } from '../ui/AppShell';
import { useAuth } from '../auth/AuthContext';
import { isConfigurationScoped } from '../api/auth';
import { useToast } from '../ui/toast';
import {
  getConfigurations,
  getConfigurationApps,
  saveConfiguration,
  deleteConfiguration,
  copyConfiguration,
  type Configuration,
  type ConfigApp,
} from '../api/configurations';
import { listApplications, type Application } from '../api/applications';
import { getSyncSummary, type ConfigSyncSummary } from '../api/configSync';
import {
  PRIMARY_FIELDS,
  LEGACY_FIELDS,
  GROUP_ORDER,
  type FieldDef,
} from '../data/configFields';
import { AppPicker } from '../components/AppPicker';
import { SyncBar } from '../components/SyncBar';
import { KioskChangeConfirm, kioskAffectingChanges } from '../components/KioskChangeConfirm';
import { Modal } from '../ui/Modal';
import { NetworkPolicyEditor } from '../components/NetworkPolicyEditor';
import { AppUsagePolicyEditor } from '../components/AppUsagePolicyEditor';
import { WebFilterAppSelector, webFilterPackages } from '../components/WebFilterAppSelector';

const APP_MANAGEMENT = 'App management';
const APP_TABS = ['App access', 'Usage limits', 'Network access'] as const;
type AppTab = typeof APP_TABS[number];
const WEB_FIELDS = new Set(['webAccessMode', 'webAccessDomains', 'webAccessScope', 'webAccessPackages']);

// The seeded device-template defaults are locked: view-only, and used as bases
// for new configs (start from scratch or from one of these).
const DEFAULT_CONFIG_NAMES = new Set([
  'Managed Launcher',
  'MIUI (Xiaomi Redmi)',
  'Background (Agent) Mode',
]);
const isLocked = (c: Configuration) => DEFAULT_CONFIG_NAMES.has(c.name);

// The configurations INSERT sets every column explicitly, so NOT-NULL columns
// can't fall back to their DB defaults — a blank config must supply them or the
// insert fails (e.g. "null value in column pushoptions"). customerId is set
// server-side (insertRecord); applications must be a (possibly empty) array.
const NEW_CONFIG_DEFAULTS: Partial<Configuration> = {
  type: 0,
  pushOptions: 'mqttWorker',
  appPermissions: 'GRANTALL',
  requestUpdates: 'DONOTTRACK',
  downloadUpdates: 'UNLIMITED',
  desktopHeader: 'NO_HEADER',
  iconSize: 'SMALL',
  defaultFilePath: '/',
  systemUpdateType: 0,
  useDefaultDesignSettings: true,
};

/** A fresh editable draft, optionally seeded from a base config. */
function cloneForNew(base: Configuration | null): Configuration {
  if (!base) return { ...NEW_CONFIG_DEFAULTS, name: '', applications: [] } as Configuration;
  const c: Configuration = { ...base, name: `${base.name} copy` };
  delete c.id;
  delete c.qrCodeKey;
  c.applications = (base.applications ?? []).map((a) => ({ ...a }));
  return c;
}

export function ConfigurationsPage() {
  const toast = useToast();
  const { user } = useAuth();
  const scoped = isConfigurationScoped(user);
  const [configs, setConfigs] = useState<Configuration[] | null>(null);
  const [apps, setApps] = useState<Application[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Configuration | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [chooserOpen, setChooserOpen] = useState(false);
  const [copyOf, setCopyOf] = useState<Configuration | null>(null);
  const [sync, setSync] = useState<Record<number, ConfigSyncSummary>>({});
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'kiosk' | 'used' | 'attention'>('all');

  const load = async () => {
    setError(null);
    const [configResult, syncResult] = await Promise.allSettled([getConfigurations(), getSyncSummary()]);
    if (configResult.status === 'fulfilled') setConfigs(configResult.value);
    else { setConfigs([]); setError('Could not load configurations.'); }
    if (syncResult.status === 'fulfilled') setSync(Object.fromEntries(syncResult.value.map((r) => [r.configurationId, r])));
  };

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    if (!editing || apps.length) return;
    let cancelled = false;
    void listApplications().then((rows) => {
      if (!cancelled) setApps(rows.filter((x) => (x.type ?? 'app') !== 'web'));
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [apps.length, editing]);

  const visibleConfigs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (configs ?? []).filter((c) => {
      const row = c.id == null ? undefined : sync[c.id];
      const matchesQuery = !q || c.name.toLowerCase().includes(q) || String(c.description ?? '').toLowerCase().includes(q);
      const matchesFilter = filter === 'all'
        || (filter === 'kiosk' && c.kioskMode === true)
        || (filter === 'used' && (row?.total ?? 0) > 0)
        || (filter === 'attention' && ((row?.outOfSync ?? 0) + (row?.neverSeen ?? 0)) > 0);
      return matchesQuery && matchesFilter;
    });
  }, [configs, filter, query, sync]);

  if (editing) {
    return (
      <AppShell title="Configuration">
        <ConfigEditor
          key={editing.id ?? editing.name}
          initial={editing}
          apps={apps}
          onLibraryAppAdded={(app) => setApps((current) => [...current.filter((item) => item.id !== app.id), app])}
          readOnly={readOnly}
          deviceCount={editing.id != null ? affectedDeviceCount(sync[editing.id]) : 0}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
          onDuplicate={scoped ? undefined : () => {
            setEditing(cloneForNew(editing));
            setReadOnly(false);
          }}
        />
      </AppShell>
    );
  }

  return (
    <AppShell title="Configurations">
      <div className="page-head">
        <h1>Configurations</h1>
        {!scoped && <button className="btn btn-dark" onClick={() => setChooserOpen(true)}>
          New configuration
        </button>}
      </div>

      {error && <div className="banner banner-alert">{error}</div>}

      <div className="cfg-list-toolbar">
        <input className="input" type="search" placeholder="Search configurations…" value={query} onChange={(e) => setQuery(e.target.value)} />
        <select className="sel" value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)} aria-label="Filter configurations">
          <option value="all">All configurations</option>
          <option value="kiosk">Kiosk</option>
          <option value="used">Assigned to devices</option>
          <option value="attention">Needs attention</option>
        </select>
      </div>

      {configs === null ? (
        <div className="panel"><div className="empty"><span className="spin" /> Loading…</div></div>
      ) : configs.length === 0 ? (
        <div className="panel"><div className="empty"><span className="label">No configurations</span>{scoped ? "No configurations are assigned to your account." : "Create one to use as a device template."}</div></div>
      ) : (
        <div className="cfg-grid">
          {visibleConfigs.map((c) => (
            <ConfigCard
              key={c.id}
              c={c}
              locked={isLocked(c)}
              appName={appNameForVersionId(apps, c.mainAppId as number | undefined)}
              sync={c.id != null ? sync[c.id] : undefined}
              onEdit={() => {
                setReadOnly(isLocked(c));
                setEditing(c);
              }}
              onCopy={scoped ? undefined : () => setCopyOf(c)}
              onDelete={scoped ? undefined : () => void doDelete(c)}
            />
          ))}
          {!visibleConfigs.length && <div className="panel empty">No configurations match these filters.</div>}
        </div>
      )}

      {copyOf && (
        <CopyModal
          source={copyOf}
          onClose={() => setCopyOf(null)}
          onDone={() => {
            setCopyOf(null);
            void load();
          }}
        />
      )}

      {chooserOpen && (
        <NewChooser
          defaults={(configs ?? []).filter(isLocked)}
          onClose={() => setChooserOpen(false)}
          onPick={(base) => {
            setEditing(cloneForNew(base));
            setReadOnly(false);
            setChooserOpen(false);
          }}
        />
      )}
    </AppShell>
  );

  async function doDelete(c: Configuration) {
    if (c.id == null) return;
    if (!window.confirm(`Delete configuration "${c.name}"? This cannot be undone.`)) return;
    try {
      await deleteConfiguration(c.id);
      toast.push('ok', 'Configuration deleted', c.name);
      void load();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '';
      toast.push('err', 'Delete failed', /device/i.test(msg) ? 'Devices still use this configuration.' : msg);
    }
  }
}

/**
 * Devices that will actually re-apply kiosk: agents too old for config.apply ("unsupported") won't.
 * null = no sync summary for this configuration — the caller fails closed (dialog without a number).
 */
function affectedDeviceCount(row: ConfigSyncSummary | undefined): number | null {
  return row ? Math.max(0, row.total - row.unsupported) : null;
}

// configurations.mainAppId is an applicationVersions.id (NOT an applications.id): the server
// maps it back to the assigned app via configurationApplications.applicationVersionId.

/** The version id the main-app picker writes for an app: its assigned version, else its latest. */
function versionIdForApp(app: Application, assigned: ConfigApp[]): number | undefined {
  return assigned.find((x) => x.id === app.id)?.usedVersionId ?? app.latestVersion;
}

/** Display name for a mainAppId (a version id); a dash when it can't be resolved. */
function appNameForVersionId(apps: Application[], versionId?: number, assigned: ConfigApp[] = []): string {
  if (versionId == null) return '—';
  const a = assigned.find((x) => x.usedVersionId === versionId);
  if (a) return a.name ?? a.pkg ?? '—';
  return apps.find((x) => x.latestVersion === versionId)?.name ?? '—';
}

function ConfigCard({
  c,
  locked,
  appName,
  sync,
  onEdit,
  onCopy,
  onDelete,
}: {
  c: Configuration;
  locked: boolean;
  appName: string;
  sync?: ConfigSyncSummary;
  onEdit: () => void;
  onCopy?: () => void;
  onDelete?: () => void;
}) {
  const appCount = (c.applications?.length ?? 0);
  return (
    <div className="cfg-card">
      <div className="cfg-top">
        <div className="cfg-nm">{c.name}</div>
        {locked ? <span className="cfg-badge default">Default</span> : null}
        {c.kioskMode ? <span className="cfg-badge">Kiosk</span> : null}
      </div>
      {c.description ? <div className="cfg-desc">{String(c.description)}</div> : null}
      <div className="cfg-meta">
        <span><span className="k">Main app</span><span className="v">{appName}</span></span>
        <span><span className="k">Apps</span><span className="v">{appCount}</span></span>
        <span>
          <span className="k">Devices</span>
          <span className="v">{sync ? sync.total : '…'}</span>
        </span>
      </div>
      <SyncBar s={sync} />
      <div className="cfg-actions">
        <button className="btn btn-sm btn-primary" onClick={onEdit}>{locked ? 'View' : 'Edit'}</button>
        {onCopy && <button className="btn btn-sm" onClick={onCopy}>{locked ? 'Use as template' : 'Copy'}</button>}
        {!locked && onDelete && <button className="btn btn-sm btn-danger" onClick={onDelete}>Delete</button>}
      </div>
    </div>
  );
}

function NewChooser({
  defaults,
  onClose,
  onPick,
}: {
  defaults: Configuration[];
  onClose: () => void;
  onPick: (base: Configuration | null) => void;
}) {
  return (
    <Modal onClose={onClose} ariaLabel="New configuration">
        <h3>New configuration</h3>
        <p className="muted" style={{ margin: '2px 0 14px' }}>Start from scratch, or base it on a default template.</p>
        <div className="chooser-list">
          <button className="chooser-opt" onClick={() => onPick(null)}>
            <span className="chooser-nm">Blank configuration</span>
            <span className="chooser-sub">Empty template — set everything yourself.</span>
          </button>
          {defaults.map((d) => (
            <button key={d.id} className="chooser-opt" onClick={() => onPick(d)}>
              <span className="chooser-nm">Based on “{d.name}”</span>
              <span className="chooser-sub">Copy this default’s settings and apps, then customise.</span>
            </button>
          ))}
        </div>
        <div className="modal-actions">
          <button className="btn" onClick={onClose}>Cancel</button>
        </div>
    </Modal>
  );
}

function CopyModal({ source, onClose, onDone }: { source: Configuration; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(`${source.name} copy`);
  const [busy, setBusy] = useState(false);
  async function go() {
    if (!name.trim() || source.id == null) return;
    setBusy(true);
    try {
      await copyConfiguration(source.id, name.trim(), source.description as string | undefined);
      toast.push('ok', 'Configuration copied', name.trim());
      onDone();
    } catch (e) {
      toast.push('err', 'Copy failed', e instanceof Error ? e.message : '');
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal onClose={busy ? undefined : onClose} ariaLabel="Copy configuration">
        <h3>Copy configuration</h3>
        <label className="field"><span>New name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
        <div className="modal-actions">
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !name.trim()} onClick={() => void go()}>
            {busy ? 'Copying…' : 'Copy'}
          </button>
        </div>
    </Modal>
  );
}

// ── Editor ────────────────────────────────────────────────────────────────-
function ConfigEditor({
  initial,
  apps,
  onLibraryAppAdded,
  readOnly,
  deviceCount,
  onCancel,
  onSaved,
  onDuplicate,
}: {
  initial: Configuration;
  apps: Application[];
  onLibraryAppAdded: (app: Application) => void;
  readOnly: boolean;
  /** Devices that will re-apply kiosk; null when unknown (confirm without a number). */
  deviceCount: number | null;
  onCancel: () => void;
  onSaved: () => void;
  onDuplicate?: () => void;
}) {
  const toast = useToast();
  const [draft, setDraft] = useState<Configuration>(() => ({ ...initial }));
  // The unmodified starting point for change detection (e.g. kioskAffectingChanges).
  // Kept separate from `initial` because the list endpoint omits `applications` —
  // once the real assigned apps load, both `draft` and `baseline` are updated so
  // comparisons don't see a spurious apps diff on every save.
  const [baseline, setBaseline] = useState<Configuration>(() => ({ ...initial }));
  const [advanced, setAdvanced] = useState(false);
  const [activeSection, setActiveSection] = useState<string>(() => GROUP_ORDER[0] ?? 'Applications');
  const [appTab, setAppTab] = useState<AppTab>('App access');
  const [visitedTabs, setVisitedTabs] = useState<Set<AppTab>>(() => new Set(['App access']));
  const selectAppTab = (tab: AppTab) => {
    setAppTab(tab);
    setVisitedTabs((current) => new Set([...current, tab]));
  };
  const [usageDirty, setUsageDirty] = useState(false);
  const [networkDirty, setNetworkDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [confirmKeys, setConfirmKeys] = useState<string[] | null>(null);
  const isNew = initial.id == null;

  // The list endpoint doesn't carry a config's assigned apps, so for an existing
  // config we must fetch them here. Until they arrive, block save — otherwise a
  // PUT (which replaces the whole app set) would wipe the config's apps.
  // A failed fetch does NOT unblock save (fail closed): with desired state, saving an
  // empty app set would also wipe the kiosk allowlist on every device. Offer a retry.
  const [appsReady, setAppsReady] = useState(isNew);
  const [appsError, setAppsError] = useState(false);
  const [appsAttempt, setAppsAttempt] = useState(0);
  useEffect(() => {
    if (initial.id == null) return;
    let cancelled = false;
    setAppsError(false);
    getConfigurationApps(initial.id)
      .then((assigned) => {
        if (cancelled) return;
        setDraft((d) => ({ ...d, applications: assigned }));
        setBaseline((b) => ({ ...b, applications: assigned }));
        setAppsReady(true);
      })
      .catch(() => {
        if (!cancelled) setAppsError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [initial.id, appsAttempt]);

  const set = (key: string, value: unknown) => setDraft((d) => ({ ...d, [key]: value }));

  const accessMode = draft.appBlocklist ? 'BLOCKLIST' : draft.appAllowlist ? 'ALLOWLIST' : 'OFF';
  const allowed: ConfigApp[] = (draft.applications as ConfigApp[] | undefined) ?? [];
  const allowedIds = useMemo(() => new Set(allowed.map((a) => a.id)), [allowed]);

  function addApps(chosen: Application[]) {
    const entries: ConfigApp[] = chosen.map((app) => ({
      id: app.id,
      name: app.name,
      pkg: app.pkg,
      version: app.version,
      // Same version the server would default to; lets the main-app picker resolve it.
      usedVersionId: app.latestVersion,
      action: 1,
      showIcon: true,
      remove: false,
    }));
    set('applications', [...allowed, ...entries]);
  }
  function removeApp(id: number) {
    set('applications', allowed.filter((a) => a.id !== id));
  }
  function setAppAction(id: number, action: number) {
    set('applications', allowed.map((a) => (a.id === id ? { ...a, action } : a)));
  }

  function requestSave() {
    if (usageDirty || networkDirty) {
      setActiveSection(APP_MANAGEMENT);
      selectAppTab(usageDirty ? 'Usage limits' : 'Network access');
      toast.push('err', 'Unsaved app policies', 'Save or discard the policy changes in this tab before saving the configuration.');
      return;
    }
    if (!String(draft.name ?? '').trim()) {
      toast.push('err', 'Name required', 'Give the configuration a name.');
      return;
    }
    if (!appsReady) {
      toast.push('err', 'Still loading', 'The assigned apps are still loading — try again in a moment.');
      return;
    }
    if (accessMode === 'BLOCKLIST' && draft.kioskMode && draft.mainAppId != null) {
      const main = allowed.find((app) => app.usedVersionId === draft.mainAppId);
      if (main?.pkg && webFilterPackages(draft.appBlocklistPackages).includes(main.pkg)) {
        setActiveSection(APP_MANAGEMENT);
        selectAppTab('App access');
        toast.push('err', 'Kiosk app is blocked', 'Remove the main kiosk app from the blocklist before saving.');
        return;
      }
    }
    const hasAssignedAllowedApp = allowed.some((a) => (a.action ?? 1) === 1 && a.pkg?.trim());
    const hasAdditionalAllowedPackage = Boolean(String(draft.appAllowlistPackages ?? '').trim());
    if (accessMode === 'ALLOWLIST' && !hasAssignedAllowedApp && !hasAdditionalAllowedPackage) {
      toast.push('err', 'Allowed app required', 'Add an app with the Install action or select an additional allowed app before enabling the app allowlist.');
      return;
    }
    const webMode = String(draft.webAccessMode ?? 'OFF');
    const webDomains = String(draft.webAccessDomains ?? '').split(/[,\s]+/).map((v) => v.trim()).filter(Boolean);
    if (webMode === 'ALLOWLIST' && webDomains.length === 0) {
      toast.push('err', 'Allowed domain required', 'Add at least one domain before enabling the web allowlist.');
      return;
    }
    if (webMode !== 'OFF' && draft.webAccessScope === 'SELECTED') {
      const packages = webFilterPackages(draft.webAccessPackages);
      if (packages.length === 0 || packages.some((pkg) => !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(pkg))) {
        toast.push('err', 'Apps required', 'Select at least one Android app from the Library.');
        return;
      }
    }
    const invalidDomain = webDomains.find((raw) => {
      const domain = raw.toLowerCase().replace(/^\*\./, '');
      return domain.includes('://') || domain.includes('/') || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(domain);
    });
    if (invalidDomain) {
      toast.push('err', 'Invalid domain', `Use a hostname without protocol or path: ${invalidDomain}`);
      return;
    }
    const keys = isNew ? [] : kioskAffectingChanges(baseline, draft);
    // deviceCount null = unknown -> confirm anyway (fail closed); 0 = no device will re-apply.
    if (keys.length > 0 && deviceCount !== 0) { setConfirmKeys(keys); return; }
    void doSave();
  }

  async function doSave() {
    setBusy(true);
    try {
      await saveConfiguration(draft);
      toast.push('ok', isNew ? 'Configuration created' : 'Configuration saved', String(draft.name));
      onSaved();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '';
      toast.push('err', 'Save failed', /duplicate/i.test(msg) ? 'A configuration with that name exists.' : msg);
    } finally {
      setBusy(false);
    }
  }

  const enforcedByGroup = GROUP_ORDER.map((g) => ({
    group: g,
    fields: PRIMARY_FIELDS.filter((f) => f.group === g && !WEB_FIELDS.has(f.key)),
  })).filter((x) => x.fields.length > 0);

  const legacyByGroup = GROUP_ORDER.map((g) => ({
    group: g,
    fields: LEGACY_FIELDS.filter((f) => f.group === g),
  })).filter((x) => x.fields.length > 0);
  const sectionKeys = [...enforcedByGroup.map((x) => x.group === 'Apps' ? APP_MANAGEMENT : x.group), 'Legacy fields'];
  const dirty = useMemo(() => !readOnly && JSON.stringify(draft) !== JSON.stringify(baseline), [baseline, draft, readOnly]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const safeCancel = () => {
    if (!(dirty || usageDirty || networkDirty) || window.confirm('Discard unsaved configuration changes?')) onCancel();
  };

  return (
    <>
      <div className="crumb">
        <a href="/configs" onClick={(e) => { e.preventDefault(); safeCancel(); }}>Configurations</a>
        {' / '}{isNew ? 'New' : String(initial.name)}
      </div>

      <div className="cfg-editbar">
        <h1 style={{ fontSize: 22, fontWeight: 700, letterSpacing: '-0.02em', margin: 0 }}>
          {isNew ? 'New configuration' : String(initial.name)}
        </h1>
        <div style={{ flex: 1 }} />
        {(dirty || usageDirty || networkDirty) && <span className="cfg-unsaved">Unsaved changes</span>}
        <button className="btn" onClick={safeCancel} disabled={busy}>{readOnly ? 'Back' : 'Cancel'}</button>
        {readOnly ? (
          onDuplicate && <button className="btn btn-primary" onClick={onDuplicate}>Duplicate to edit</button>
        ) : (
          <button className="btn btn-primary" onClick={requestSave} disabled={busy || !appsReady}>
            {busy ? 'Saving…' : !appsReady && !appsError ? 'Loading…' : 'Save'}
          </button>
        )}
      </div>

      {appsError && !appsReady ? (
        <div className="banner banner-alert" role="alert" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span>Could not load this configuration’s assigned apps. Saving is disabled so the app list (and kiosk allowlist) is not wiped.</span>
          <button className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={() => setAppsAttempt((n) => n + 1)}>
            Retry
          </button>
        </div>
      ) : null}

      {confirmKeys ? (
        <KioskChangeConfirm
          count={deviceCount}
          keys={confirmKeys}
          onCancel={() => setConfirmKeys(null)}
          onConfirm={() => { setConfirmKeys(null); void doSave(); }}
        />
      ) : null}

      {readOnly && (
        <div className="banner cfg-default-note">
          This is a built-in default template — view only. {onDuplicate && <>Use <b>Duplicate to edit</b> to make your own editable copy.</>}
        </div>
      )}

      <div className="cfg-editor-layout">
        <nav className="cfg-section-nav" aria-label="Configuration sections">
          <select className="sel cfg-section-select" value={activeSection} onChange={(e) => setActiveSection(e.target.value)} aria-label="Configuration section">
            {sectionKeys.map((section) => <option key={section}>{section}</option>)}
          </select>
          <div className="cfg-section-buttons">
            {sectionKeys.map((section) => <button key={section} type="button" className={activeSection === section ? 'on' : ''} onClick={() => setActiveSection(section)}>{section}</button>)}
          </div>
        </nav>
        <main className="cfg-editor-content">
      {enforcedByGroup.filter(({ group }) => group !== 'Apps' && group === activeSection).map(({ group, fields }) => (
        <section className="panel cfg-panel" key={group}>
          <div className="cfg-sec-h">{group}</div>
          {fields.map((f) => (
            <Field key={f.key} def={f} value={draft[f.key]} apps={apps} assigned={allowed} onLibraryAppAdded={onLibraryAppAdded} disabled={readOnly} onChange={(v) => set(f.key, v)} />
          ))}
        </section>
      ))}

      <div hidden={activeSection !== APP_MANAGEMENT}>
        <div className="panel cfg-panel app-management-head">
          <h2>App management</h2>
          <p className="note">Manage which apps devices can use, when they can use them, and their internet access.</p>
          <div className="app-management-tabs" role="group" aria-label="App management views">
            {APP_TABS.map((tab) => <button key={tab} type="button" aria-pressed={appTab === tab} className={appTab === tab ? 'on' : ''} onClick={() => selectAppTab(tab)}>{tab}{((tab === 'Usage limits' && usageDirty) || (tab === 'Network access' && networkDirty)) && <span className="app-management-dirty" aria-label="Unsaved changes" />}</button>)}
          </div>
        </div>
        <div hidden={appTab !== 'App access'}>
          <section className="panel cfg-panel">
            <h3 className="cfg-sec-h">App access policy</h3>
            <div className="cfg-field">
              <div className="cfg-field-label">
                <label htmlFor="app-access-mode">Access mode</label>
                <span className="cfg-field-help">Choose which apps devices are allowed to use. The Agent and essential system apps stay available.</span>
              </div>
              <div className="cfg-field-ctl">
                <select id="app-access-mode" className="sel" value={accessMode} disabled={readOnly}
                  onChange={(e) => {
                    const mode = e.target.value;
                    setDraft((current) => ({ ...current, appAllowlist: mode === 'ALLOWLIST', appBlocklist: mode === 'BLOCKLIST' }));
                  }}>
                  <option value="OFF">Unrestricted</option>
                  <option value="BLOCKLIST">Block selected apps</option>
                  <option value="ALLOWLIST">Allow only selected apps</option>
                </select>
              </div>
            </div>
            {accessMode === 'BLOCKLIST' && <p className="note">Only selected installed apps are hidden and suspended. Requires a Device Owner Agent with app.appBlocklist support.</p>}
            {accessMode === 'ALLOWLIST' && <p className="note">Apps assigned with the Install action and additional allowed apps can be used.</p>}
            {PRIMARY_FIELDS.filter((f) => (accessMode === 'ALLOWLIST' && f.key === 'appAllowlistPackages') || (accessMode === 'BLOCKLIST' && f.key === 'appBlocklistPackages')).map((f) => (
              <Field key={f.key} def={f} value={draft[f.key]} apps={apps} assigned={allowed} onLibraryAppAdded={onLibraryAppAdded} disabled={readOnly} onChange={(v) => set(f.key, v)} />
            ))}
          </section>
          <section className="panel cfg-panel">
            <div className="app-management-section-head">
              <div><h3 className="cfg-sec-h">Assigned apps <span className="muted">({allowed.length})</span></h3><p className="note">Install, hide icons or remove apps. Installation is independent of access mode. In allowlist mode, apps with Install are allowed.</p></div>
              {!readOnly && <button className="btn btn-sm" disabled={!appsReady} onClick={() => setPickerOpen(true)}>Add apps</button>}
            </div>
            {allowed.length === 0 && <div className="cfg-empty">No apps assigned.</div>}
            {allowed.map((a) => (
              <div className="cfg-app" key={a.id}>
                <span className="cfg-app-nm">{a.name ?? a.pkg ?? `#${a.id}`}</span>
                <span className="cfg-app-pkg mono">{a.pkg}</span>
                <select
                  className="sel"
                  value={a.action ?? 1}
                  disabled={readOnly}
                  onChange={(e) => setAppAction(a.id, Number(e.target.value))}
                >
                  <option value={1}>Install</option>
                  <option value={2}>Remove</option>
                  <option value={0}>Hide icon</option>
                </select>
                {!readOnly && (
                  <button className="btn btn-sm btn-ghost" onClick={() => removeApp(a.id)} aria-label="Remove app">✕</button>
                )}
              </div>
            ))}
          </section>
          <section className="panel cfg-panel">
            <h3 className="cfg-sec-h">Main app</h3>
            {PRIMARY_FIELDS.filter((f) => f.key === 'mainAppId').map((f) => (
              <Field key={f.key} def={f} value={draft[f.key]} apps={apps} assigned={allowed} onLibraryAppAdded={onLibraryAppAdded} disabled={readOnly} onChange={(v) => set(f.key, v)} />
            ))}
          </section>
        </div>
        {visitedTabs.has('Usage limits') && <div hidden={appTab !== 'Usage limits'}>
          <section className="panel cfg-panel">
            <h3 className="cfg-sec-h">App usage limits & schedules</h3>
            <p className="note">Daily quotas and allowed time windows are enforced locally, including while devices are offline. Save usage policies here separately from the configuration.</p>
            <AppUsagePolicyEditor configurationId={initial.id} apps={allowed} libraryApps={apps} readOnly={readOnly} onLibraryAppAdded={onLibraryAppAdded} onDirtyChange={setUsageDirty} />
          </section>
        </div>}
        {visitedTabs.has('Network access') && <div hidden={appTab !== 'Network access'}>
          <section className="panel cfg-panel">
            <h3 className="cfg-sec-h">Web filtering</h3>
            <p className="note">These settings are saved with the configuration.</p>
            {PRIMARY_FIELDS.filter((f) => WEB_FIELDS.has(f.key)).filter((f) => {
              if (f.key === 'webAccessDomains' || f.key === 'webAccessScope') return draft.webAccessMode !== 'OFF';
              if (f.key === 'webAccessPackages') return draft.webAccessMode !== 'OFF' && draft.webAccessScope === 'SELECTED';
              return true;
            }).map((f) => <Field key={f.key} def={f} value={draft[f.key]} apps={apps} assigned={allowed} onLibraryAppAdded={onLibraryAppAdded} disabled={readOnly} onChange={(v) => set(f.key, v)} />)}
          </section>
          <section className="panel cfg-panel">
            <NetworkPolicyEditor configurationId={initial.id} apps={apps} readOnly={readOnly} onLibraryAppAdded={onLibraryAppAdded} onDirtyChange={setNetworkDirty} />
          </section>
        </div>}
      </div>

      {activeSection === 'Legacy fields' && <><button className="cfg-adv-toggle" onClick={() => setAdvanced((v) => !v)}>
        {advanced ? '▾' : '▸'} Legacy Headwind fields ({LEGACY_FIELDS.length}) — not applied by the MDMesh agent
      </button>
      {advanced && (
        <p className="cfg-legacy-note">These fields are stored with the configuration but the MDMesh agent does not enforce them yet. They are kept for the built-in launcher and for future ports.</p>
      )}

      {advanced &&
        legacyByGroup.map(({ group, fields }) => (
          <section className="panel cfg-panel" key={group}>
            <div className="cfg-sec-h">{group}</div>
            {fields.map((f) => (
              <Field key={f.key} def={f} value={draft[f.key]} apps={apps} assigned={allowed} onLibraryAppAdded={onLibraryAppAdded} disabled={readOnly} onChange={(v) => set(f.key, v)} />
            ))}
          </section>
        ))}</>}
        </main>
      </div>

      {pickerOpen && (
        <AppPicker
          apps={apps}
          excludeIds={allowedIds}
          onAdd={addApps}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </>
  );
}

// ── Field control ──────────────────────────────────────────────────────────
function Field({
  def,
  value,
  apps,
  assigned,
  onLibraryAppAdded,
  disabled,
  onChange,
}: {
  def: FieldDef;
  value: unknown;
  apps: Application[];
  assigned: ConfigApp[];
  onLibraryAppAdded: (app: Application) => void;
  disabled?: boolean;
  onChange: (v: unknown) => void;
}) {
  return (
    <div className={`cfg-field${['appAllowlistPackages', 'appBlocklistPackages', 'webAccessPackages'].includes(def.key) ? ' cfg-package-field' : ''}`}>
      <div className="cfg-field-label">
        <label>{def.label}</label>
        {def.enforced ? <span className="chip chip-enforced" title="Applied on devices by the MDMesh agent">Enforced</span> : null}
        <span className="cfg-field-help">{def.help}</span>
      </div>
      <div className="cfg-field-ctl">
        <FieldControl def={def} value={value} apps={apps} assigned={assigned} onLibraryAppAdded={onLibraryAppAdded} disabled={disabled} onChange={onChange} />
      </div>
    </div>
  );
}

function FieldControl({ def, value, apps, assigned, onLibraryAppAdded, disabled, onChange }: { def: FieldDef; value: unknown; apps: Application[]; assigned: ConfigApp[]; onLibraryAppAdded: (app: Application) => void; disabled?: boolean; onChange: (v: unknown) => void }) {
  if (['webAccessPackages', 'appAllowlistPackages', 'appBlocklistPackages'].includes(def.key)) {
    return <WebFilterAppSelector apps={apps} onLibraryAppAdded={onLibraryAppAdded} value={value} disabled={disabled} onChange={onChange} title={def.key === 'appBlocklistPackages' ? 'Select apps to block' : def.key === 'appAllowlistPackages' ? 'Select additional allowed apps' : 'Select apps for web filter'} allowCustomPackage={def.key !== 'webAccessPackages'} />;
  }
  switch (def.type) {
    case 'switch':
      return (
        <input type="checkbox" className="dev-check" checked={value === true} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      );
    case 'tri':
      return (
        <span className="seg">
          {[
            { v: null, l: 'Auto' },
            { v: true, l: 'On' },
            { v: false, l: 'Off' },
          ].map((o) => (
            <button key={String(o.v)} className={value === o.v || (o.v === null && value == null) ? 'on' : ''} disabled={disabled} onClick={() => onChange(o.v)}>
              {o.l}
            </button>
          ))}
        </span>
      );
    case 'enum': {
      const numeric = typeof def.options?.[0]?.value === 'number';
      return (
        <select className="sel" value={value == null ? '' : String(value)} disabled={disabled} onChange={(e) => onChange(e.target.value === '' ? null : numeric ? Number(e.target.value) : e.target.value)}>
          <option value="">—</option>
          {def.options?.map((o) => (
            <option key={String(o.value)} value={String(o.value)}>{o.label}</option>
          ))}
        </select>
      );
    }
    case 'app': {
      // The stored value is an applicationVersions.id (see versionIdForApp).
      const options = apps
        .map((a) => ({ a, vid: versionIdForApp(a, assigned) }))
        .filter((o): o is { a: Application; vid: number } => o.vid != null);
      const known = value == null || options.some((o) => o.vid === value);
      return (
        <select className="sel" value={value == null ? '' : String(value)} disabled={disabled} onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}>
          <option value="">— none —</option>
          {!known && <option value={String(value)}>{appNameForVersionId(apps, value as number, assigned)} (version #{String(value)})</option>}
          {options.map(({ a, vid }) => (
            <option key={a.id} value={vid}>{a.name} ({a.pkg})</option>
          ))}
        </select>
      );
    }
    case 'int':
      return (
        <input className="input" type="number" min={def.min} max={def.max} value={value == null ? '' : String(value)} disabled={disabled} onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))} />
      );
    case 'textarea':
      return <textarea className="input" rows={2} value={value == null ? '' : String(value)} disabled={disabled} onChange={(e) => onChange(e.target.value)} />;
    case 'time':
      return <input className="input" type="time" value={value == null ? '' : String(value)} disabled={disabled} onChange={(e) => onChange(e.target.value || null)} />;
    case 'color':
      return <input type="color" value={value ? String(value) : '#ffffff'} disabled={disabled} onChange={(e) => onChange(e.target.value)} />;
    case 'password':
      return <input className="input" type="password" value={value == null ? '' : String(value)} disabled={disabled} onChange={(e) => onChange(e.target.value)} autoComplete="new-password" />;
    default:
      return <input className="input" type="text" value={value == null ? '' : String(value)} disabled={disabled} onChange={(e) => onChange(e.target.value)} />;
  }
}
