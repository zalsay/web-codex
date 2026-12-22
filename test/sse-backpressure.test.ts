import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { CodexBridge } from '../server/bridge.js';
import { SseOutbox } from '../server/sse-outbox.js';
import type { ConnectionStatus, ServerEvent, ThreadDetail } from '../shared/protocol.js';

const TOKEN = '0123456789abcdef0123456789abcdef';
const config = () => loadConfig({ TRANSPORT: 'local', CODEX_CWD: '/tmp', WEB_AUTH_TOKEN: TOKEN });

async function listen(app: ReturnType<typeof createApp>): Promise<string> {
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function login(base: string): Promise<string> {
  const response = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }),
  });
  assert.equal(response.status, 200);
  return response.headers.get('set-cookie')!.split(';', 1)[0]!;
}

async function openSse(base: string, cookie: string) {
  const response = await fetch(`${base}/api/events`, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  return response.body.getReader();
}

function deadline<T>(promise: Promise<T>, ms: number, description: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

async function readEvents(reader: ReadableStreamDefaultReader<Uint8Array>, expected: number, maxBytes = 5_000_000): Promise<ServerEvent[]> {
  const decoder = new TextDecoder();
  const events: ServerEvent[] = [];
  let buffer = '';
  while (events.length < expected) {
    const { done, value } = await deadline(reader.read(), 3000, 'SSE events');
    if (done) throw new Error(`SSE ended after ${events.length}/${expected} events`);
    buffer += decoder.decode(value, { stream: true });
    if (Buffer.byteLength(buffer) > maxBytes) throw new Error(`SSE test buffer exceeded ${maxBytes} bytes`);
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = frame.split('\n').find((line) => line.startsWith('data: '))?.slice(6);
      if (data) events.push(JSON.parse(data) as ServerEvent);
      if (events.length >= expected) return events;
      boundary = buffer.indexOf('\n\n');
    }
  }
  return events;
}

async function readThroughResync(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<ServerEvent[]> {
  const decoder = new TextDecoder();
  const events: ServerEvent[] = [];
  let buffer = '';
  for (;;) {
    const { done, value } = await deadline(reader.read(), 5000, 'resync control event');
    if (done) throw new Error('SSE closed before the resync control event arrived');
    buffer += decoder.decode(value, { stream: true });
    if (Buffer.byteLength(buffer) > 5_000_000) throw new Error('SSE test buffer exceeded 5 MB');
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = frame.split('\n').find((line) => line.startsWith('data: '))?.slice(6);
      if (data) {
        const event = JSON.parse(data) as ServerEvent;
        events.push(event);
        if (event.type === 'resync') return events;
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
}

function thread(id: string, text: string): ThreadDetail {
  return {
    id, title: id, preview: '', cwd: '/tmp', updatedAt: 1,
    messages: [{ id: `message-${id}`, role: 'assistant', text }],
    activeTurnId: null, approvals: [],
  };
}

async function startSse(app: ReturnType<typeof createApp>, t: TestContext) {
  const base = await listen(app);
  const cookie = await login(base);
  const reader = await openSse(base, cookie);
  const decoder = new TextDecoder();
  let raw = '';
  let finished = false;
  const pump = (async () => {
    while (!finished) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      if (Buffer.byteLength(raw) + Buffer.byteLength(chunk) > 500_000) {
        finished = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      raw += chunk;
    }
  })();
  t.after(async () => {
    finished = true;
    await reader.cancel().catch(() => undefined);
    await pump.catch(() => undefined);
  });
  return { raw: () => raw };
}

function frames(raw: string): ServerEvent[] {
  return raw.split('\n\n').flatMap((frame) => {
    const data = frame.split('\n').find((line) => line.startsWith('data: '))?.slice(6);
    if (!data) return [];
    try { return [JSON.parse(data) as ServerEvent]; } catch { return []; }
  });
}

test('real HTTP SSE does not broadcast the initial set of large thread snapshots', async (t) => {
  const bridge = new CodexBridge(config());
  const initial: ServerEvent[] = [
    { type: 'thread', threadId: 'first', thread: thread('first', 'a'.repeat(80_000)) },
    { type: 'thread', threadId: 'second', thread: thread('second', 'b'.repeat(80_000)) },
  ];
  let snapshotCalls = 0;
  bridge.snapshotEvents = () => { snapshotCalls += 1; return initial; };
  const app = createApp({ config: config(), bridge, heartbeatMs: 40 });
  t.after(() => app.close());
  const stream = await startSse(app, t);

  await new Promise((resolve) => setTimeout(resolve, 250));
  const events = frames(stream.raw());
  assert.deepEqual(events.map((event) => event.type), ['status']);
  assert.match(stream.raw(), /: heartbeat\n\n/, 'the stream remains active during the silent window');
  assert.equal(snapshotCalls, 0, 'the full history is retrieved on demand over authenticated APIs');
});

class FakeWritable {
  readonly writes: string[] = [];
  readonly ended: string[] = [];
  blockNext = false;

  write(frame: string): boolean {
    this.writes.push(frame);
    if (this.blockNext) { this.blockNext = false; return false; }
    return true;
  }

  end(frame?: string): void { if (frame) this.ended.push(frame); }
}

const status = (error?: string): ServerEvent => ({ type: 'status', status: {
  state: error ? 'error' : 'connected', connected: !error, transport: 'local', label: 'Codex', cwd: '/tmp', ...(error ? { error } : {}),
} satisfies ConnectionStatus });

function parseFrames(raw: string[]): ServerEvent[] {
  return raw.flatMap((frame) => {
    const data = frame.startsWith('data: ') ? frame.slice(6).trim() : undefined;
    return data ? [JSON.parse(data) as ServerEvent] : [];
  });
}

test('outbox treats write(false) as accepted, drains only remaining frames, and heartbeat never resnapshots', () => {
  const writable = new FakeWritable();
  writable.blockNext = true;
  const outbox = new SseOutbox(writable);
  outbox.push({ type: 'thread', threadId: 'first', thread: thread('first', 'a'.repeat(80_000)) });
  outbox.push({ type: 'thread', threadId: 'second', thread: thread('second', 'b'.repeat(80_000)) });
  const beforeHeartbeat = writable.writes.length;
  outbox.heartbeat();
  assert.equal(writable.writes.length, beforeHeartbeat, 'heartbeats are skipped while the socket is blocked');
  outbox.drain();
  assert.deepEqual(parseFrames(writable.writes).filter((event) => event.type === 'thread').map((event) => event.threadId), ['first', 'second']);
  assert.equal(writable.writes.length, 2);
});

test('drain can block repeatedly without duplicating accepted frames or reordering queued events', () => {
  const writable = new FakeWritable();
  writable.blockNext = true;
  const outbox = new SseOutbox(writable);
  outbox.push({ type: 'thread', threadId: 'first', thread: thread('first', 'accepted') });
  outbox.push({ type: 'thread', threadId: 'second', thread: thread('second', 'pending') });
  outbox.push({ type: 'error', message: 'first error' });

  writable.blockNext = true;
  outbox.drain();
  outbox.push({ type: 'thread', threadId: 'third', thread: thread('third', 'after second block') });
  outbox.drain();

  const events = parseFrames(writable.writes);
  assert.deepEqual(events.map((event) => event.type === 'thread' ? event.threadId : event.type === 'error' ? event.message : 'status'), [
    'first', 'second', 'first error', 'third',
  ]);
});

test('blocked outboxes latest-win thread/status state while preserving active state and FIFO errors', () => {
  const writable = new FakeWritable();
  writable.blockNext = true;
  const outbox = new SseOutbox(writable);
  outbox.push(status());
  const latest = thread('t', 'latest');
  latest.activeTurnId = 'turn-2';
  latest.approvals = [{ id: 'approval-2', threadId: 't', kind: 'command', title: 'Review', description: 'Inspect command' }];
  latest.queuedMessages = [{ id: 'queue-2', text: 'queued', mode: 'on-request', status: 'failed', error: 'delivery failed', retryable: true, createdAt: 2 }];
  outbox.push({ type: 'thread', threadId: 't', thread: thread('t', 'old') });
  outbox.push(status('new status error'));
  outbox.push({ type: 'error', message: 'first error' });
  outbox.push({ type: 'thread', threadId: 't', thread: latest });
  outbox.push(status());
  outbox.push({ type: 'error', message: 'second error' });
  outbox.drain();

  const events = parseFrames(writable.writes);
  const latestThread = events.find((event): event is Extract<ServerEvent, { type: 'thread' }> => event.type === 'thread' && event.threadId === 't');
  assert.equal(latestThread?.thread.messages[0]?.text, 'latest');
  assert.equal(latestThread?.thread.activeTurnId, 'turn-2');
  assert.equal(latestThread?.thread.approvals[0]?.id, 'approval-2');
  assert.equal(latestThread?.thread.queuedMessages?.[0]?.id, 'queue-2');
  assert.deepEqual(events.filter((event) => event.type === 'status').map((event) => event.status.state), ['connected', 'connected']);
  assert.deepEqual(events.filter((event) => event.type === 'error').map((event) => event.message), ['first error', 'second error']);
  assert.deepEqual(events.map((event) => event.type === 'thread' ? `thread:${event.threadId}` : event.type === 'status' ? `status:${event.status.state}` : event.type === 'thread-deleted' ? `thread-deleted:${event.threadId}` : event.type === 'error' ? `error:${event.message}` : 'resync'), [
    'status:connected', 'error:first error', 'thread:t', 'status:connected', 'error:second error',
  ]);
});

test('a blocked SSE deletion replaces an older queued thread snapshot', () => {
  const writable = new FakeWritable();
  writable.blockNext = true;
  const outbox = new SseOutbox(writable);
  outbox.push(status());
  outbox.push({ type: 'thread', threadId: 'deleted', thread: thread('deleted', 'stale snapshot') });
  outbox.push({ type: 'thread-deleted', threadId: 'deleted' });
  outbox.drain();
  assert.deepEqual(parseFrames(writable.writes).map(event => event.type), ['status', 'thread-deleted']);
});

test('outboxes isolate clients, retain bounded latest pending state, and fail only on oversized events', () => {
  const slow = new FakeWritable();
  slow.blockNext = true;
  const fast = new FakeWritable();
  const slowOutbox = new SseOutbox(slow);
  const fastOutbox = new SseOutbox(fast);
  const first = { type: 'thread', threadId: 't', thread: thread('t', 'one') } satisfies ServerEvent;
  slowOutbox.push(first);
  fastOutbox.push(first);
  slowOutbox.push({ type: 'thread', threadId: 't', thread: thread('t', 'two') });
  fastOutbox.push({ type: 'thread', threadId: 't', thread: thread('t', 'two') });
  assert.equal(parseFrames(fast.writes).filter((event) => event.type === 'thread').length, 2);
  assert.equal(parseFrames(slow.writes).filter((event) => event.type === 'thread').length, 1);
  slowOutbox.close();
  slowOutbox.drain();
  assert.equal(slow.writes.length, 1, 'closing releases queued frames without sending them');

  const overflow = new FakeWritable();
  overflow.blockNext = true;
  const overflowOutbox = new SseOutbox(overflow);
  overflowOutbox.push(first);
  for (let index = 0; index < 129; index += 1) {
    overflowOutbox.push({ type: 'thread', threadId: `t-${index}`, thread: thread(`t-${index}`, 'x') });
  }
  assert.equal(overflowOutbox.isClosed, false);
  assert.equal(overflowOutbox.pendingEventCount, 32);
  assert.equal(overflowOutbox.pendingFrameCount, 33);
  overflowOutbox.drain();
  const retained = parseFrames(overflow.writes);
  assert.equal(retained.at(-1)?.type, 'resync');
  assert.deepEqual(retained.filter((event): event is Extract<ServerEvent, { type: 'thread' }> => event.type === 'thread').slice(1).map((event) => event.threadId), Array.from({ length: 32 }, (_, index) => `t-${index + 97}`));
  const countControl = retained.at(-1);
  assert.equal(countControl?.type === 'resync' ? countControl.droppedEvents : undefined, 97);

  const byteOverflow = new FakeWritable();
  byteOverflow.blockNext = true;
  const byteOverflowOutbox = new SseOutbox(byteOverflow);
  byteOverflowOutbox.push(first);
  for (let index = 0; index < 4; index += 1) {
    byteOverflowOutbox.push({ type: 'thread', threadId: `large-${index}`, thread: thread(`large-${index}`, 'x'.repeat(1_100_000)) });
  }
  assert.equal(byteOverflowOutbox.isClosed, false);
  assert.ok(byteOverflowOutbox.pendingByteCount <= 4_000_000);
  byteOverflowOutbox.drain();
  const byteRetained = parseFrames(byteOverflow.writes);
  assert.equal(byteRetained.at(-1)?.type, 'resync');
  const byteControl = byteRetained.at(-1);
  assert.equal(byteControl?.type === 'resync' ? byteControl.droppedEvents : undefined, 1);

  const oversized = new FakeWritable();
  const oversizedOutbox = new SseOutbox(oversized);
  oversizedOutbox.push({ type: 'error', message: 'x'.repeat(2_000_001) });
  assert.equal(oversizedOutbox.isClosed, true);
  assert.match(oversized.ended.join(''), /安全上限/);
});

test('real HTTP slow and fast subscribers stay isolated while snapshots are on-demand', async (t) => {
  const bridge = new CodexBridge(config());
  const initial: ServerEvent[] = Array.from({ length: 40 }, (_, index) => {
    const id = `thread-${index}`;
    return { type: 'thread', threadId: id, thread: thread(id, 'x'.repeat(80_000)) };
  });
  let snapshotCalls = 0;
  bridge.snapshotEvents = () => { snapshotCalls += 1; return initial; };
  const app = createApp({ config: config(), bridge, heartbeatMs: 10_000 });
  t.after(() => app.close());
  const base = await listen(app);
  const cookie = await login(base);
  const slowReader = await openSse(base, cookie);
  const fastReader = await openSse(base, cookie);
  t.after(async () => {
    await slowReader.cancel().catch(() => undefined);
    await fastReader.cancel().catch(() => undefined);
  });

  const received = await readEvents(fastReader, 1);
  assert.deepEqual(received.map((event) => event.type), ['status']);
  assert.equal(snapshotCalls, 0, 'no subscriber serializes the full cached thread collection');
});

test('real HTTP slow consumer survives both 32-event and 4 MB limits with latest approval state and on-demand history', async (t) => {
  const bridge = new CodexBridge(config());
  const app = createApp({ config: config(), bridge, heartbeatMs: 10_000 });
  t.after(() => app.close());
  const base = await listen(app);
  const cookie = await login(base);
  assert.equal((await fetch(`${base}/api/threads`)).status, 401, 'history remains behind the session cookie');
  assert.equal((await fetch(`${base}/api/events`)).status, 401, 'the resync stream remains behind the session cookie');
  const reader = await openSse(base, cookie);
  t.after(() => reader.cancel().catch(() => undefined));

  for (let index = 0; index < 48; index += 1) {
    const current = thread(`live-${index}`, 'x'.repeat(130_000));
    if (index === 47) {
      current.activeTurnId = 'turn-47';
      current.approvals = [{ id: 'approval-47', threadId: current.id, kind: 'command', title: 'Review', description: 'Check pending action', command: 'printf safe' }];
      current.queuedMessages = [{ id: 'queue-47', text: 'kept queued', mode: 'on-request', status: 'failed', error: 'delivery uncertain', retryable: false, createdAt: 47 }];
      current.readOnly = true;
      current.error = 'fixture diagnostic';
    }
    bridge.emit('event', { type: 'thread', threadId: current.id, thread: current });
  }

  const events = await readThroughResync(reader);
  assert.ok(events.length <= 34, 'the HTTP stream includes the initial status, newest bounded snapshots, and one control event');
  assert.equal(events.at(-1)?.type, 'resync');
  const retained = events.filter((event): event is Extract<ServerEvent, { type: 'thread' }> => event.type === 'thread');
  assert.ok(retained.length <= 32);
  assert.ok(retained.some((event) => event.threadId === 'live-47'), 'the most recent thread snapshot is preserved');
  const latest = retained.find((event) => event.threadId === 'live-47');
  assert.equal(latest?.thread.activeTurnId, 'turn-47');
  assert.equal(latest?.thread.approvals[0]?.id, 'approval-47');
  assert.equal(latest?.thread.queuedMessages?.[0]?.id, 'queue-47');
  assert.equal(latest?.thread.readOnly, true);
  const control = events.at(-1);
  assert.ok(control?.type === 'resync' && (control.droppedEvents ?? 0) > 0, 'the client is explicitly told when older snapshots were dropped');
  bridge.emit('event', status());
  const afterResync = await readEvents(reader, 1);
  assert.equal(afterResync[0]?.type, 'status', 'the same authenticated HTTP stream remains live after a gap');
});

test('HTTP reconnect relies on history APIs, logout closes the stream, and expiry closes its stream', async (t) => {
  const bridge = new CodexBridge(config());
  const initial: ServerEvent[] = [{ type: 'thread', threadId: 'reconnect', thread: thread('reconnect', 'full snapshot') }];
  let snapshotCalls = 0;
  bridge.snapshotEvents = () => { snapshotCalls += 1; return initial; };
  const app = createApp({ config: config(), bridge, sessionTtlMs: 5000, heartbeatMs: 10_000 });
  t.after(() => app.close());
  const base = await listen(app);
  const cookie = await login(base);

  const firstReader = await openSse(base, cookie);
  assert.equal((await readEvents(firstReader, 1))[0]?.type, 'status');
  await firstReader.cancel();
  const reconnected = await openSse(base, cookie);
  const complete = await readEvents(reconnected, 1);
  assert.equal(complete[0]?.type, 'status');
  assert.equal(snapshotCalls, 0, 'reconnect does not build a full snapshot');
  t.after(() => reconnected.cancel().catch(() => undefined));

  const logout = await fetch(`${base}/api/logout`, { method: 'POST', headers: { cookie } });
  assert.equal(logout.status, 200);
  assert.equal((await deadline(reconnected.read(), 1500, 'logout stream closure')).done, true);

  const expiryBridge = new CodexBridge(config());
  expiryBridge.snapshotEvents = () => initial;
  const expiryApp = createApp({ config: config(), bridge: expiryBridge, sessionTtlMs: 500, heartbeatMs: 10_000 });
  t.after(() => expiryApp.close());
  const expiryBase = await listen(expiryApp);
  const expiryCookie = await login(expiryBase);
  const expiryReader = await openSse(expiryBase, expiryCookie);
  assert.equal((await readEvents(expiryReader, 1))[0]?.type, 'status');
  assert.equal((await deadline(expiryReader.read(), 2000, 'expiry stream closure')).done, true);
});
