import { useEffect, useRef, useState } from 'react';

import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useLocale } from '../i18n/LocaleProvider.js';
import {
  agyLoginClosePlan,
  agyPollDelayAfterRun,
  agyPollTick,
  loginPollIntervalMs,
  refreshDesktopCliLoginAuth,
  shouldSettleLogin,
  startDesktopCliLogin,
  type DesktopCliLoginRefreshResult,
  type LoginSettleDecision,
  type LoginSettleReason,
} from '../lib/desktopHost.js';
import { desktopTerminalWsUrl, stopDesktopTerminal } from '../lib/desktopTerminal.js';
import { shouldDropPtyStdin } from './DesktopSeatTerminal.js';

export interface CliLoginFinished {
  loggedIn: boolean | null;
  models: string[];
  continueHost: boolean;
}

/**
 * Embedded terminal for CLI login.
 * agy runs `agy models` (2s timeout) and waits 1s after each attempt before the next.
 * That returns to the host dialog for a manual host. It does not start hosting.
 * Other CLIs may still settle from the poll, PTY exit, or close and resume hosting.
 */
export function CliLoginModal({
  adapterId,
  adapterLabel,
  onFinished,
}: {
  adapterId: string;
  adapterLabel: string;
  onFinished: (result: CliLoginFinished) => void;
}) {
  const { t } = useLocale();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const seatIdRef = useRef<string | null>(null);
  const finishedRef = useRef(false);
  const settlingRef = useRef(false);
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;
  const settleRef = useRef<(reason: LoginSettleReason) => void>(() => {});
  const tStable = useRef(t);
  tStable.current = t;
  const [seatId, setSeatId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const term = new Terminal({
      convertEol: true,
      cursorBlink: true,
      fontSize: 13,
      theme: { background: '#1e1e1e', foreground: '#d4d4d4' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    termRef.current = term;
    fitRef.current = fit;
    if (hostRef.current) {
      term.open(hostRef.current);
      try { fit.fit(); } catch { /* ignore */ }
    }
    const onResize = () => {
      try { fit.fit(); } catch { /* ignore */ }
      const ws = socketRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && term.cols && term.rows) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    };
    window.addEventListener('resize', onResize);

    void (async () => {
      try {
        const started = await startDesktopCliLogin(adapterId);
        if (cancelled) {
          await stopDesktopTerminal(started.seatId).catch(() => { /* ignore */ });
          return;
        }
        seatIdRef.current = started.seatId;
        setSeatId(started.seatId);
        setStarting(false);
        setStatus(adapterId === 'agy'
          ? tStable.current('desktopHost.loginModalHintAgy')
          : tStable.current('desktopHost.loginModalHint', { cli: adapterLabel }));
        const ws = new WebSocket(desktopTerminalWsUrl(started.seatId));
        socketRef.current = ws;
        ws.binaryType = 'arraybuffer';
        ws.onopen = () => {
          try { fit.fit(); } catch { /* ignore */ }
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
          }
        };
        ws.onmessage = event => {
          const data = typeof event.data === 'string'
            ? event.data
            : new TextDecoder().decode(event.data as ArrayBuffer);
          term.write(data);
        };
        ws.onclose = () => {
          if (cancelled || finishedRef.current) return;
          if (adapterId === 'agy') return;
          setStatus(tStable.current('desktopHost.loginModalWaiting'));
          void settle('pty-exit');
        };
        term.onData(data => {
          if (shouldDropPtyStdin(data)) return;
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'stdin', data }));
          }
        });
      } catch (e) {
        if (cancelled) return;
        setStarting(false);
        setError(e instanceof Error ? e.message : tStable.current('common.unknownError'));
      }
    })();

    let poll: number | undefined;
    let agyCadence: number | undefined;
    let agyInFlight = false;
    let agyClosed = false;
    let agyPollTask: Promise<void> | null = null;
    let agyLast: Pick<DesktopCliLoginRefreshResult, 'loggedIn' | 'models'> | null = null;

    function stopAgyCadence() {
      if (agyCadence !== undefined) {
        window.clearTimeout(agyCadence);
        agyCadence = undefined;
      }
    }

    function scheduleAgyAfter() {
      if (cancelled || agyClosed || finishedRef.current) return;
      const delay = agyPollDelayAfterRun();
      stopAgyCadence();
      agyCadence = window.setTimeout(() => {
        agyCadence = undefined;
        void runAgyPoll();
      }, delay);
    }

    async function finishLogin(decision: LoginSettleDecision, result: { loggedIn: boolean | null; models: string[] }) {
      if (cancelled || finishedRef.current || decision === 'ignore') {
        settlingRef.current = false;
        return;
      }
      finishedRef.current = true;
      window.clearInterval(poll);
      stopAgyCadence();
      if (decision === 'host') setStatus(tStable.current('desktopHost.loginModalSuccess'));
      else if (decision === 'ready') setStatus(tStable.current('desktopHost.loginModalSuccessAgy'));
      else if (decision === 'stay-logged-out') setStatus(tStable.current('desktopHost.loginStillRequired'));
      const id = seatIdRef.current;
      if (id) await stopDesktopTerminal(id).catch(() => { /* ignore */ });
      const models = adapterId === 'agy' && result.loggedIn === true ? result.models : (adapterId === 'agy' ? [] : result.models);
      onFinishedRef.current({
        loggedIn: result.loggedIn,
        models,
        continueHost: decision === 'host',
      });
    }

    async function runAgyPoll() {
      if (agyPollTick({ inFlight: agyInFlight, stopped: cancelled || agyClosed || finishedRef.current }) !== 'fetch') return;
      agyInFlight = true;
      const task = (async () => {
        try {
          const full = await refreshDesktopCliLoginAuth(adapterId, fetch, { refreshModels: true, loginPoll: true });
          agyLast = { loggedIn: full.loggedIn, models: full.models };
          if (cancelled || finishedRef.current) return;
          const decision = shouldSettleLogin({
            reason: 'poll',
            adapterId,
            loggedIn: full.loggedIn,
            alreadyFinished: false,
          });
          if (decision === 'ready') await finishLogin(decision, full);
        } catch {
          if (!agyLast) agyLast = { loggedIn: null, models: [] };
        } finally {
          agyInFlight = false;
        }
      })();
      agyPollTask = task;
      try {
        await task;
      } finally {
        if (agyPollTask === task) agyPollTask = null;
        if (!cancelled && !agyClosed && !finishedRef.current) scheduleAgyAfter();
      }
    }

    async function settle(reason: LoginSettleReason) {
      if (cancelled || finishedRef.current) return;
      if (adapterId === 'agy') {
        if (reason === 'poll') {
          await runAgyPoll();
          return;
        }
        if (reason === 'pty-exit') return;
        if (reason !== 'close') return;
        agyClosed = true;
        window.clearInterval(poll);
        stopAgyCadence();
        if (agyLoginClosePlan(agyInFlight) === 'wait-current' && agyPollTask) await agyPollTask;
        if (cancelled || finishedRef.current) return;
        const last = agyLast ?? { loggedIn: null, models: [] };
        const decision = shouldSettleLogin({
          reason: 'close',
          adapterId,
          loggedIn: last.loggedIn,
          alreadyFinished: false,
        });
        await finishLogin(decision, last);
        return;
      }
      if (reason === 'poll') {
        if (settlingRef.current) return;
        try {
          const peek = await refreshDesktopCliLoginAuth(adapterId);
          if (cancelled || finishedRef.current || settlingRef.current) return;
          if (shouldSettleLogin({ reason, adapterId, loggedIn: peek.loggedIn, alreadyFinished: false }) === 'ignore') return;
        } catch {
          return;
        }
      }
      if (cancelled || finishedRef.current || settlingRef.current) return;
      settlingRef.current = true;
      try {
        const full = await refreshDesktopCliLoginAuth(adapterId, fetch, { refreshModels: true });
        if (cancelled || finishedRef.current) return;
        const decision = shouldSettleLogin({ reason, adapterId, loggedIn: full.loggedIn, alreadyFinished: false });
        await finishLogin(decision, full);
      } catch (e) {
        settlingRef.current = false;
        if (!cancelled) setError(e instanceof Error ? e.message : tStable.current('common.unknownError'));
      }
    }

    settleRef.current = reason => { void settle(reason); };
    if (adapterId === 'agy') {
      void runAgyPoll();
    } else {
      poll = window.setInterval(() => {
        void settle('poll');
      }, loginPollIntervalMs(adapterId));
    }

    return () => {
      cancelled = true;
      agyClosed = true;
      window.clearInterval(poll);
      stopAgyCadence();
      window.removeEventListener('resize', onResize);
      const ws = socketRef.current;
      socketRef.current = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        try { ws.close(); } catch { /* ignore */ }
      }
      try { term.dispose(); } catch { /* ignore */ }
      termRef.current = null;
      fitRef.current = null;
      const id = seatIdRef.current;
      seatIdRef.current = null;
      if (id && !finishedRef.current) {
        void stopDesktopTerminal(id).catch(() => { /* ignore */ });
      }
    };
  }, [adapterId, adapterLabel]);

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/50 p-3" role="presentation">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="cli-login-title"
        className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-border bg-white shadow-2xl"
      >
        <header className="flex items-center justify-between border-b border-border-faint px-4 py-3">
          <div>
            <h2 id="cli-login-title" className="text-sm font-semibold text-ink">
              {t('desktopHost.loginModalTitle', { cli: adapterLabel })}
            </h2>
            <p className="mt-0.5 text-[11px] text-ink-soft">
              {status || t('desktopHost.loginModalStarting')}
              {seatId ? ` · ${seatId}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={() => { settleRef.current('close'); }}
            className="rounded-md px-2 py-1 text-lg leading-none text-ink-muted hover:bg-surface-softer"
            aria-label={t('desktopHost.loginModalCloseAria')}
          >
            ×
          </button>
        </header>
        <div className="min-h-0 flex-1 bg-[#1e1e1e] p-2">
          <div
            ref={hostRef}
            className="h-[min(52vh,420px)] w-full overflow-hidden rounded-md [&_.xterm]:h-full [&_.xterm]:w-full"
          />
        </div>
        {(starting || error) && (
          <div className="border-t border-border-faint px-4 py-2 text-xs">
            {starting && !error && <p className="text-ink-soft">{t('desktopHost.loginModalStarting')}</p>}
            {error && <p role="alert" className="text-rose-700">{error}</p>}
          </div>
        )}
        <footer className="flex justify-end gap-2 border-t border-border-faint px-4 py-3">
          <button
            type="button"
            onClick={() => { settleRef.current('close'); }}
            className="min-h-9 rounded-lg border border-border bg-white px-4 text-xs font-semibold text-ink transition hover:bg-surface-softer"
          >
            {t('desktopHost.loginModalCancel')}
          </button>
        </footer>
      </section>
    </div>
  );
}
