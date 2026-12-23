import assert from 'node:assert/strict';
import test from 'node:test';
import { AsyncShellFrameError, validateAsyncShellFrame, type AsyncShellNotifyFrame } from '../../src/async-shell/protocol.ts';
import { ShellNotifications } from '../../src/async-shell/notifications.ts';

const frame = { kind: 'async-shell', agentId: 'main', token: 'fixture', operation: 'notify', id: 'job_12345678' } as const;
const header = 'Job job_12345678 notifications:\n\n';
const start = new Date(2025, 0, 1, 14, 0, 0).getTime();

test('notify validates the external frame before queuing, including UTF-8 bounds and option combinations', () => {
  const body = { message: '😀'.repeat(1024), key: 'é'.repeat(32) };
  assert.deepEqual(validateAsyncShellFrame({ ...frame, ...body }), { ...frame, ...body, ifIdle: false, time: false });
  assert.equal(validateAsyncShellFrame({ ...frame, ifIdle: true }).operation, 'notify');
  for (const invalid of [
    {}, { message: '' }, { message: 12 }, { message: null }, { message: '\ud800' }, { message: body.message + '\n' },
    { message: 'x', key: body.key + 'a' }, { message: 'x', ifIdle: 'yes' }, { message: 'x', time: null },
    { ifIdle: true, key: 'build', message: 'x' }, { ifIdle: true, message: '' },
    ...['', 12, '\udc00', 'a\nb', 'a\tb', 'a\x7fb', 'a\u2028b'].map(key => ({ message: 'x', key })),
  ]) assert.throws(() => validateAsyncShellFrame({ ...frame, ...invalid }), AsyncShellFrameError, JSON.stringify(invalid));
});

function batch() {
  const queue = new ShellNotifications();
  return {
    add: (options: Pick<AsyncShellNotifyFrame, 'key' | 'message' | 'time' | 'ifIdle'>, second = 0) =>
      queue.add({ ...frame, ...options }, start + second * 1000),
    text: () => queue.render(frame.id),
  };
}

test('only adjacent, identically timed unkeyed messages merge; keyed state moves to its latest position', () => {
  const { add, text } = batch();
  add({ message: 'old', key: 'build' });
  add({ message: 'same' });
  add({ message: 'other' });
  for (const time of [false, false, true, true]) add({ message: 'same', time });
  for (const second of [1, 2]) add({ message: 'same', key: 'build', time: true }, second);
  add({ message: 'Report\r\n\n  detail\n[warning] retained\n' });
  add({ message: 'next', key: 'k' });
  assert.equal(text(), header + 'same\nother\n[×2] same\n[14:00:00, 14:00:00] same\n[build; 14:00:02] same\n' +
    'Report\n  \n    detail\n  [warning] retained\n  \n[k] next');
});

test('timed repeats keep four timestamps at each end and the full count', () => {
  const { add, text } = batch();
  for (let i = 0; i < 8; i++) add({ message: 'ping', time: true }, i);
  assert.equal(text(), header + '[14:00:00, 14:00:01, 14:00:02, 14:00:03, 14:00:04, 14:00:05, 14:00:06, 14:00:07] ping');
  for (let i = 8; i < 96; i++) add({ message: 'ping', time: true }, i);
  assert.equal(text(), header + '[14:00:00, 14:00:01, 14:00:02, 14:00:03, …, 14:01:32, 14:01:33, 14:01:34, 14:01:35; ×96] ping');
});

test('at capacity only a new entry evicts the head; one merged group counts as one omission', () => {
  const { add, text } = batch();
  add({ message: 'same' });
  add({ message: 'same' });
  add({ key: 'build', message: 'old' });
  for (let i = 1; i <= 6; i++) add({ message: `m${i}` });
  add({ message: 'm6' });
  add({ key: 'build', message: 'new' });
  assert.equal(text(), header + '[×2] same\nm1\nm2\nm3\nm4\nm5\n[×2] m6\n[build] new');
  add({ message: 'last' });
  assert.equal(text(), header + '[1 earlier notifications omitted]\nm1\nm2\nm3\nm4\nm5\n[×2] m6\n[build] new\nlast');
});
