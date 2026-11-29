import { describe, expect, it } from 'vitest';
import { killProcessTree } from './src/processTree.js';

describe('killProcessTree', () => {
  it('uses taskkill /T /F on Windows', () => {
    const calls: string[][] = [];
    killProcessTree(42, {
      platform: 'win32',
      taskkill: args => { calls.push([...args]); },
      kill: () => { throw new Error('posix kill should not run'); },
    });
    expect(calls).toEqual([['/PID', '42', '/T', '/F']]);
  });

  it('SIGKILLs the process group on POSIX', () => {
    const calls: Array<[number, string]> = [];
    killProcessTree(42, {
      platform: 'linux',
      taskkill: () => { throw new Error('taskkill should not run'); },
      kill: (pid, signal) => { calls.push([pid, signal]); },
    });
    expect(calls).toEqual([[-42, 'SIGKILL']]);
  });

  it('falls back to the child pid when the group is already gone', () => {
    const calls: Array<[number, string]> = [];
    killProcessTree(7, {
      platform: 'linux',
      kill: (pid, signal) => {
        calls.push([pid, signal]);
        if (pid < 0) throw new Error('esrch');
      },
    });
    expect(calls).toEqual([[-7, 'SIGKILL'], [7, 'SIGKILL']]);
  });
});
