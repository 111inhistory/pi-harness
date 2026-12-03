import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';

import { AsyncShellHost } from '../../src/async-shell/host.ts';
import {
  ShellJobLedger, recoverShellJobs, shellLedgerPath, type RecoveredShellJob,
} from '../../src/async-shell/recovery.ts';
import { taskDirectory } from '../../src/async-shell/task-path.ts';
import type { ShellResult } from '../../src/async-shell/protocol.ts';

const root = await mkdtemp(path.join(os.tmpdir(), 'pi-shell-recovery-'));
// The host binds its task root at construction; both sides must share it.
process.env.PI_ASYNC_SHELL_ROOT = root;
test.after(async () => { await rm(root, { recursive: true, force: true }); });
const directory = (id: string) => taskDirectory(id, root);

const result = (id: string, patch: Partial<ShellResult> = {}): ShellResult => ({
  id, status: 'completed', exitCode: 0, output: 'done\n', cursor: 5,
  window: { firstLine: 1, headLines: 1, headBytes: 5, tailFirstLine: 1, totalLines: 1 },
  logPath: path.join(directory(id), 'output.log'), truncated: false, ...patch,
});

/** Write the native evidence subset recovery reads. */
async function nativeTask(id: string, state: { status: string; finalizedAt: number | null }, closed = true): Promise<void> {
  await mkdir(directory(id), { recursive: true });
  await writeFile(path.join(directory(id), 'state.json'), JSON.stringify({
    id, status: state.status, exitCode: null, createdAt: 1, finalizedAt: state.finalizedAt,
  }));
  if (closed) await writeFile(path.join(directory(id), 'closed'), '');
}

const ids = (rows: readonly RecoveredShellJob[]) => rows.map(row => `${row.id}:${row.status}`).sort();

test('outstanding evidence survives a clean shutdown cancellation and is dropped once delivered', async () => {
  const ledger = new ShellJobLedger({ file: path.join(root, 'ledger-main.json') });
  const host = new AsyncShellHost({
    accepting: () => true,
    mainAddress: () => '/tmp/project/main.sock',
    deliver: async () => {},
    wake: () => {},
    cancel: async () => ({ status: 'cancelled', exitCode: null, truncated: false }),
    record: job => ledger.record(job),
    settle: job => ledger.settle(job),
  });
  const id = 'job_0000aa01';
  const frame = {
    kind: 'async-shell', agentId: 'main', token: host.environment('main').PI_ASYNC_SHELL_TOKEN,
    operation: 'register', id, directory: directory(id), pid: process.pid, pty: false,
  } as const;
  await host.receive('main', frame);
  assert.deepEqual(ledger.pending().map(job => job.id), [id], 'an admitted Job is durable evidence');

  // A shutdown cancellation never delivers a result to the Actor, so the
  // cancelled Job must stay visible for the next resume.
  await host.release('main');
  assert.deepEqual(ledger.pending().map(job => job.id), [id]);

  // The same Job reported by a later delivery is no longer pending evidence.
  const next = new ShellJobLedger({ file: path.join(root, 'ledger-delivered.json') });
  const delivered = new AsyncShellHost({
    accepting: () => true,
    mainAddress: () => '/tmp/project/main.sock',
    deliver: async () => {},
    wake: () => {},
    cancel: async () => ({ status: 'cancelled', exitCode: null, truncated: false }),
    record: job => next.record(job),
    settle: job => next.settle(job),
  });
  await delivered.receive('main', { ...frame, token: delivered.environment('main').PI_ASYNC_SHELL_TOKEN });
  await delivered.receive('main', {
    ...frame, token: delivered.environment('main').PI_ASYNC_SHELL_TOKEN,
    operation: 'complete', notify: true, result: result(id),
  });
  assert.deepEqual(next.pending(), []);
  await delivered.close();
});

test('a failed delivery keeps the evidence because the Actor never saw the result', async () => {
  const ledger = new ShellJobLedger({ file: path.join(root, 'ledger-failed-delivery.json') });
  const host = new AsyncShellHost({
    accepting: () => true,
    mainAddress: () => '/tmp/project/main.sock',
    deliver: async () => { throw new Error('endpoint closed'); },
    wake: () => {},
    cancel: async () => ({ status: 'cancelled', exitCode: null, truncated: false }),
    record: job => ledger.record(job),
    settle: job => ledger.settle(job),
  });
  const id = 'job_0000aa02';
  const deployment = { kind: 'async-shell', agentId: 'main', token: host.environment('main').PI_ASYNC_SHELL_TOKEN,
    operation: 'register', id, directory: directory(id), pid: process.pid, pty: false } as const;
  await host.receive('main', deployment);
  await assert.rejects(host.receive('main', { ...deployment, operation: 'complete', notify: true, result: result(id) }));
  assert.deepEqual(ledger.pending().map(job => job.id), [id]);
  await host.close();
});

test('a delivered internal error keeps its evidence because cleanup stayed unproven', async () => {
  const ledger = new ShellJobLedger({ file: path.join(root, 'ledger-internal.json') });
  const host = new AsyncShellHost({
    accepting: () => true,
    mainAddress: () => '/tmp/project/main.sock',
    deliver: async () => {},
    wake: () => {},
    cancel: async () => ({ status: 'cancelled', exitCode: null, truncated: false }),
    record: job => ledger.record(job),
    settle: job => ledger.settle(job),
  });
  const id = 'job_0000aa03';
  const registration = { kind: 'async-shell', agentId: 'main', token: host.environment('main').PI_ASYNC_SHELL_TOKEN,
    operation: 'register', id, directory: directory(id), pid: process.pid, pty: false } as const;
  await host.receive('main', registration);
  await host.receive('main', { ...registration, operation: 'complete', notify: true,
    result: result(id, { status: 'internal_error', exitCode: null, message: 'cleanup unknown' }) });
  assert.deepEqual(ledger.pending().map(job => job.id), [id]);
  await host.close();
});

test('resume evidence distinguishes clean cancellation, unwatched completion and unconfirmed stops', async () => {
  const ledger = new ShellJobLedger({ file: path.join(root, 'ledger-status.json') });
  for (const id of ['job_0000ab01', 'job_0000ab02', 'job_0000ab03', 'job_0000ab04', 'job_0000ab05', 'job_0000ab06', 'job_0000ab07']) {
    ledger.record({ id, agentId: 'main', startedAt: 1 });
  }
  await nativeTask('job_0000ab01', { status: 'cancelled', finalizedAt: 2 });
  await nativeTask('job_0000ab02', { status: 'completed', finalizedAt: 2 });
  await nativeTask('job_0000ab03', { status: 'running', finalizedAt: null }, false);
  await nativeTask('job_0000ab04', { status: 'internal_error', finalizedAt: 2 }, false);
  await nativeTask('job_0000ab05', { status: 'failed', finalizedAt: 2 }, false);
  // job_0000ab06 has no native directory at all.
  await nativeTask('job_0000ab07', { status: 'internal_error', finalizedAt: 2 });

  const resumed = await recoverShellJobs({ ledger, root });
  assert.deepEqual(ids(resumed), [
    'job_0000ab01:cancelled', 'job_0000ab02:completed', 'job_0000ab03:unconfirmed',
    'job_0000ab04:unconfirmed', 'job_0000ab05:unconfirmed', 'job_0000ab06:unconfirmed',
  ]);
  assert.equal(ledger.pending().some(job => job.id === 'job_0000ab07'), false,
    'later confirmed cleanup settles the original internal error');
});

test('one ledger reports only its own Actor and never consumes a sealed Job', async () => {
  const file = path.join(root, 'ledger-scope.json');
  const main = new ShellJobLedger({ file });
  main.record({ id: 'job_0000ac01', agentId: 'sub_1', startedAt: 1 });
  main.record({ id: 'job_0000ac02', agentId: 'main', startedAt: 1 });
  assert.deepEqual(main.pending().map(job => job.id), ['job_0000ac02']);
  // A child settlement cannot remove Main's evidence.
  main.settle({ id: 'job_0000ac02', agentId: 'sub_1' });
  assert.deepEqual(main.pending().map(job => job.id), ['job_0000ac02']);
  await nativeTask('job_0000ac02', { status: 'running', finalizedAt: null }, false);
  const other = new ShellJobLedger({ file: path.join(root, 'ledger-other.json') });
  assert.deepEqual(await recoverShellJobs({ ledger: other, root }), []);
});

test('only an acknowledged row leaves the ledger; content is bounded by unresolved launches', async () => {
  const ledger = new ShellJobLedger({ file: path.join(root, 'ledger-ack.json') });
  const recorded = ['job_0000ad01', 'job_0000ad02', 'job_0000ad03'];
  for (const id of recorded) ledger.record({ id, agentId: 'main', startedAt: 1 });
  assert.deepEqual(ledger.pending().map(job => job.id), recorded, 'no row is silently evicted');
  ledger.settle(recorded.map(id => ({ id, agentId: 'main' })));
  assert.deepEqual(ledger.pending(), []);
});

test('a corrupt or foreign ledger file contributes no evidence', async () => {
  const file = path.join(root, 'ledger-corrupt.json');
  await writeFile(file, '{not json');
  const ledger = new ShellJobLedger({ file });
  assert.deepEqual(await recoverShellJobs({ ledger, root }), []);
  const written = await readFile(file, 'utf8');
  assert.equal(written, '{not json', 'reading evidence never rewrites the ledger');
});

test('the ledger path is session scoped and safe as a filename', () => {
  const directory = path.join(root, 'agent');
  const first = shellLedgerPath(directory, 'session/a');
  const second = shellLedgerPath(directory, 'session/b');
  assert.notEqual(first, second);
  assert.equal(path.dirname(first), path.dirname(second));
  assert.match(path.basename(first), /^[0-9a-f]{32}\.json$/);
});
