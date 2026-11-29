import { describe, expect, it, vi } from 'vitest';
import { AGY_LOGIN_POLL_INTERVAL_MS, agyLoginClosePlan, agyPollDelayAfterRun, agyPollTick, canStartHost, clearInstalledDesktopAdaptersCache, closeManagedTerminal, DESKTOP_CONTROL_ORIGIN, hostOnThisMachine, hostSelectableModels, installedAdapterChoices, isDesktopShell, listInstalledDesktopAdapters, listenDesktopEvent, loginPollIntervalMs, mergeRefreshedModels, needsCliLogin, peekInstalledDesktopAdapters, prefetchInstalledDesktopAdapters, refreshDesktopCliLoginAuth, revealManagedTerminal, shouldResumeHostAfterLogin, shouldSettleLogin } from './desktopHost.js';

describe('isDesktopShell', () => {
  it('is false in a normal browser window', () => {
    expect(isDesktopShell({})).toBe(false);
    expect(isDesktopShell(undefined)).toBe(false);
  });

  it('is true when Tauri or the desktop flag is present', () => {
    expect(isDesktopShell({ __TAURI_INTERNALS__: {} })).toBe(true);
    expect(isDesktopShell({ __TAURI__: {} })).toBe(true);
    expect(isDesktopShell({ __AGENT_ROOM_DESKTOP__: true })).toBe(true);
  });
});

describe('hostOnThisMachine', () => {
  it('posts the room code and invite to the loopback daemon', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true, seat: { seatId: 'st_1', name: '开发工程师' } }), { status: 200 }));
    const result = await hostOnThisMachine(
      { code: 'ABC-DEF-GHJ', inviteCode: 'AI-ONE', name: '开发工程师' },
      fetchImpl as unknown as typeof fetch,
    );
    expect(result.seat.seatId).toBe('st_1');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${DESKTOP_CONTROL_ORIGIN}/api/desktop/host`);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['x-agent-room-desktop']).toBe('1');
    expect(JSON.parse(String(init.body))).toEqual({ code: 'ABC-DEF-GHJ', inviteCode: 'AI-ONE', name: '开发工程师' });
  });

  it('posts the chosen adapter and model', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true, seat: { name: '测试工程师' } }), { status: 200 }));
    await hostOnThisMachine(
      { code: 'ABC-DEF-GHJ', inviteCode: 'AI-ONE', name: '测试工程师', adapterId: 'cursor-agent', model: 'grok-4.7' },
      fetchImpl as unknown as typeof fetch,
    );
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      code: 'ABC-DEF-GHJ', inviteCode: 'AI-ONE', name: '测试工程师', adapterId: 'cursor-agent', model: 'grok-4.7',
    });
  });

  it('explains a missing daemon', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('Failed to fetch'); });
    await expect(hostOnThisMachine(
      { code: 'ABC', inviteCode: 'AI', name: '开发工程师' },
      fetchImpl as unknown as typeof fetch,
    )).rejects.toThrow('本机后台没有响应');
  });
});

describe('installed adapters', () => {
  it('keeps only installed adapters that list models', () => {
    expect(installedAdapterChoices({
      adapters: [
        { id: 'codex', installed: true, models: ['default', 'gpt-6-sol'] },
        { id: 'cursor-agent', installed: false, models: ['grok-4.7'] },
        { id: 'claude', installed: true, models: [] },
        { id: 'agy', installed: true, models: ['gemini-3.8-flash-high'] },
        { id: '', installed: true, models: ['x'] },
      ],
    })).toEqual([
      { id: 'codex', models: ['default', 'gpt-6-sol'], loggedIn: null },
      { id: 'agy', models: ['gemini-3.8-flash-high'], loggedIn: null },
    ]);
    expect(installedAdapterChoices({
      adapters: [
        { id: 'codex', installed: true, models: ['default'], loggedIn: false },
        { id: 'agy', installed: true, models: ['g'], loggedIn: true },
      ],
    })).toEqual([
      { id: 'codex', models: ['default'], loggedIn: false },
      { id: 'agy', models: ['g'], loggedIn: true },
    ]);
    expect(installedAdapterChoices({})).toEqual([]);
  });

  it('reads adapters from the loopback status endpoint', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      adapters: [{ id: 'codex', installed: true, models: ['default'] }],
    }), { status: 200 }));
    clearInstalledDesktopAdaptersCache();
    await expect(listInstalledDesktopAdapters(fetchImpl as unknown as typeof fetch)).resolves.toEqual([
      { id: 'codex', models: ['default'], loggedIn: null },
    ]);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${DESKTOP_CONTROL_ORIGIN}/api/status`);
    expect((init.headers as Record<string, string>)['x-agent-room-desktop']).toBe('1');
  });

  it('serves cached adapters without a second blocking status fetch', async () => {
    clearInstalledDesktopAdaptersCache();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      adapters: [{ id: 'agy', installed: true, models: ['gemini'], loggedIn: false }],
    }), { status: 200 }));
    await prefetchInstalledDesktopAdapters(fetchImpl as unknown as typeof fetch);
    expect(peekInstalledDesktopAdapters()).toEqual([
      { id: 'agy', models: ['gemini'], loggedIn: false },
    ]);
    fetchImpl.mockClear();
    await expect(listInstalledDesktopAdapters(fetchImpl as unknown as typeof fetch)).resolves.toEqual([
      { id: 'agy', models: ['gemini'], loggedIn: false },
    ]);
    // Background refresh may fire, but the cached return is immediate and same payload.
    expect(peekInstalledDesktopAdapters()?.[0]?.loggedIn).toBe(false);
  });
});

describe('agy login settle', () => {
  it('waits 1s after each agy attempt, does not stack, and does not auto-host', () => {
    expect(AGY_LOGIN_POLL_INTERVAL_MS).toBe(1_000);
    expect(loginPollIntervalMs('agy')).toBe(1_000);
    expect(agyPollDelayAfterRun()).toBe(AGY_LOGIN_POLL_INTERVAL_MS);
    expect(loginPollIntervalMs('codex')).toBe(2_500);
    expect(agyPollTick({ inFlight: false, stopped: false })).toBe('fetch');
    expect(agyPollTick({ inFlight: true, stopped: false })).toBe('wait');
    expect(agyPollTick({ inFlight: false, stopped: true })).toBe('wait');
    expect(agyLoginClosePlan(false)).toBe('use-last');
    expect(agyLoginClosePlan(true)).toBe('wait-current');
    expect(shouldSettleLogin({ reason: 'poll', adapterId: 'agy', loggedIn: null, alreadyFinished: false })).toBe('ignore');
    expect(shouldSettleLogin({ reason: 'poll', adapterId: 'agy', loggedIn: false, alreadyFinished: false })).toBe('ignore');
    expect(shouldSettleLogin({ reason: 'poll', adapterId: 'agy', loggedIn: true, alreadyFinished: false })).toBe('ready');
    expect(shouldSettleLogin({ reason: 'close', adapterId: 'agy', loggedIn: true, alreadyFinished: false })).toBe('ready');
    expect(shouldSettleLogin({ reason: 'pty-exit', adapterId: 'agy', loggedIn: true, alreadyFinished: false })).toBe('ignore');
    expect(shouldSettleLogin({ reason: 'close', adapterId: 'agy', loggedIn: false, alreadyFinished: false })).toBe('stay-logged-out');
    expect(shouldSettleLogin({ reason: 'close', adapterId: 'agy', loggedIn: null, alreadyFinished: false })).toBe('unknown');
    expect(shouldSettleLogin({ reason: 'pty-exit', adapterId: 'agy', loggedIn: null, alreadyFinished: false })).toBe('ignore');
    expect(shouldSettleLogin({ reason: 'close', adapterId: 'agy', loggedIn: true, alreadyFinished: true })).toBe('ignore');
    expect(shouldResumeHostAfterLogin({ adapterId: 'agy', loggedIn: true, resumeMatched: false })).toBe(false);
    expect(shouldResumeHostAfterLogin({ adapterId: 'agy', loggedIn: null, resumeMatched: false })).toBe(false);
    expect(shouldResumeHostAfterLogin({ adapterId: 'agy', loggedIn: false, resumeMatched: false })).toBe(false);
    const fallback = ['gemini-3.8-flash-high'];
    expect(hostSelectableModels({ adapterId: 'agy', loggedIn: null, models: fallback })).toEqual([]);
    expect(hostSelectableModels({ adapterId: 'agy', loggedIn: false, models: fallback })).toEqual([]);
    expect(hostSelectableModels({ adapterId: 'agy', loggedIn: true, models: ['gemini-3.1-pro-high'] })).toEqual(['gemini-3.1-pro-high']);
    expect(needsCliLogin({ adapterId: 'agy', loggedIn: null })).toBe(true);
    expect(needsCliLogin({ adapterId: 'agy', loggedIn: false })).toBe(true);
    expect(needsCliLogin({ adapterId: 'agy', loggedIn: true })).toBe(false);
    expect(canStartHost({ adapterId: 'agy', loggedIn: null, model: fallback[0]!, models: fallback })).toBe(false);
    expect(canStartHost({ adapterId: 'agy', loggedIn: false, model: fallback[0]!, models: fallback })).toBe(false);
    expect(canStartHost({ adapterId: 'agy', loggedIn: true, model: 'gemini-3.1-pro-high', models: ['gemini-3.1-pro-high'] })).toBe(true);
    expect(needsCliLogin({ adapterId: 'codex', loggedIn: null })).toBe(false);
    expect(canStartHost({ adapterId: 'codex', loggedIn: null, model: 'default', models: ['default'] })).toBe(true);
    expect(shouldSettleLogin({ reason: 'close', adapterId: 'codex', loggedIn: null, alreadyFinished: false })).toBe('host');
    expect(shouldSettleLogin({ reason: 'pty-exit', loggedIn: null, alreadyFinished: false })).toBe('host');
    expect(shouldResumeHostAfterLogin({ adapterId: 'codex', loggedIn: null, resumeMatched: false })).toBe(true);
    expect(shouldResumeHostAfterLogin({ loggedIn: false, resumeMatched: false })).toBe(false);
    expect(mergeRefreshedModels(
      ['gemini-3.8-flash-high'],
      ['gemini-3.8-flash-high', 'gemini-3.1-pro-high'],
      'gemini-3.8-flash-high',
    )).toEqual({
      models: ['gemini-3.8-flash-high', 'gemini-3.1-pro-high'],
      model: 'gemini-3.8-flash-high',
    });
  });

  it('asks the daemon to refresh models and does not treat a missing body as logged out', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      adapterId: 'agy',
      loggedIn: null,
      detail: 'agy credential file absent',
      models: ['gemini-3.8-flash-high', 'gemini-3.1-pro-high'],
    }), { status: 200 }));
    const result = await refreshDesktopCliLoginAuth('agy', fetchImpl as unknown as typeof fetch, { refreshModels: true });
    expect(result.loggedIn).toBeNull();
    expect(result.models).toEqual(['gemini-3.8-flash-high', 'gemini-3.1-pro-high']);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ adapterId: 'agy', refreshModels: true });
    expect(shouldResumeHostAfterLogin({ adapterId: 'agy', loggedIn: result.loggedIn, resumeMatched: false })).toBe(false);
    expect(shouldSettleLogin({
      reason: 'close',
      adapterId: 'agy',
      loggedIn: result.loggedIn,
      alreadyFinished: false,
    })).toBe('unknown');
    expect(canStartHost({
      adapterId: 'agy',
      loggedIn: result.loggedIn,
      model: result.models[0] ?? '',
      models: result.models,
    })).toBe(false);
  });
});

describe('listenDesktopEvent', () => {
  it('subscribes through the event plugin and unwraps the payload', async () => {
    const invoke = vi.fn(async () => undefined);
    const box: { current: ((response: unknown) => void) | null } = { current: null };
    const unregistered: number[] = [];
    const seen: unknown[] = [];
    const unlisten = await listenDesktopEvent('managed-terminal-docked', payload => { seen.push(payload); }, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback: (callback: (response: unknown) => void) => {
          box.current = callback;
          return 7;
        },
        unregisterCallback: (id: number) => { unregistered.push(id); },
      },
    });
    expect(invoke).toHaveBeenCalledWith('plugin:event|listen', {
      event: 'managed-terminal-docked',
      target: { kind: 'Any' },
      handler: 7,
    });
    box.current?.({ payload: 'st_1' });
    expect(seen).toEqual(['st_1']);
    unlisten?.();
    expect(unregistered).toEqual([7]);
  });

  it('returns null when the webview cannot listen', async () => {
    await expect(listenDesktopEvent('managed-terminal-docked', () => {}, {})).resolves.toBeNull();
  });
});

describe('revealManagedTerminal', () => {
  it('invokes open_managed_terminal once with the seat id', async () => {
    const invoke = vi.fn(async () => undefined);
    await expect(revealManagedTerminal('st_06eb2797', invoke)).resolves.toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('open_managed_terminal', { seatId: 'st_06eb2797' });
  });

  it('returns the invoke error and does not throw', async () => {
    const invoke = vi.fn(async () => { throw new Error('daemon not ready'); });
    await expect(revealManagedTerminal('st_1', invoke)).resolves.toBe('daemon not ready');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('closes the pop-out by seat id', async () => {
    const invoke = vi.fn(async () => undefined);
    await closeManagedTerminal('st_06eb2797', invoke);
    expect(invoke).toHaveBeenCalledWith('close_terminal_window', { seatId: 'st_06eb2797' });
    invoke.mockClear();
    await closeManagedTerminal('  ', invoke);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does not invoke when the host response has no seat id', async () => {
    const invoke = vi.fn(async () => undefined);
    await expect(revealManagedTerminal(undefined, invoke)).resolves.toBeNull();
    await expect(revealManagedTerminal('  ', invoke)).resolves.toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });
});
