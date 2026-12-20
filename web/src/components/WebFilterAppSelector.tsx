import { useMemo, useState } from 'react';
import type { Application } from '../api/applications';
import { AppPicker } from './AppPicker';

export function webFilterPackages(value: unknown): string[] {
  return [...new Set(String(value ?? '').split(/[,\s]+/).map((pkg) => pkg.trim()).filter(Boolean))];
}

/** Keep the server's package-ID format while selecting apps by name from the Library. */
export function WebFilterAppSelector({ apps, value, disabled, onChange, title = 'Select apps for web filter', allowCustomPackage = false, onLibraryAppAdded }: {
  apps: Application[];
  value: unknown;
  disabled?: boolean;
  title?: string;
  allowCustomPackage?: boolean;
  onLibraryAppAdded: (app: Application) => void;
  onChange: (value: string) => void;
}) {
  const [customPackage, setCustomPackage] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const selected = useMemo(() => webFilterPackages(value), [value]);
  const available = useMemo(() => {
    const seen = new Set<string>();
    return apps.filter((app) => {
      const pkg = app.pkg?.trim();
      if (!pkg || (app.type ?? 'app') === 'web' || seen.has(pkg)) return false;
      seen.add(pkg);
      return true;
    });
  }, [apps]);
  const byPackage = useMemo(() => new Map(available.map((app) => [app.pkg.trim(), app])), [available]);
  const excludedIds = useMemo(() => new Set(available.filter((app) => selected.includes(app.pkg.trim())).map((app) => app.id)), [available, selected]);

  const update = (packages: string[]) => onChange(packages.join('\n'));

  return (
    <div className="cfg-web-apps">
      {selected.length === 0 ? <div className="cfg-empty">No apps selected.</div> : selected.map((pkg) => {
        const app = byPackage.get(pkg);
        return (
          <div className="cfg-app" key={pkg}>
            <span className="cfg-app-nm">{app?.name || pkg}</span>
            <span className="cfg-app-pkg mono">{pkg}{!app ? ' · Not in Library' : ''}</span>
            {!disabled && <button type="button" className="btn btn-sm btn-ghost" onClick={() => update(selected.filter((item) => item !== pkg))} aria-label={`Remove ${app?.name || pkg}`}>✕</button>}
          </div>
        );
      })}
      {!disabled && <button type="button" className="btn btn-sm cfg-app-add" onClick={() => setPickerOpen(true)}>Select apps from Library or Play Store</button>}
      {allowCustomPackage && !disabled && <details className="app-management-custom-package">
        <summary>Add an unlisted system package</summary>
        <div>
          <input className="input" aria-label="Unlisted system package" placeholder="com.android.settings" value={customPackage} onChange={(e) => setCustomPackage(e.target.value)} />
          <button type="button" className="btn btn-sm" disabled={!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(customPackage.trim()) || selected.includes(customPackage.trim())} onClick={() => { update([...selected, customPackage.trim()]); setCustomPackage(''); }}>Add</button>
        </div>
      </details>}
      {pickerOpen && <AppPicker
        apps={available}
        excludeIds={excludedIds}
        title={title}
        enablePlaySearch
        onLibraryAppAdded={onLibraryAppAdded}
        onAdd={(chosen) => update([...selected, ...chosen.map((app) => app.pkg.trim())])}
        onClose={() => setPickerOpen(false)}
      />}
    </div>
  );
}
