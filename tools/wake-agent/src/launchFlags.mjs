/**
 * Refuse seat argv that auto-approves every tool call.
 * Default codex / cursor-agent / agy launches do not use these flags.
 * agy `--mode accept-edits` is kept; `--mode auto` approves every tool and is refused.
 */

const EXACT = new Set([
  '--force',
  '--yolo',
  '--dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--full-auto',
]);

export class ForbiddenLaunchFlagError extends Error {
  constructor(flag) {
    super(`forbidden_launch_flag: ${flag} (seat refuses auto-approve flags)`);
    this.name = 'ForbiddenLaunchFlagError';
    this.flag = flag;
  }
}

function forbid(flag) {
  throw new ForbiddenLaunchFlagError(flag);
}

/** Codex `-c` / `--config` value that turns approvals or the sandbox off. */
function codexAutoApproveConfig(value) {
  if (typeof value !== 'string' || value === '') return undefined;
  if (/approval_policy\s*=\s*(?:"never"|'never'|never)(?![A-Za-z0-9_])/.test(value)) {
    return 'approval_policy=never';
  }
  if (/sandbox_mode\s*=\s*(?:"danger-full-access"|'danger-full-access'|danger-full-access)(?![A-Za-z0-9_-])/.test(value)) {
    return 'sandbox_mode=danger-full-access';
  }
  return undefined;
}

/**
 * @param {string} adapterId
 * @param {readonly string[]} argv
 * @param {{ approvalMode?: string, extraArgs?: readonly string[] } | undefined} [extra]
 */
export function assertNoForbiddenLaunchFlags(adapterId, argv, extra) {
  const args = [...(argv ?? []), ...((extra && extra.extraArgs) || [])];
  const approval = extra && typeof extra.approvalMode === 'string'
    ? extra.approvalMode.trim().toLowerCase()
    : '';
  if (adapterId === 'cursor-agent' && approval === 'unrestricted') forbid('unrestricted');
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] ?? '');
    const lower = arg.toLowerCase();
    if (EXACT.has(arg)) forbid(arg);
    if (lower === 'unrestricted' || lower.endsWith('=unrestricted')) forbid('unrestricted');
    if (adapterId === 'cursor-agent' && arg === '-f') forbid('-f');
    if (adapterId === 'codex') {
      const next = args[i + 1];
      if ((arg === '-s' || arg === '--sandbox') && next === 'danger-full-access') {
        forbid(arg === '-s' ? '-s danger-full-access' : '--sandbox danger-full-access');
      }
      if (arg === '--sandbox=danger-full-access') forbid('--sandbox danger-full-access');
      if ((arg === '-a' || arg === '--ask-for-approval') && next === 'never') {
        forbid(arg === '-a' ? '-a never' : '--ask-for-approval never');
      }
      if (arg === '--ask-for-approval=never') forbid('--ask-for-approval never');
      if (arg === '-c' || arg === '--config') {
        const hit = codexAutoApproveConfig(next);
        if (hit) forbid(`${arg} ${hit}`);
      } else if (arg.startsWith('--config=')) {
        const hit = codexAutoApproveConfig(arg.slice('--config='.length));
        if (hit) forbid(`--config ${hit}`);
      }
    }
    if (adapterId === 'agy' && ((arg === '--mode' && args[i + 1] === 'auto') || arg === '--mode=auto')) {
      forbid('--mode auto');
    }
  }
}
