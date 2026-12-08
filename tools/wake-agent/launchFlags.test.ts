import { describe, expect, it } from 'vitest';
import { CodexCliAdapter, createAgyAdapter, createCursorAdapter, managedApprovalArgs, type ProcessSpawner, type SpawnedProcess } from './src/adapter.js';
import { assertNoForbiddenLaunchFlags, ForbiddenLaunchFlagError } from './src/launchFlags.js';

function fake(): ProcessSpawner & { calls: Array<{ args: string[] }> } {
  const calls: Array<{ args: string[] }> = [];
  return {
    calls,
    spawn(_command: string, args: readonly string[]): SpawnedProcess {
      calls.push({ args: [...args] });
      return {
        pid: 7,
        stdout: (async function* () { /* no session json */ })(),
        exited: new Promise(() => {}),
      };
    },
  };
}

const refused: Array<[string, string[], string]> = [
  ['codex', ['--force'], '--force'],
  ['cursor-agent', ['--force'], '--force'],
  ['agy', ['--force'], '--force'],
  ['claude', ['--yolo'], '--yolo'],
  ['codex', ['--dangerously-skip-permissions'], '--dangerously-skip-permissions'],
  ['agy', ['--dangerously-bypass-approvals-and-sandbox'], '--dangerously-bypass-approvals-and-sandbox'],
  ['cursor-agent', ['--full-auto'], '--full-auto'],
  ['cursor-agent', ['-f'], '-f'],
  ['cursor-agent', ['unrestricted'], 'unrestricted'],
  ['codex', ['--sandbox=unrestricted'], 'unrestricted'],
  ['codex', ['-s', 'danger-full-access'], '-s danger-full-access'],
  ['codex', ['--sandbox', 'danger-full-access'], '--sandbox danger-full-access'],
  ['codex', ['--sandbox=danger-full-access'], '--sandbox danger-full-access'],
  ['codex', ['-a', 'never'], '-a never'],
  ['codex', ['--ask-for-approval', 'never'], '--ask-for-approval never'],
  ['codex', ['--ask-for-approval=never'], '--ask-for-approval never'],
  ['codex', ['-c', 'approval_policy=never'], '-c approval_policy=never'],
  ['codex', ['-c', 'approval_policy="never"'], '-c approval_policy=never'],
  ['codex', ['-c', "approval_policy = 'never'"], '-c approval_policy=never'],
  ['codex', ['--config', 'sandbox_mode=danger-full-access'], '--config sandbox_mode=danger-full-access'],
  ['codex', ['--config', 'sandbox_mode = "danger-full-access"'], '--config sandbox_mode=danger-full-access'],
  ['codex', ['--config=approval_policy="never"'], '--config approval_policy=never'],
  ['codex', ['--config=sandbox_mode="danger-full-access"'], '--config sandbox_mode=danger-full-access'],
  ['agy', ['--mode', 'auto'], '--mode auto'],
  ['agy', ['--mode=auto'], '--mode auto'],
];

describe('assertNoForbiddenLaunchFlags', () => {
  it.each(refused)('%s refuses %j', (adapterId, argv, flag) => {
    expect(() => assertNoForbiddenLaunchFlags(adapterId, argv)).toThrow(ForbiddenLaunchFlagError);
    expect(() => assertNoForbiddenLaunchFlags(adapterId, argv)).toThrow(`forbidden_launch_flag: ${flag} (seat refuses auto-approve flags)`);
  });

  it('keeps managed codex -c overrides and refuses only auto-approve config', () => {
    const managed = managedApprovalArgs('codex', {
      AGENT_ROOM_SEAT_DIR: '/tmp/seat',
      AGENT_ROOM_ROOMS_DIR: '/tmp/rooms',
      AGENT_ROOM_MCP_SHIM_URL: 'http://127.0.0.1:9/mcp-shim',
    });
    expect(managed.some(arg => arg.includes('mcp_servers.') && arg.includes('default_tools_approval_mode="approve"'))).toBe(true);
    expect(managed.some(arg => arg.includes('trust_level="trusted"'))).toBe(true);
    expect(() => assertNoForbiddenLaunchFlags('codex', managed)).not.toThrow();
    expect(() => assertNoForbiddenLaunchFlags('codex', ['-c', 'projects."/tmp/seat".trust_level="trusted"'])).not.toThrow();
    expect(() => assertNoForbiddenLaunchFlags('cursor-agent', ['-c', 'approval_policy="never"'])).not.toThrow();
  });

  it('keeps cursor -f, agy accept-edits, and a normal model named auto', () => {
    expect(() => assertNoForbiddenLaunchFlags('codex', ['-f', 'file'])).not.toThrow();
    expect(() => assertNoForbiddenLaunchFlags('cursor-agent', ['--model', 'auto', '--trust', '--approve-mcps'])).not.toThrow();
    expect(() => assertNoForbiddenLaunchFlags('agy', ['-i', 'hello', '--model', 'gemini-3.8-flash-high', '--mode', 'accept-edits'])).not.toThrow();
    expect(() => assertNoForbiddenLaunchFlags('codex', ['-m', 'gpt-6-sol'], { extraArgs: ['--force'] })).toThrow('forbidden_launch_flag: --force');
  });

  it('refuses an unrestricted Cursor approvalMode and ignores it for other adapters', () => {
    expect(() => assertNoForbiddenLaunchFlags('cursor-agent', ['--trust'], { approvalMode: 'unrestricted' })).toThrow('forbidden_launch_flag: unrestricted');
    expect(() => assertNoForbiddenLaunchFlags('cursor-agent', ['--trust'], { approvalMode: 'allowlist' })).not.toThrow();
    expect(() => assertNoForbiddenLaunchFlags('codex', ['-m', 'gpt-6-sol'], { approvalMode: 'unrestricted' })).not.toThrow();
  });

  it('accepts the current default argv for codex, cursor-agent, and agy', async () => {
    const previous = process.env.AGENT_ROOM_AGY_MODE;
    delete process.env.AGENT_ROOM_AGY_MODE;
    const env = { AGENT_ROOM_MANAGED: '1', AGENT_ROOM_SEAT_DIR: '/tmp/seat' };
    try {
      const codexSpawn = fake();
      const codex = new CodexCliAdapter(codexSpawn, { directSpawn: true, waitCodexSession: async () => 'thr_9' });
      await codex.launch({ cwd: '/work', prompt: 'hello room', model: 'gpt-6-sol', env });
      expect(codexSpawn.calls).toHaveLength(1);
      expect(() => assertNoForbiddenLaunchFlags('codex', codexSpawn.calls[0]!.args)).not.toThrow();

      const cursorSpawn = fake();
      const cursor = createCursorAdapter(cursorSpawn, {
        directSpawn: true,
        createChat: async () => '22222222-2222-4222-8222-222222222222',
      });
      await cursor.launch({ cwd: '/work', prompt: 'hello room', model: 'grok-4.7-high', env });
      expect(cursorSpawn.calls).toHaveLength(1);
      expect(() => assertNoForbiddenLaunchFlags('cursor-agent', cursorSpawn.calls[0]!.args)).not.toThrow();

      const agySpawn = fake();
      const agy = createAgyAdapter(agySpawn, { directSpawn: true, waitAgyConversation: async () => 'agy-1' });
      await agy.launch({ cwd: '/work', prompt: 'hello room', model: 'gemini-3.8-flash-high', env });
      expect(agySpawn.calls).toHaveLength(1);
      expect(agySpawn.calls[0]!.args).not.toContain('--mode');
      expect(() => assertNoForbiddenLaunchFlags('agy', agySpawn.calls[0]!.args)).not.toThrow();

      process.env.AGENT_ROOM_AGY_MODE = 'accept-edits';
      const edits = fake();
      await createAgyAdapter(edits, { directSpawn: true, waitAgyConversation: async () => 'agy-2' })
        .launch({ cwd: '/work', prompt: 'hello room', model: 'gemini-3.8-flash-high', env });
      expect(edits.calls[0]!.args).toEqual(expect.arrayContaining(['--mode', 'accept-edits']));

      process.env.AGENT_ROOM_AGY_MODE = 'auto';
      const auto = fake();
      await expect(createAgyAdapter(auto, { directSpawn: true, waitAgyConversation: async () => 'agy-3' })
        .launch({ cwd: '/work', prompt: 'hello room', model: 'gemini-3.8-flash-high', env }))
        .rejects.toThrow('forbidden_launch_flag: --mode auto');
      expect(auto.calls).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.AGENT_ROOM_AGY_MODE;
      else process.env.AGENT_ROOM_AGY_MODE = previous;
    }
  });
});
