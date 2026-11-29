import { spawnSync } from 'node:child_process';

export interface KillProcessTreeDeps {
  platform?: NodeJS.Platform;
  /** Windows: receives `taskkill` argv, including `/T /F`. */
  taskkill?: (args: readonly string[]) => void;
  /** POSIX: negative pid is the process group. Timeout uses SIGKILL. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

function defaultTaskkill(args: readonly string[]): void {
  spawnSync('taskkill', [...args], { windowsHide: true, stdio: 'ignore' });
}

/**
 * Stop a spawned CLI and every child. Windows matches daemon `stopProcessGroup`
 * (`taskkill /PID /T /F`). POSIX kills the detached process group with SIGKILL
 * so a child that ignores SIGTERM cannot leak.
 */
export function killProcessTree(pid: number, deps: KillProcessTreeDeps = {}): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') {
    const taskkill = deps.taskkill ?? defaultTaskkill;
    try { taskkill(['/PID', String(pid), '/T', '/F']); } catch { /* already exited */ }
    return;
  }
  const kill = deps.kill ?? ((target, signal) => { process.kill(target, signal); });
  try { kill(-pid, 'SIGKILL'); }
  catch { try { kill(pid, 'SIGKILL'); } catch { /* already exited */ } }
}
