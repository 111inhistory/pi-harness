/**
 * Managed Shell command transport.
 *
 * A Windows bash reads its command from `SHELL_COMMAND_ENV_VAR` instead of the
 * `-c` argv (Pi 1.8 `commandTransport: "env"`): the Cygwin runtime truncates or
 * splits long and multi-line command lines (#12340). The transport is resolved
 * from `process.platform`, so on POSIX the fixture emulates the Git Bash path
 * and flips the platform for one call; on Windows it uses the shell the SDK
 * resolves for real. Either way the captured launch is executed with a real
 * bash, so the assertion is the command's behavior, not a copy of the launch
 * code. Windows-specific backends stay with the native acceptance run.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  getShellConfig, SessionManager, SHELL_COMMAND_ENV_VAR,
  type ExtensionAPI, type ExtensionToolContext, type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { publishShellCheck, type ShellLaunchPlan } from '../../src/shell-approval/bridge.ts';
import { installAsyncShellSurface } from '../../src/async-shell/surface.ts';
import type { AsyncShellHost } from '../../src/async-shell/host.ts';
import type { ShellResult } from '../../src/async-shell/protocol.ts';

interface Launch {
  readonly pty: boolean;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly display: { readonly shell: string; readonly command: string } | undefined;
}

interface Fixture {
  readonly cwd: string;
  readonly agentDir: string;
  readonly launches: Launch[];
  readonly plans: (ShellLaunchPlan | undefined)[];
  /** The env-transport shell of this platform, or undefined when it has none. */
  envTransportShell(): Promise<string | undefined>;
  execute(command: string, input?: { pty?: boolean; flipPlatform?: boolean }): Promise<void>;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-shell-transport-'));
  const agentDir = path.join(cwd, 'agent');
  const piJob = path.join(cwd, process.platform === 'win32' ? 'pi-job.exe' : 'pi-job');
  await fs.mkdir(agentDir, { recursive: true });
  // Availability only: the launch is captured, never handed to the native CLI.
  await fs.writeFile(piJob, 'not the native CLI\n', { mode: 0o755 });

  const previous = {
    cli: process.env['PI_ASYNC_SHELL_CLI'],
    agentDir: process.env['PI_CODING_AGENT_DIR'],
    platform: Object.getOwnPropertyDescriptor(process, 'platform'),
  };
  process.env['PI_ASYNC_SHELL_CLI'] = piJob;
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  t.after(async () => {
    if (previous.cli === undefined) delete process.env['PI_ASYNC_SHELL_CLI'];
    else process.env['PI_ASYNC_SHELL_CLI'] = previous.cli;
    if (previous.agentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = previous.agentDir;
    if (previous.platform) Object.defineProperty(process, 'platform', previous.platform);
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });

  const result: ShellResult = {
    id: 'job_22222222', status: 'completed', exitCode: 0, output: 'done\n', cursor: 5,
    window: { firstLine: 1, headLines: 1, headBytes: 5, tailFirstLine: 1, totalLines: 1 },
    logPath: path.join(cwd, 'output.log'), truncated: false,
  };
  const launches: Launch[] = [];
  const plans: (ShellLaunchPlan | undefined)[] = [];
  const host = {
    environment: () => ({
      PI_AGENT_ID: 'Main', PI_AGENT_SOCKET: path.join(cwd, 'main.sock'),
      PI_ASYNC_SHELL_TOKEN: 'fixture-token', PI_ASYNC_SHELL_ROOT: path.join(cwd, 'root'),
    }),
    start: async (_actor: string, pty: boolean, args: readonly string[], jobCwd: string, env: NodeJS.ProcessEnv,
      _signal?: AbortSignal, _onRegister?: unknown, display?: Launch['display']) => {
      launches.push({ pty, args, cwd: jobCwd, env, display });
      return result;
    },
  } as unknown as AsyncShellHost;

  // The surface marks its schema, so the real bridge check runs and receives
  // the launch plan the approval policy would judge.
  const tools: ToolDefinition[] = [];
  const listeners = new Map<string, ((data: unknown) => void)[]>();
  const events = {
    on: (channel: string, handler: (data: unknown) => void) => {
      listeners.set(channel, [...listeners.get(channel) ?? [], handler]);
      return () => listeners.set(channel, (listeners.get(channel) ?? []).filter(item => item !== handler));
    },
    emit: (channel: string, data: unknown) => { for (const handler of listeners.get(channel) ?? []) handler(data); },
  };
  const api = {
    events, registerTool: (tool: ToolDefinition) => { tools.push(tool); }, on: () => {},
  } as unknown as ExtensionAPI;
  publishShellCheck(api, async (_tool, _command, _ctx, _source, _waiting, _signal, plan) => {
    plans.push(plan);
    return null;
  });
  installAsyncShellSurface(api, async () => host, 'Main');
  const context = {
    cwd, isProjectTrusted: () => true, sessionManager: SessionManager.inMemory(cwd),
  } as unknown as ExtensionToolContext;
  const bashTool = tools.find(tool => tool.name === 'bash');
  assert.ok(bashTool !== undefined);

  return {
    cwd, agentDir, launches, plans,
    async envTransportShell() {
      if (process.platform === 'win32') {
        const config = getShellConfig();
        return config.commandTransport === 'env' ? config.shell : undefined;
      }
      // Windows Git Bash resolution is unreachable from POSIX, so the shell is
      // a live bash behind the `bash.exe` name the SDK treats as Git Bash.
      const shell = path.join(cwd, 'Git', 'bin', 'bash.exe');
      await fs.mkdir(path.dirname(shell), { recursive: true });
      await fs.symlink('/bin/bash', shell);
      return shell;
    },
    async execute(command, input = {}) {
      const platform = previous.platform;
      assert.ok(platform !== undefined);
      const call = () => bashTool.execute('fixture-call', { command, ...(input.pty ? { pty: true } : {}) },
        new AbortController().signal, undefined, context);
      if (!input.flipPlatform) { await call(); return; }
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true });
      try { await call(); } finally { Object.defineProperty(process, 'platform', platform); }
    },
  };
}

/** Run the argv and environment the host was asked to start. */
function run(launch: Launch): { stdout: string; stderr: string; status: number | null } {
  const separator = launch.args.indexOf('--');
  assert.ok(separator >= 0, 'the Job argv names the executable after --');
  const [executable, ...args] = launch.args.slice(separator + 1);
  assert.equal(executable, launch.display?.shell, 'the Job starts the approved shell');
  const env = Object.fromEntries(Object.entries(launch.env).filter(([, value]) => value !== undefined)) as NodeJS.ProcessEnv;
  const child = spawnSync(executable!, args, { cwd: launch.cwd, env, encoding: 'utf8' });
  assert.equal(child.error, undefined);
  return { stdout: child.stdout, stderr: child.stderr, status: child.status };
}

test('a Windows bash launch carries the command in the environment and keeps argv short', async t => {
  const f = await fixture(t);
  const shell = await f.envTransportShell();
  if (shell === undefined) { t.skip('this platform resolves no env-transport bash'); return; }
  const flipPlatform = process.platform !== 'win32';
  await fs.writeFile(path.join(f.agentDir, 'settings.json'), JSON.stringify({ shellPath: shell }));

  const payload = 'a'.repeat(9000);
  const command = [
    `printf '%s\\n' '${payload}'`,
    'echo after-newline',
    'pi-transport-missing-command',
    `sh -c 'echo "LEAK=\${PI_BASH_COMMAND-unset}"'`,
  ].join('\n');
  await f.execute(command, { flipPlatform });

  assert.equal(f.launches.length, 1, 'the env transport still starts a managed Job');
  const [launch] = f.launches as [Launch];
  const argv = launch.args.slice(launch.args.indexOf('--') + 1);
  assert.ok(argv.join(' ').length < 1024, 'the command cannot be part of this argv');
  assert.equal(launch.env[SHELL_COMMAND_ENV_VAR], command);
  assert.equal(launch.env.PI_ASYNC_SHELL_TOKEN, 'fixture-token', 'the Job keeps its execution lease');
  assert.equal(launch.display?.command, command, 'the Job shows the user command');

  // Approval judges the text the user asked for, not the transport form.
  assert.equal(f.plans.length, 1);
  assert.equal(f.plans[0]?.command, command);
  assert.equal(f.plans[0]?.executable, shell);

  const ran = run(launch);
  assert.equal(ran.status, 0, ran.stderr);
  assert.ok(ran.stdout.startsWith(`${payload}\nafter-newline\n`), 'the whole multi-line command runs');
  // The native Windows Bash path keeps the `bash -c` line number. On the
  // POSIX fixture, the host Bash version is free to report the evaluated
  // command as line 2 instead, so only the native backend gets the exact
  // numbering assertion.
  if (process.platform === 'win32') assert.match(ran.stderr, /3: pi-transport-missing-command/);
  else assert.match(ran.stderr, /\d+: pi-transport-missing-command/);
  assert.match(ran.stdout, /LEAK=unset/, 'the command does not inherit the transport variable');
});

test('a PTY Job receives the same environment-carried command', async t => {
  const f = await fixture(t);
  const shell = await f.envTransportShell();
  if (shell === undefined) { t.skip('this platform resolves no env-transport bash'); return; }
  const flipPlatform = process.platform !== 'win32';
  await fs.writeFile(path.join(f.agentDir, 'settings.json'), JSON.stringify({ shellPath: shell }));

  const command = 'echo terminal-command';
  await f.execute(command, { flipPlatform, pty: true });

  assert.equal(f.launches.length, 1);
  const [launch] = f.launches as [Launch];
  assert.equal(launch.pty, true);
  assert.equal(launch.args.includes('--pipe'), false);
  assert.equal(launch.env[SHELL_COMMAND_ENV_VAR], command);
  assert.equal(launch.args.slice(launch.args.indexOf('--') + 1).includes(command), false,
    'the pane argv names only the shell');
  assert.equal(run(launch).stdout, 'terminal-command\n');
});

test('a POSIX bash keeps the command in argv and out of the environment', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const shell = await f.envTransportShell();
  if (shell === undefined) { t.skip('this platform resolves no POSIX bash'); return; }
  await fs.writeFile(path.join(f.agentDir, 'settings.json'), JSON.stringify({ shellPath: shell }));

  const command = 'echo argv-command';
  await f.execute(command);

  assert.equal(f.launches.length, 1);
  const [launch] = f.launches as [Launch];
  assert.equal(launch.args.slice(launch.args.indexOf('--') + 1).at(-1), command);
  assert.equal(launch.env[SHELL_COMMAND_ENV_VAR], undefined);
  assert.equal(run(launch).stdout, 'argv-command\n');
});
