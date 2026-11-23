import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  agyCliTextGrantsLogin,
  clearAuthCache,
  getCachedAuth,
  loginHintFor,
  probeCliAuth,
  resolveAgyLogin,
  setCachedAuth,
} from './src/cliAuth.js';

describe('cliAuth', () => {
  it('detects agy login from the oauth token file', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-auth-'));
    const tokenDir = join(home, '.gemini', 'antigravity-cli');
    await mkdir(tokenDir, { recursive: true });
    await writeFile(join(tokenDir, 'antigravity-oauth-token'), JSON.stringify({ access_token: 'tok' }));
    const status = await probeCliAuth('agy', 'agy', { HOME: home });
    expect(status.loggedIn).toBe(true);
  });

  it('does not treat a missing agy credential file as logged out', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-auth-missing-'));
    const status = await probeCliAuth('agy', 'agy', { HOME: home, USERPROFILE: home });
    expect(status.loggedIn).toBeNull();
    expect(status.detail).toBe('agy credential file absent');
    expect(status.detail).not.toMatch(/access_token|refresh_token/);
  });

  it('finds an agy credential under USERPROFILE when HOME differs', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-auth-home-'));
    const profile = await mkdtemp(join(tmpdir(), 'agy-auth-profile-'));
    const tokenDir = join(profile, '.gemini', 'antigravity-cli');
    await mkdir(tokenDir, { recursive: true });
    await writeFile(join(tokenDir, 'antigravity-oauth-token'), JSON.stringify({ refresh_token: 'tok' }));
    const status = await probeCliAuth('agy', 'agy', { HOME: home, USERPROFILE: profile });
    expect(status.loggedIn).toBe(true);
    expect(status.detail).toBe('agy credential present');
  });

  it('does not treat an empty agy credential file as logged in or logged out', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-auth-empty-'));
    const tokenDir = join(home, '.gemini', 'antigravity-cli');
    await mkdir(tokenDir, { recursive: true });
    await writeFile(join(tokenDir, 'antigravity-oauth-token'), '   \n');
    const status = await probeCliAuth('agy', 'agy', { HOME: home, USERPROFILE: home });
    expect(status.loggedIn).toBeNull();
    expect(status.detail).toBe('agy credential file empty');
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
      credential: 'missing',
      cliText: 'You are not logged into Antigravity.',
      resumeMatched: false,
    });
    expect(explicit.loggedIn).toBe(false);
    expect(explicit.detail).toBe('agy cli reported logged out');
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
