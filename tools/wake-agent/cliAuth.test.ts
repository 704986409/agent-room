import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LauncherAdapter } from './src/adapter.js';
import {
  agyCliTextGrantsLogin,
  clearAuthCache,
  getCachedAuth,
  loginHintFor,
  probeCliAuth,
  resolveAgyLogin,
  setCachedAuth,
} from './src/cliAuth.js';
import { clearDetectCache } from './src/detectCache.js';
import {
  clearLiveModels,
  getLiveModels,
  parseAgyModels,
  refreshAdapterModels,
  setAgyModelsTimeoutForTests,
} from './src/modelsList.js';

const MODEL_TEXT = [
  'Fetching available models...',
  'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
  'gemini-3.1-pro-high\tGemini 3.1 Pro (High)',
].join('\n');

async function writeExecutable(path: string, body: string): Promise<void> {
  await writeFile(path, body);
  await chmod(path, 0o755);
}

async function spawnCount(home: string): Promise<number> {
  try {
    const raw = await readFile(join(home, 'agy-models-count'), 'utf8');
    return raw.split('\n').filter(line => line.length > 0).length;
  } catch {
    return 0;
  }
}

function countingModelsScript(): string {
  return [
    '#!/bin/sh',
    'dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    'printf \'x\\n\' >> "$dir/agy-models-count"',
    `printf '%s\\n' 'Fetching available models...' 'gemini-3.8-flash-high\tGemini 3.8 Flash (High)' 'gemini-3.1-pro-high\tGemini 3.1 Pro (High)'`,
    '',
  ].join('\n');
}

describe('cliAuth', () => {
  it('treats a parsed agy models list as logged in and reuses that cache', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-auth-models-'));
    const script = join(home, 'agy');
    await writeExecutable(script, countingModelsScript());
    clearAuthCache();
    clearLiveModels();
    clearDetectCache();
    const env = { HOME: home, USERPROFILE: home };
    try {
      const status = await probeCliAuth('agy', script, env);
      expect(status.loggedIn).toBe(true);
      expect(status.detail).toBe('agy models');
      expect(status.detail).not.toContain(home);
      expect(status.detail).not.toMatch(/access_token|refresh_token|antigravity-oauth-token/);
      expect(getLiveModels('agy')).toEqual(parseAgyModels(MODEL_TEXT));
      expect(await spawnCount(home)).toBe(1);

      await probeCliAuth('agy', script, env);
      expect(await spawnCount(home)).toBe(1);

      let runnerCalls = 0;
      let applied: readonly string[] = [];
      const adapter: LauncherAdapter = {
        id: 'agy',
        command: 'agy',
        models: ['gemini-3.8-flash-high'],
        setModels(next) { applied = next; },
        async detect() { return { installed: true, path: script }; },
        async launch() { throw new Error('no'); },
        async resume() { throw new Error('no'); },
        parseSessionId() { return undefined; },
        launchArgv() { return []; },
        resumeArgv() { return []; },
      };
      await refreshAdapterModels([adapter], async () => {
        runnerCalls += 1;
        return ['gemini-3.8-flash-high'];
      });
      expect(runnerCalls).toBe(0);
      expect(applied).toEqual(parseAgyModels(MODEL_TEXT));
      expect(getLiveModels('agy')).toEqual(parseAgyModels(MODEL_TEXT));
      expect(await spawnCount(home)).toBe(1);
    } finally {
      clearLiveModels();
      clearAuthCache();
      clearDetectCache();
    }
  });

  it('treats existing agy logout text as logged out and does not cache models', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-auth-logout-'));
    const script = join(home, 'agy');
    const tokenDir = join(home, '.gemini', 'antigravity-cli');
    await mkdir(tokenDir, { recursive: true });
    await writeFile(join(tokenDir, 'antigravity-oauth-token'), JSON.stringify({ access_token: 'fake' }));
    await writeExecutable(script, '#!/bin/sh\necho \'You are not logged into Antigravity.\' >&2\nexit 1\n');
    clearAuthCache();
    clearLiveModels();
    try {
      const status = await probeCliAuth('agy', script, { HOME: home, USERPROFILE: home });
      expect(status.loggedIn).toBe(false);
      expect(status.detail).toBe('agy cli reported logged out');
      expect(status.detail).not.toContain(home);
      expect(getLiveModels('agy')).toBeUndefined();
    } finally {
      clearLiveModels();
      clearAuthCache();
    }
  });

  it('keeps timeout, spawn failure, and unparsed output unknown', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-auth-unknown-'));
    const slow = join(home, 'slow-agy');
    const plain = join(home, 'plain-agy');
    const missing = join(home, 'missing-agy');
    const blocked = join(home, 'blocked-agy');
    await writeExecutable(slow, '#!/bin/sh\nsleep 3\n');
    await writeExecutable(plain, '#!/bin/sh\necho gemini-3.8-flash-high\nexit 1\n');
    await writeFile(blocked, 'not executable');
    const tokenDir = join(home, '.gemini', 'antigravity-cli');
    await mkdir(tokenDir, { recursive: true });
    await writeFile(join(tokenDir, 'antigravity-oauth-token'), '   \n');
    clearAuthCache();
    clearLiveModels();
    setAgyModelsTimeoutForTests(200);
    const env = { HOME: home, USERPROFILE: home };
    try {
      const timedOut = await probeCliAuth('agy', slow, env);
      expect(timedOut.loggedIn).toBeNull();
      expect(timedOut.detail).toBe('agy models timeout');
      expect(getLiveModels('agy')).toBeUndefined();

      clearLiveModels();
      setAgyModelsTimeoutForTests(12_000);
      const unparsed = await probeCliAuth('agy', plain, env);
      expect(unparsed.loggedIn).toBeNull();
      expect(unparsed.detail).toBe('agy models unavailable');
      expect(unparsed.detail).not.toMatch(/logged out|not logged/i);
      expect(getLiveModels('agy')).toBeUndefined();

      const absent = await probeCliAuth('agy', missing, env);
      expect(absent.loggedIn).toBeNull();
      expect(absent.detail).toBe('agy models spawn failed');
      expect(absent.detail).not.toContain(home);

      const spawned = await probeCliAuth('agy', blocked, env);
      expect(spawned.loggedIn).toBeNull();
      expect(spawned.detail).toBe('agy models spawn failed');
      expect(getLiveModels('agy')).toBeUndefined();
    } finally {
      clearLiveModels();
      clearAuthCache();
    }
  });

  it('does not treat the Antigravity banner or a resume miss as authentication', () => {
    const banner = [
      'Antigravity CLI',
      'Account: user@example.com',
      'Plan: Google AI Ultra',
      'Esc to dismiss',
    ].join('\n');
    expect(agyCliTextGrantsLogin(banner)).toBe(false);
    expect(agyCliTextGrantsLogin('You are logged in. Plan: Ultra')).toBe(false);
    const missing = resolveAgyLogin({
      credential: 'missing',
      cliText: banner,
      resumeMatched: false,
    });
    expect(missing.loggedIn).toBeNull();
    expect(missing.detail).not.toMatch(/logged out|not logged/i);
    const explicit = resolveAgyLogin({
      credential: 'token',
      cliText: 'You are not logged into Antigravity.',
      resumeMatched: false,
    });
    expect(explicit.loggedIn).toBe(false);
    expect(explicit.detail).toBe('agy cli reported logged out');
    expect(resolveAgyLogin({
      credential: 'token',
      cliText: '',
      resumeMatched: false,
    }).loggedIn).toBeNull();
    expect(resolveAgyLogin({
      credential: 'missing',
      models: parseAgyModels(MODEL_TEXT),
      resumeMatched: false,
    })).toMatchObject({ loggedIn: true, detail: 'agy models' });
    expect(resolveAgyLogin({
      credential: 'empty',
      cliText: 'temporary failure',
      resumeMatched: false,
    }).loggedIn).toBeNull();
  });

  it('caches auth results and returns login hints', () => {
    clearAuthCache();
    setCachedAuth('codex', { loggedIn: false, detail: 'no' });
    expect(getCachedAuth('codex')).toEqual({ loggedIn: false, detail: 'no' });
    expect(loginHintFor('codex')).toContain('codex login');
    expect(loginHintFor('cursor-agent')).toContain('agent login');
    expect(loginHintFor('agy')).toContain('agy');
  });
});
