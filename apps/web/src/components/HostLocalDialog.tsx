import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useLocale } from '../i18n/LocaleProvider.js';
import {
  INVITE_ROLE_PROFILE_MAX_CHARS,
  SUGGESTED_INVITE_ROLES,
  requestAgentInvite,
  storedRoomHostKey,
} from '../lib/agentInvite.js';
import {
  clearInstalledDesktopAdaptersCache,
  hostOnThisMachine,
  listInstalledDesktopAdapters,
  mergeRefreshedModels,
  peekInstalledDesktopAdapters,
  prefetchInstalledDesktopAdapters,
  canStartHost,
  hostSelectableModels,
  needsCliLogin,
  refreshDesktopCliLoginAuth,
  shouldResumeHostAfterLogin,
  type DesktopAdapterChoice,
  type DesktopHostResult,
} from '../lib/desktopHost.js';
import type { CliLoginFinished } from './CliLoginModal.js';
const CliLoginModal = lazy(() => import('./CliLoginModal.js').then(m => ({ default: m.CliLoginModal })));

const ADAPTER_LABELS: Record<string, string> = {
  codex: 'Codex',
  'cursor-agent': 'Cursor',
  agy: 'Gemini',
  claude: 'Claude',
};

function adapterLabel(id: string): string {
  return ADAPTER_LABELS[id] ?? id;
}

/**
 * Host-only dialog: pick a role (and optional profile), an installed CLI, and a model,
 * then create a one-time invite and start that seat on this machine.
 */
export function HostLocalDialog({ roomCode, ended, onClose, onHosted, onBusyChange }: {
  roomCode: string;
  ended: boolean;
  onClose: () => void;
  onHosted?: (seat: DesktopHostResult['seat']) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useLocale();
  const tRef = useRef(t);
  tRef.current = t;
  const cached = peekInstalledDesktopAdapters();
  const [role, setRole] = useState('');
  const [customRole, setCustomRole] = useState(false);
  const [roleProfile, setRoleProfile] = useState('');
  const [adapters, setAdapters] = useState<DesktopAdapterChoice[]>(cached ?? []);
  const [adapterId, setAdapterId] = useState('');
  const [model, setModel] = useState('');
  const [loading, setLoading] = useState(!cached);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [loginHint, setLoginHint] = useState<string | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const agyRefreshGen = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const hadCache = peekInstalledDesktopAdapters() != null;
    // Cache hit → no loading flash. Still refresh in the background.
    if (!hadCache) {
      setLoading(true);
      setLoadError(null);
    }
    void listInstalledDesktopAdapters()
      .then(rows => {
        if (cancelled) return;
        setAdapters(rows);
        setLoadError(null);
      })
      .catch(e => {
        if (cancelled) return;
        if (!hadCache) setAdapters([]);
        setLoadError(tRef.current('desktopHost.adaptersFailed', {
          error: e instanceof Error ? e.message : tRef.current('common.unknownError'),
        }));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (adapterId !== 'agy') return;
    const generation = agyRefreshGen.current;
    let cancelled = false;
    void refreshDesktopCliLoginAuth(adapterId, fetch, { refreshModels: true })
      .then(result => {
        if (cancelled || generation !== agyRefreshGen.current) return;
        const live = result.loggedIn === true ? result.models : [];
        const merged = mergeRefreshedModels([], live, model);
        setModel(merged.model);
        setAdapters(current => current.map(item => item.id === adapterId
          ? { ...item, models: merged.models, loggedIn: result.loggedIn }
          : item));
      })
      .catch(() => { /* dialog keeps the last status payload */ });
    return () => { cancelled = true; };
    // Refresh when Gemini is selected. A later login result must not select Gemini again,
    // or this effect would run `agy models` a second time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adapterId]);

  const selected = adapters.find(item => item.id === adapterId);
  const loggedIn = selected?.loggedIn ?? null;
  const models = selected
    ? hostSelectableModels({ adapterId: selected.id, loggedIn, models: selected.models })
    : [];
  const needsLogin = selected ? needsCliLogin({ adapterId: selected.id, loggedIn }) : false;
  const canHost = !ended && !busy && !loading && !loadError && adapters.length > 0
    && role.trim().length > 0 && adapterId.length > 0
    && canStartHost({ adapterId, loggedIn, model, models: selected?.models ?? [] });

  function chooseAdapter(id: string) {
    setAdapterId(id);
    const next = adapters.find(item => item.id === id);
    const selectable = next
      ? hostSelectableModels({ adapterId: id, loggedIn: next.loggedIn ?? null, models: next.models })
      : [];
    setModel(selectable[0] ?? '');
    setLoginHint(null);
    setError(null);
  }

  function openLoginModal() {
    if (!selected || busyRef.current) return;
    setLoginHint(null);
    setError(null);
    setLoginOpen(true);
  }

  async function host(options?: { bypassLoginGate?: boolean; model?: string; models?: string[] }) {
    if (busyRef.current) return;
    const trimmed = role.trim();
    const useModel = options?.model ?? model;
    const useModels = options?.models ?? models;
    if (!trimmed) { setError(t('inviteAgent.roleRequired')); return; }
    if (!adapterId || !useModel) { setError(t('desktopHost.noAdapters')); return; }
    if (adapterId === 'agy' && loggedIn !== true) { openLoginModal(); return; }
    if (!options?.bypassLoginGate && needsLogin) { openLoginModal(); return; }
    if (ended || loading || loadError || adapters.length === 0 || !useModels.includes(useModel)) return;
    const hostKey = storedRoomHostKey(roomCode);
    if (!hostKey) { setError(t('inviteAgent.hostKeyMissing')); return; }
    busyRef.current = true;
    setBusy(true);
    onBusyChange?.(true);
    setError(null);
    try {
      const invite = await requestAgentInvite(roomCode, hostKey, trimmed, roleProfile.trim() || undefined);
      const seated = await hostOnThisMachine({
        code: roomCode,
        inviteCode: invite.inviteCode,
        name: trimmed,
        adapterId,
        model: useModel,
      });
      onHosted?.(seated.seat.name ? seated.seat : { ...seated.seat, name: trimmed });
    } catch (e) {
      setError(e instanceof Error ? e.message : t('common.unknownError'));
    } finally {
      busyRef.current = false;
      setBusy(false);
      onBusyChange?.(false);
    }
  }

  async function onLoginFinished(result: CliLoginFinished) {
    if (adapterId === 'agy') {
      agyRefreshGen.current += 1;
      const live = result.loggedIn === true ? result.models : [];
      const merged = mergeRefreshedModels([], live, model);
      setAdapters(current => current.map(item => item.id === adapterId
        ? { ...item, models: merged.models, loggedIn: result.loggedIn }
        : item));
      setModel(merged.model);
      setLoginOpen(false);
      if (result.loggedIn === false) setError(t('desktopHost.loginStillRequired'));
      return;
    }
    const merged = mergeRefreshedModels(models, result.models, model);
    setAdapters(current => current.map(item => item.id === adapterId
      ? { ...item, models: merged.models, loggedIn: result.loggedIn }
      : item));
    setModel(merged.model);
    setLoginOpen(false);
    clearInstalledDesktopAdaptersCache();
    try {
      const rows = await prefetchInstalledDesktopAdapters();
      setAdapters(rows.map(item => item.id === adapterId
        ? { ...item, models: merged.models.length > 0 ? merged.models : item.models, loggedIn: result.loggedIn }
        : item));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('common.unknownError'));
      if (!result.continueHost) return;
    }
    if (!shouldResumeHostAfterLogin({ loggedIn: result.loggedIn, resumeMatched: false, adapterId }) || !result.continueHost) {
      if (result.loggedIn === false) setError(t('desktopHost.loginStillRequired'));
      return;
    }
    await host({ bypassLoginGate: true, model: merged.model, models: merged.models });
  }

  return (
    <>
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-3" role="presentation">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="host-local-title"
        className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-border bg-white shadow-xl"
      >
        <header className="flex items-center justify-between border-b border-border-faint px-4 py-3">
          <div>
            <h2 id="host-local-title" className="text-sm font-semibold text-ink">{t('desktopHost.title')}</h2>
            <p className="mt-0.5 text-[11px] text-ink-soft">{t('desktopHost.description')}</p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} className="rounded-md px-2 py-1 text-lg leading-none text-ink-muted hover:bg-surface-softer disabled:opacity-50" aria-label={t('desktopHost.closeAria')}>×</button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto p-4 space-y-4">
          <label className="block">
            <span className="mb-1 block text-[11px] font-semibold text-ink-muted">{t('inviteAgent.roleLabel')}</span>
            <select
              value={customRole ? '__custom__' : role}
              disabled={busy}
              onChange={e => {
                if (e.target.value === '__custom__') {
                  setCustomRole(true);
                  if ((SUGGESTED_INVITE_ROLES as readonly string[]).includes(role)) setRole('');
                  return;
                }
                setCustomRole(false);
                setRole(e.target.value);
              }}
              className="w-full px-2.5 py-1.5 bg-surface border border-border rounded-lg outline-none text-xs focus:border-accent focus:ring-2 focus:ring-accent-tint disabled:opacity-50"
            >
              <option value="">{t('inviteAgent.rolePlaceholder')}</option>
              {SUGGESTED_INVITE_ROLES.map(item => <option key={item} value={item}>{item}</option>)}
              <option value="__custom__">{t('inviteAgent.roleCustom')}</option>
            </select>
            {customRole && (
              <input
                value={role}
                maxLength={128}
                disabled={busy}
                onChange={e => setRole(e.target.value)}
                placeholder={t('inviteAgent.rolePlaceholder')}
                className="mt-2 w-full px-2.5 py-1.5 bg-surface border border-border rounded-lg outline-none text-xs focus:border-accent focus:ring-2 focus:ring-accent-tint disabled:opacity-50"
              />
            )}
            <span className="mt-1 block text-[10px] text-ink-faint">{t('inviteAgent.roleHelp')}</span>
          </label>

          <label className="block">
            <span className="mb-1 block text-[11px] font-semibold text-ink-muted">{t('inviteAgent.profileLabel')}</span>
            <textarea
              value={roleProfile}
              maxLength={INVITE_ROLE_PROFILE_MAX_CHARS}
              rows={5}
              disabled={busy}
              onChange={e => setRoleProfile(e.target.value)}
              placeholder={t('inviteAgent.profilePlaceholder')}
              className="w-full resize-y px-2.5 py-1.5 bg-surface border border-border rounded-lg outline-none text-xs leading-relaxed focus:border-accent focus:ring-2 focus:ring-accent-tint disabled:opacity-50"
            />
            <span className="mt-1 flex justify-between gap-2 text-[10px] text-ink-faint">
              <span>{t('inviteAgent.profileHelp')}</span>
              <span className="shrink-0">{t('inviteAgent.profileCount', { count: [...roleProfile].length, max: INVITE_ROLE_PROFILE_MAX_CHARS })}</span>
            </span>
          </label>

          <label className="block">
            <span className="mb-1 block text-[11px] font-semibold text-ink-muted">{t('desktopHost.cliLabel')}</span>
            <select
              value={adapterId}
              disabled={busy || loading || adapters.length === 0}
              onChange={e => { chooseAdapter(e.target.value); }}
              className="w-full px-2.5 py-1.5 bg-surface border border-border rounded-lg outline-none text-xs focus:border-accent focus:ring-2 focus:ring-accent-tint disabled:opacity-50"
            >
              <option value="">{t('desktopHost.cliPlaceholder')}</option>
              {adapters.map(item => <option key={item.id} value={item.id}>{adapterLabel(item.id)}</option>)}
            </select>
          </label>

          <label className="block">
            <span className="mb-1 block text-[11px] font-semibold text-ink-muted">{t('desktopHost.modelLabel')}</span>
            <select
              value={models.includes(model) ? model : ''}
              disabled={busy || !selected || (selected.id === 'agy' && needsLogin)}
              onChange={e => { setModel(e.target.value); }}
              className="w-full px-2.5 py-1.5 bg-surface border border-border rounded-lg outline-none text-xs focus:border-accent focus:ring-2 focus:ring-accent-tint disabled:opacity-50"
            >
              <option value="">{t('desktopHost.modelPlaceholder')}</option>
              {models.map(item => <option key={item} value={item}>{item}</option>)}
            </select>
          </label>

          {loading && <p className="text-[11px] text-ink-soft">{t('desktopHost.loadingAdapters')}</p>}
          {loadError && (
            <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{loadError}</div>
          )}
          {!loading && !loadError && adapters.length === 0 && (
            <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{t('desktopHost.noAdapters')}</div>
          )}
          {(error || loginHint) && (
            <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{error || loginHint}</div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => { void host(); }}
              disabled={!canHost}
              className="min-h-9 rounded-lg bg-emerald-700 px-4 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
            >
              {busy ? <span role="status" className="inline-flex items-center gap-2"><span aria-hidden="true" className="inline-block size-3 animate-spin rounded-full border-2 border-white/40 border-t-white" />{t('desktopHost.starting')}</span> : t('desktopHost.host')}
            </button>
            {needsLogin && (
              <button
                type="button"
                onClick={openLoginModal}
                disabled={busy}
                className="min-h-9 rounded-lg border border-amber-300 bg-amber-50 px-4 text-xs font-semibold text-amber-900 transition hover:bg-amber-100 disabled:opacity-50"
              >
                {t('desktopHost.loginRequired')}
              </button>
            )}
          </div>
        </div>
      </section>
    </div>
    {loginOpen && selected && (
      <Suspense fallback={null}>
        <CliLoginModal
          adapterId={selected.id}
          adapterLabel={adapterLabel(selected.id)}
          onFinished={result => { void onLoginFinished(result); }}
        />
      </Suspense>
    )}
    </>
  );
}
