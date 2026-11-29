import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clearDetectCache } from './src/detectCache.js';
import {
  AGY_LOGIN_MODELS_TIMEOUT_MS,
  AGY_MODELS_TIMEOUT_MS,
  agyModelsTimeoutFor,
  captureAgyModels,
  clearLiveModels,
  getLiveModels,
  parseAgyModels,
  parseCodexDebugModels,
  parseCursorListModels,
  refreshAdapterModels,
  setAgyModelsTimeoutForTests,
  setAgyProcessTreeKillerForTests,
  setLiveModels,
} from './src/modelsList.js';
import type { LauncherAdapter } from './src/adapter.js';

describe('modelsList parsers', () => {
  it('parses cursor-agent --list-models lines', () => {
    const text = `Available models

auto - Auto (default)
grok-4.7-medium - Grok 4.7 Medium
grok-4.7-high - Grok 4.7 High
`;
    expect(parseCursorListModels(text)).toEqual(['auto', 'grok-4.7-medium', 'grok-4.7-high']);
  });

  it('parses agy models TSV', () => {
    const text = [
      'Fetching available models...',
      'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
      'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
      '',
    ].join('\n');
    expect(parseAgyModels(text)).toEqual([
      'gemini-3.8-flash-high',
      'gemini-3.8-flash-low',
    ]);
    expect(parseAgyModels('gemini-3.8-flash-high')).toEqual([]);
    expect(parseAgyModels('gemini-3.8-flash-high Gemini 3.8 Flash (High)')).toEqual([]);
  });

  it('parses codex debug models JSON and refreshes adapter allowlist', async () => {
    const json = JSON.stringify({
      models: [{ slug: 'gpt-6-sol' }, { slug: 'gpt-6-luna' }, { slug: 'default' }],
    });
    expect(parseCodexDebugModels(json)).toEqual(['gpt-6-sol', 'gpt-6-luna', 'default']);
    clearLiveModels();
    clearDetectCache();
    let models: readonly string[] = ['default', 'gpt-6-sol'];
    const adapter: LauncherAdapter = {
      id: 'codex',
      command: 'codex',
      get models() { return models; },
      setModels(next) { models = next; },
      async detect() { return { installed: true, path: '/bin/codex' }; },
      async launch() { throw new Error('no'); },
      async resume() { throw new Error('no'); },
      parseSessionId() { return undefined; },
      launchArgv() { return []; },
      resumeArgv() { return []; },
    };
    await refreshAdapterModels([adapter], async (id) => {
      expect(id).toBe('codex');
      return ['default', 'gpt-6-sol', 'gpt-6-luna'];
    });
    expect(getLiveModels('codex')).toEqual(['default', 'gpt-6-sol', 'gpt-6-luna']);
    expect(adapter.models).toEqual(['default', 'gpt-6-sol', 'gpt-6-luna']);
    clearLiveModels();
    clearDetectCache();
    expect(getLiveModels('codex')).toBeUndefined();
  });

  it('does not stack a second agy models run while one is in flight', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-models-once-'));
    const script = join(home, 'agy');
    await writeFile(script, [
      '#!/bin/sh',
      'dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
      'printf \'x\\n\' >> "$dir/count"',
      'sleep 0.3',
      'printf \'%s\\n\' \'gemini-3.1-pro-high\tGemini\'',
      '',
    ].join('\n'));
    await chmod(script, 0o755);
    clearLiveModels();
    const env = { HOME: home, USERPROFILE: home };
    try {
      const first = captureAgyModels(script, env);
      const second = captureAgyModels(script, env);
      const [left, right] = await Promise.all([first, second]);
      expect(left.models).toEqual(['gemini-3.1-pro-high']);
      expect(right.models).toEqual(['gemini-3.1-pro-high']);
      expect(getLiveModels('agy')).toEqual(['gemini-3.1-pro-high']);
      const raw = await readFile(join(home, 'count'), 'utf8');
      expect(raw.split('\n').filter(line => line.length > 0)).toHaveLength(1);
    } finally {
      clearLiveModels();
    }
  });

  it('keeps login at 2s and boot at 12s, and kills the tree on either timeout', async () => {
    expect(AGY_LOGIN_MODELS_TIMEOUT_MS).toBe(2_000);
    expect(AGY_MODELS_TIMEOUT_MS).toBe(12_000);
    expect(agyModelsTimeoutFor(true)).toBe(2_000);
    expect(agyModelsTimeoutFor(false)).toBe(12_000);

    const home = await mkdtemp(join(tmpdir(), 'agy-models-kill-'));
    const script = join(home, 'agy');
    await writeFile(script, [
      '#!/bin/sh',
      'dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
      'printf \'x\\n\' >> "$dir/count"',
      'sleep 0.25',
      'printf \'%s\\n\' \'gemini-3.1-pro-high\tGemini\'',
      '',
    ].join('\n'));
    await chmod(script, 0o755);
    const kills: number[] = [];
    clearLiveModels();
    // Non-login default is shortened only inside this test. Production boot stays at 12s.
    setAgyModelsTimeoutForTests(1_500);
    setAgyProcessTreeKillerForTests(pid => { kills.push(pid); });
    const env = { HOME: home, USERPROFILE: home };
    try {
      const boot = captureAgyModels(script, env);
      // Same execute path as the 2s login poll; shortened so the test does not wait 2s.
      const login = captureAgyModels(script, env, { timeoutMs: 80, fresh: true });
      const loginRun = await login;
      expect(loginRun.timedOut).toBe(true);
      expect(loginRun.models).toEqual([]);
      expect(kills.length).toBe(1);
      const bootRun = await boot;
      expect(bootRun.timedOut).toBe(false);
      expect(bootRun.models).toEqual(['gemini-3.1-pro-high']);
      expect(getLiveModels('agy')).toEqual(['gemini-3.1-pro-high']);
      const again = await captureAgyModels(script, env);
      expect(again.models).toEqual(['gemini-3.1-pro-high']);
      const raw = await readFile(join(home, 'count'), 'utf8');
      expect(raw.split('\n').filter(line => line.length > 0)).toHaveLength(2);
    } finally {
      setAgyProcessTreeKillerForTests(null);
      clearLiveModels();
    }
  });

  it('kills the tree when the non-login timeout fires', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-models-boot-kill-'));
    const script = join(home, 'agy');
    await writeFile(script, '#!/bin/sh\nsleep 1\nprintf \'%s\\n\' \'gemini-3.1-pro-high\tGemini\'\n');
    await chmod(script, 0o755);
    const kills: number[] = [];
    clearLiveModels();
    setAgyModelsTimeoutForTests(80);
    setAgyProcessTreeKillerForTests(pid => { kills.push(pid); });
    try {
      const run = await captureAgyModels(script, { HOME: home, USERPROFILE: home });
      expect(run.timedOut).toBe(true);
      expect(run.models).toEqual([]);
      expect(getLiveModels('agy')).toBeUndefined();
      expect(kills.length).toBe(1);
    } finally {
      setAgyProcessTreeKillerForTests(null);
      clearLiveModels();
    }
  });

  it('setLiveModels ignores empty', () => {
    clearLiveModels();
    clearDetectCache();
    setLiveModels('agy', []);
    expect(getLiveModels('agy')).toBeUndefined();
    setLiveModels('agy', ['gemini-3.8-flash-high']);
    expect(getLiveModels('agy')).toEqual(['gemini-3.8-flash-high']);
    clearLiveModels();
    clearDetectCache();
  });
});
