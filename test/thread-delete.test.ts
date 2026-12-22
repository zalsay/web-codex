import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { CodexBridge } from '../server/bridge.js';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import type { ChildLike } from '../server/rpc.js';
import type { ServerEvent } from '../shared/protocol.js';

const TOKEN = 'isolated-delete-test-token-not-real';
const config = () => loadConfig({ WEB_AUTH_TOKEN: TOKEN, TRANSPORT: 'local', CODEX_CWD: '/tmp' });
type Request = { id: number; method: string; params: Record<string, any> };
class FakeChild extends EventEmitter implements ChildLike {
  readonly shared = true;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  received: Request[] = [];
  statusType: string | undefined = 'idle';
  readTurns: unknown[] | undefined;
  deleteError: { code: number; message: string } | undefined;
  onRequest: ((request: Request) => boolean) | undefined;
  private buffer = '';
  constructor() {
    super();
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', (chunk: string) => {
      this.buffer += chunk;
      while (this.buffer.includes('\n')) {
        const index = this.buffer.indexOf('\n');
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Request;
        this.received.push(msg);
        if (msg.id === undefined || this.onRequest?.(msg)) continue;
        if (msg.method === 'thread/read' || msg.method === 'thread/resume') {
          this.reply(msg, { thread: { id: msg.params.threadId, cwd: '/tmp', ...(this.statusType ? { status: { type: this.statusType } } : {}), ...(this.readTurns ? { turns: this.readTurns } : {}) } });
        } else if (msg.method === 'thread/turns/list' || msg.method === 'thread/items/list') this.reply(msg, { data: [], nextCursor: null });
        else if (msg.method === 'thread/delete' && this.deleteError) this.stdout.write(`${JSON.stringify({ id: msg.id, error: this.deleteError })}\n`);
        else this.reply(msg, {});
      }
    });
  }
  reply(request: Request, result: unknown) { this.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`); }
  notify(method: string, params: unknown) { this.stdout.write(`${JSON.stringify({ method, params })}\n`); }
  kill() { this.emit('close', null, null); return true; }
}

function makeBridge() {
  const child = new FakeChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child, rpcTimeoutMs: 1000 });
  return { child, bridge };
}
const httpStatus = (code: number) => (error: unknown) => (error as { statusCode?: number }).statusCode === code;
async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail('Expected fake RPC did not arrive');
}

test('renaming updates the title through the native metadata method without resuming a conversation', async t => {
  const { bridge, child } = makeBridge();
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread('history');
  child.received = [];
  const events: ServerEvent[] = [];
  bridge.on('event', event => events.push(event));
  for (const invalid of [null, '  ', 'a\nb', '宽'.repeat(161)]) {
    await assert.rejects(bridge.renameThread('history', invalid), httpStatus(400));
  }
  assert.deepEqual(await bridge.renameThread('history', ' 新名称 '), { title: '新名称' });
  assert.deepEqual(child.received.map(({ method, params }) => ({ method, params })), [
    { method: 'thread/name/set', params: { threadId: 'history', name: '新名称' } },
  ]);
  assert.deepEqual(events, [{ type: 'thread-title', threadId: 'history', title: '新名称' }]);
});

test('deletion checks fresh metadata and sends the exact thread/delete RPC without resume or interrupt', async t => {
  const { bridge, child } = makeBridge();
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread('idle');
  child.received = [];
  const events: ServerEvent[] = [];
  bridge.on('event', event => events.push(event));
  assert.deepEqual(await bridge.deleteThread('idle'), { ok: true });
  assert.deepEqual(child.received.map(({ method, params }) => ({ method, params })), [
    { method: 'thread/read', params: { threadId: 'idle', includeTurns: false } },
    { method: 'thread/delete', params: { threadId: 'idle' } },
  ]);
  assert.deepEqual(events, [{ type: 'thread-deleted', threadId: 'idle' }]);
  assert.equal(bridge.getThreadWorkspace('idle'), undefined);
  assert.equal(bridge.snapshotEvents().some(event => event.type === 'thread' && event.threadId === 'idle'), false);
  await assert.rejects(bridge.getThread('idle'), httpStatus(404));
  await assert.rejects(bridge.sendMessage('idle', 'do not resurrect'), httpStatus(404));
  child.notify('thread/started', { thread: { id: 'idle', cwd: '/tmp' } });
  child.notify('turn/started', { threadId: 'idle', turn: { id: 'late-turn' } });
  assert.equal(bridge.snapshotEvents().some(event => event.type === 'thread' && event.threadId === 'idle'), false);
});

test('active, missing, errored runtime state and in-progress turns fail closed even with stale idle cache', async t => {
  for (const runtime of ['active', 'systemError', undefined]) {
    const { bridge, child } = makeBridge();
    await bridge.connect();
    await bridge.getThread('state-check');
    child.received = [];
    child.statusType = runtime;
    try {
      await assert.rejects(bridge.deleteThread('state-check'), httpStatus(409));
      assert.equal(child.received.some(message => message.method === 'thread/delete'), false);
      assert.equal(bridge.snapshotEvents().some(event => event.type === 'thread' && event.threadId === 'state-check'), true);
    } finally { await bridge.disconnect(); }
  }
  const { bridge, child } = makeBridge();
  t.after(() => bridge.disconnect());
  await bridge.connect();
  child.readTurns = [{ id: 'active-turn', status: 'inProgress' }];
  await assert.rejects(bridge.deleteThread('in-progress-history'), httpStatus(409));
  assert.equal(child.received.some(message => message.method === 'thread/delete'), false);
});

test('deleting a thread excludes duplicate deletes, reads and sends and notices new activity during preflight', async t => {
  const { bridge, child } = makeBridge();
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread('locked');
  let held: Request | undefined;
  child.onRequest = request => {
    if (request.method !== 'thread/read') return false;
    held = request;
    return true;
  };
  const deleting = bridge.deleteThread('locked');
  await until(() => Boolean(held));
  await assert.rejects(bridge.deleteThread('locked'), httpStatus(409));
  await assert.rejects(bridge.getThread('locked'), httpStatus(409));
  await assert.rejects(bridge.sendMessage('locked', 'blocked send'), httpStatus(409));
  assert.throws(() => bridge.enqueueMessage('locked', 'blocked queue', { owner: 'fixture', mode: 'full-access' }), httpStatus(409));
  child.notify('turn/started', { threadId: 'locked', turn: { id: 'now-running' } });
  await until(() => bridge.snapshotEvents().some(event => event.type === 'thread' && event.thread.activeTurnId === 'now-running'));
  child.reply(held!, { thread: { id: 'locked', status: { type: 'idle' } } });
  await assert.rejects(deleting, httpStatus(409));
  assert.equal(child.received.some(message => message.method === 'thread/delete'), false);
});

test('queued work prevents deletion and explicit RPC rejection preserves state without automatic retries or archive fallback', async t => {
  const { bridge, child } = makeBridge();
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread('with-queue');
  const queued = bridge.enqueueMessage('with-queue', 'keep my queue', { owner: 'fixture', mode: 'full-access' });
  await assert.rejects(bridge.deleteThread('with-queue'), httpStatus(409));
  assert.equal(child.received.some(message => message.method === 'thread/delete'), false);
  bridge.cancelQueuedMessage('with-queue', queued.id, 'fixture');
  // An enqueue can leave its asynchronous pump settling even after cancellation.
  // Use a separately idle connection to exercise the unsupported-method path.
  const unsupported = makeBridge();
  t.after(() => unsupported.bridge.disconnect());
  await unsupported.bridge.connect();
  await unsupported.bridge.getThread('unsupported');
  unsupported.child.received = [];
  unsupported.child.deleteError = { code: -32601, message: 'method not found' };
  await assert.rejects(unsupported.bridge.deleteThread('unsupported'), httpStatus(409));
  assert.equal(unsupported.child.received.filter(message => message.method === 'thread/delete').length, 1);
  assert.equal(unsupported.child.received.some(message => message.method === 'thread/archive'), false);
  assert.equal(unsupported.bridge.snapshotEvents().some(event => event.type === 'thread' && event.threadId === 'unsupported'), true);
});

test('actual deletion notifications clear descendants and prevent a late history hydration from resurrecting a thread', async t => {
  const { bridge, child } = makeBridge();
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread('child');
  let held: Request | undefined;
  child.onRequest = request => {
    if (request.method !== 'thread/turns/list' || request.params.threadId !== 'root') return false;
    held = request;
    return true;
  };
  const load = bridge.getThread('root');
  await until(() => Boolean(held));
  child.notify('thread/deleted', { threadId: 'root' });
  child.notify('thread/deleted', { threadId: 'child' });
  await until(() => bridge.snapshotEvents().filter(event => event.type === 'thread-deleted').length === 2);
  child.reply(held!, { data: [], nextCursor: null });
  await assert.rejects(load, httpStatus(404));
  assert.equal(bridge.snapshotEvents().some(event => event.type === 'thread' && ['root', 'child'].includes(event.threadId)), false);
  assert.equal(bridge.getThreadWorkspace('root'), undefined);
  assert.equal(bridge.getThreadWorkspace('child'), undefined);
});

test('an authoritative deletion notification wins an uncertain reply and emits removal only once', async t => {
  const { bridge, child } = makeBridge();
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread('confirmed-notification');
  const removed: ServerEvent[] = [];
  bridge.on('event', event => { if (event.type === 'thread-deleted') removed.push(event); });
  child.onRequest = request => {
    if (request.method !== 'thread/delete') return false;
    child.notify('thread/deleted', { threadId: request.params.threadId });
    child.stdout.write(`${JSON.stringify({ id: request.id, error: { code: -32000, message: 'reply lost after completion' } })}\n`);
    return true;
  };
  assert.deepEqual(await bridge.deleteThread('confirmed-notification'), { ok: true });
  child.notify('thread/deleted', { threadId: 'confirmed-notification' });
  assert.deepEqual(removed, [{ type: 'thread-deleted', threadId: 'confirmed-notification' }]);
});

test('notLoaded persisted threads can be deleted, ephemeral threads cannot, and stale preflights never send delete', async t => {
  const { bridge, child } = makeBridge();
  t.after(() => bridge.disconnect());
  await bridge.connect();
  child.statusType = 'notLoaded';
  assert.deepEqual(await bridge.deleteThread('not-loaded'), { ok: true });
  child.received = [];
  child.onRequest = request => {
    if (request.method !== 'thread/read') return false;
    child.reply(request, { thread: { id: request.params.threadId, status: { type: 'idle' }, ephemeral: true } });
    return true;
  };
  await assert.rejects(bridge.deleteThread('ephemeral'), httpStatus(409));
  assert.equal(child.received.some(request => request.method === 'thread/delete'), false);
  let held: Request | undefined;
  child.onRequest = request => {
    if (request.method !== 'thread/read') return false;
    held = request;
    return true;
  };
  const deletion = bridge.deleteThread('old-epoch');
  const rejected = assert.rejects(deletion);
  await until(() => Boolean(held));
  await bridge.disconnect();
  child.reply(held!, { thread: { id: 'old-epoch', status: { type: 'idle' } } });
  await rejected;
  assert.equal(child.received.some(request => request.method === 'thread/delete'), false);
});

test('deletion tombstones replay on reconnect snapshots, filter stale list replies and stay bounded', async t => {
  const { bridge, child } = makeBridge();
  t.after(() => bridge.disconnect());
  await bridge.connect();
  let heldList: Request | undefined;
  child.onRequest = request => {
    if (request.method !== 'thread/list') return false;
    heldList = request;
    return true;
  };
  const listing = bridge.listThreads();
  await until(() => Boolean(heldList));
  child.notify('thread/deleted', { threadId: 'stale-list' });
  await until(() => bridge.snapshotEvents().some(event => event.type === 'thread-deleted' && event.threadId === 'stale-list'));
  child.reply(heldList!, { data: [{ id: 'stale-list', cwd: '/tmp' }, { id: 'retained', cwd: '/tmp' }], nextCursor: 'cursor' });
  assert.deepEqual((await listing).threads.map(thread => thread.id), ['retained']);
  for (let index = 0; index < 80; index++) child.notify('thread/deleted', { threadId: `deleted-${index}` });
  await until(() => bridge.snapshotEvents().some(event => event.type === 'thread-deleted' && event.threadId === 'deleted-79'));
  assert.equal(bridge.snapshotEvents().filter(event => event.type === 'thread-deleted').length, 64);
});

test('DELETE thread API authenticates, validates origin and exact IDs, and fails safely while disconnected', async t => {
  const { bridge, child } = makeBridge();
  const app = createApp({ config: config(), bridge });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { app.server.closeAllConnections(); await app.close(); });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  assert.equal((await fetch(`${base}/api/threads/one`, { method: 'DELETE' })).status, 401);
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  assert.equal((await fetch(`${base}/api/threads/one`, { method: 'DELETE', headers: { cookie, origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(`${base}/api/threads/one`, { method: 'DELETE', headers: { cookie } })).status, 409);
  for (const id of ['bad%2Fpath', 'bad%00id', 'bad%5Cid', '%ZZ']) {
    assert.equal((await fetch(`${base}/api/threads/${id}`, { method: 'DELETE', headers: { cookie } })).status, 400);
  }
  await bridge.connect();
  child.received = [];
  const target = '对话-encoded-id';
  const deleted = await fetch(`${base}/api/threads/${encodeURIComponent(target)}`, { method: 'DELETE', headers: { cookie } });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { ok: true });
  assert.deepEqual(child.received.find(request => request.method === 'thread/delete')?.params, { threadId: target });
});
