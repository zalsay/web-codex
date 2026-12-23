import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { CodexBridge } from '../server/bridge.js';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { SharedCodexConnectionError, type ChildLike } from '../server/rpc.js';
import type { ServerEvent } from '../shared/protocol.js';

const TOKEN = '0123456789abcdef0123456789abcdef';
const config = () => loadConfig({ TRANSPORT: 'local', CODEX_CWD: '/tmp', WEB_AUTH_TOKEN: TOKEN });
const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeSharedChild extends EventEmitter implements ChildLike {
  readonly shared = true;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly received: Record<string, any>[] = [];
  private buffer = '';
  onRequest: (message: Record<string, any>) => void;

  constructor(onRequest?: (message: Record<string, any>) => void) {
    super();
    this.onRequest = onRequest ?? ((message) => this.defaultReply(message));
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (;;) {
        const newline = this.buffer.indexOf('\n');
        if (newline < 0) break;
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line) as Record<string, any>;
        this.received.push(message);
        this.onRequest(message);
      }
    });
  }

  kill(): boolean { this.emit('close', null, null); return true; }
  send(message: unknown): void { this.stdout.write(`${JSON.stringify(message)}\n`); }
  notify(method: string, params: unknown): void { this.send({ method, params }); }

  private defaultReply(message: Record<string, any>): void {
    if (message.id === undefined) return;
    if (message.method === 'initialize') this.send({ id: message.id, result: { platformFamily: 'unix' } });
    else if (message.method === 'account/read') this.send({ id: message.id, result: { account: null } });
    else if (message.method === 'thread/resume') this.send({ id: message.id, result: { thread: { id: message.params.threadId, cwd: '/tmp', status: { type: 'idle' } } } });
    else if (message.method === 'thread/read') this.send({ id: message.id, result: { thread: { id: message.params.threadId, cwd: '/tmp', status: { type: 'idle' } } } });
    else if (message.method === 'thread/turns/list') this.send({ id: message.id, result: { data: [], nextCursor: null } });
    else if (message.method === 'thread/items/list') this.send({ id: message.id, result: { data: [], nextCursor: null } });
    else if (message.method === 'turn/start') this.send({ id: message.id, result: { turn: { id: 'web-turn', status: 'inProgress' } } });
    else this.send({ id: message.id, result: {} });
  }
}

function createBridge(children: FakeSharedChild[]) {
  const bridge = new CodexBridge(config(), { childFactory: () => {
    const child = children.shift();
    assert.ok(child, 'unexpected connection attempt');
    return child;
  }, rpcTimeoutMs: 1000 });
  return bridge;
}

async function until(assertion: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (assertion()) return;
    await delay(2);
  }
  assert.fail(message);
}

const missingRollout = (threadId: string) => ({ error: { code: -32000, message: `no rollout found for thread id ${threadId}` } });

test('a burst of deltas publishes one current snapshot and completion cancels pending output', async (t) => {
  const child = new FakeSharedChild();
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const threadId = 'stream-burst';
  const turnId = 'burst-turn';
  const itemId = 'burst-reply';
  await bridge.getThread(threadId);
  child.notify('turn/started', { threadId, turn: { id: turnId } });
  const events: Extract<ServerEvent, { type: 'thread' }>[] = [];
  bridge.on('event', (event: ServerEvent) => {
    if (event.type === 'thread') events.push(event);
  });

  const piece = 'x'.repeat(1024);
  for (let index = 0; index < 64; index++) {
    child.notify('item/agentMessage/delta', { threadId, turnId, itemId, delta: piece });
  }
  assert.equal(events.length, 0, 'deltas do not emit full snapshots immediately');
  const httpSnapshot = await bridge.getThread(threadId);
  assert.equal(httpSnapshot.messages.at(-1)?.text, piece.repeat(64));
  await delay(350);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.thread.messages.at(-1)?.text, piece.repeat(64));
  assert.deepEqual(events[0]?.thread.revision, httpSnapshot.revision);

  child.notify('item/agentMessage/delta', { threadId, turnId, itemId, delta: 'pending' });
  child.notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: itemId, text: '最终回复' } });
  assert.equal(events.at(-1)?.thread.messages.at(-1)?.text, '最终回复');
  assert.ok(events.at(-1)!.thread.revision!.sequence > httpSnapshot.revision!.sequence);
  await delay(350);
  assert.equal(events.length, 2, 'the completion replaces the pending progress frame');
});

test('saved turns expose one activity count without command output or file changes', async (t) => {
  const rawThread = { id: 'saved-activity', cwd: '/tmp', status: { type: 'idle' } };
  const child = new FakeSharedChild(({ method, id, params }) => {
    if (id === undefined) return;
    let result: unknown = {};
    if (method === 'thread/resume' || method === 'thread/read') result = { thread: rawThread };
    if (method === 'thread/turns/list') result = { data: [{ id: 'saved-turn', status: 'completed' }] };
    if (method === 'thread/items/list') {
      result = params.cursor ? { data: [
        { item: { id: 'command-1', type: 'commandExecution', command: 'private command', aggregatedOutput: 'private output' } },
        { item: { id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: 'saved question' }] } },
      ] } : { nextCursor: 'prior-items', data: [
        { item: { id: 'reply', type: 'agentMessage', text: 'saved answer' } },
        { item: { id: 'file-1', type: 'fileChange', changes: [{ path: 'private-filename', diff: 'private diff' }] } },
      ] };
    }
    child.send({ id, result });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const preview = await bridge.getThreadPreview(rawThread.id);
  const history = await bridge.getThread(rawThread.id);
  const event = bridge.snapshotEvents().find((item) => item.type === 'thread');
  assert.equal(event?.type, 'thread');
  for (const snapshot of [preview, history, event.thread]) {
    assert.deepEqual(snapshot.messages.map((item) => [item.role, item.text, item.activityCount]), [
      ['user', 'saved question', undefined], ['tool', '', 2], ['assistant', 'saved answer', undefined],
    ]);
    assert.doesNotMatch(JSON.stringify(snapshot.messages), /private|command-1|file-1/);
  }
});

test('side fork keeps completed context and excludes the running and interrupted source tail', async (t) => {
  const child = new FakeSharedChild(({ method, id, params }) => {
    if (id === undefined) return;
    const thread = { id: 'branch', cwd: '/tmp', forkedFromId: 'source', status: { type: 'idle' } };
    if (method === 'thread/fork' || method === 'thread/resume') child.send({ id, result: { thread } });
    else if (method === 'thread/turns/list') {
      const completed = { id: 'last-completed', status: 'completed' };
      const result = params.threadId === 'source' && !params.cursor
        ? { data: [{ id: 'shared-id', status: 'inProgress' }, { id: 'interrupted-turn', status: 'interrupted' }], nextCursor: 'older' }
        : { data: [completed] };
      child.send({ id, result });
    }
    else if (method === 'thread/items/list') child.send({ id, result: { data: [{ item: { id: 'context', type: 'agentMessage', text: 'parent context' } }] } });
    else if (method === 'turn/start') child.send({ id, result: { turn: { id: 'branch-turn' } } });
    else child.send({ id, result: {} });
  });
  const bridge = createBridge([child]);
  const app = createApp({ config: config(), bridge });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const login = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }),
  });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  await bridge.connect();
  child.notify('thread/started', { thread: { id: 'source', cwd: '/tmp' } });
  child.notify('turn/started', { threadId: 'source', turn: { id: 'shared-id' } });
  const response = await fetch(base + '/api/threads/source/fork', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'full-access' }),
  });
  assert.equal(response.status, 201);
  const fork = await response.json() as import('../shared/protocol.js').ThreadDetail;
  assert.equal(fork.id, 'branch');
  assert.equal(fork.sideChat, true);
  assert.equal(child.received.find((m) => m.method === 'thread/fork')?.params.threadSource, 'mac_chat_side');
  assert.equal(fork.messages[0]?.text, 'parent context');
  assert.equal(fork.activeTurnId, null);
  assert.equal(fork.permissionMode, 'full-access');
  assert.equal(child.received.find((m) => m.method === 'thread/fork')?.params.sandbox, 'danger-full-access');
  assert.equal(child.received.find((m) => m.method === 'thread/fork')?.params.threadId, 'source');
  assert.equal(child.received.find((m) => m.method === 'thread/fork')?.params.lastTurnId, 'last-completed');
  const boundary = child.received.find((m) => m.method === 'thread/inject_items');
  assert.equal(boundary?.params.threadId, 'branch');
  assert.equal(boundary?.params.items[0]?.role, 'developer');
  assert.match(boundary?.params.items[0]?.content[0]?.text || '', /historical reference/);
  assert.equal(child.received.some((m) => m.method === 'thread/start' || m.method === 'thread/resume'), false);
  await bridge.sendMessage(fork.id, 'follow up', 'on-request');
  assert.equal(child.received.find((m) => m.method === 'turn/start')?.params.approvalPolicy, 'on-request');
  assert.equal(child.received.find((m) => m.method === 'turn/start')?.params.threadId, 'branch');
  assert.deepEqual(child.received.find((m) => m.method === 'turn/start')?.params.input, [
    { type: 'text', text: 'follow up', text_elements: [] },
  ]);
  child.notify('item/agentMessage/delta', { threadId: 'source', turnId: 'shared-id', itemId: 'continued', delta: 'still running' });
  const source = bridge.snapshotEvents().find((e) => e.type === 'thread' && e.threadId === 'source');
  assert.ok(source?.type === 'thread');
  assert.equal(source.thread.messages.at(-1)?.text, 'still running');
  assert.equal(source.thread.activeTurnId, 'shared-id');
});

test('a source without completed turns creates a clean side chat in the same workspace', async (t) => {
  const child = new FakeSharedChild(({ method, id }) => {
    if (id === undefined) return;
    let result: unknown = {};
    if (method === 'thread/turns/list') result = { data: [{ id: 'first-turn', status: 'inProgress' }] };
    if (method === 'thread/read') result = { thread: { id: 'source', cwd: '/project' } };
    if (method === 'thread/start') result = { thread: { id: 'branch', cwd: '/project' } };
    child.send({ id, result });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const side = await bridge.forkThread('source', 'full-access');
  assert.equal(side.id, 'branch');
  assert.equal(side.sideChat, true);
  assert.equal(side.cwd, '/project');
  assert.deepEqual(side.messages, []);
  assert.equal(child.received.find((m) => m.method === 'thread/start')?.params.threadSource, 'mac_chat_side');
  assert.equal(child.received.some((m) => m.method === 'thread/fork' || m.method === 'turn/start'), false);
});

test('history distinguishes Mac Chat side threads from regular threads and other clients’ forks', async (t) => {
  const child = new FakeSharedChild(({ method, id }) => {
    if (id === undefined) return;
    child.send({ id, result: method === 'thread/list' ? { data: [
      { id: 'side', threadSource: 'mac_chat_side' },
      { id: 'older', originator: 'mac_chat', forkedFromId: 'main' },
      { id: 'main', originator: 'mac_chat' },
      { id: 'desktop', originator: 'desktop', forkedFromId: 'main' },
    ] } : {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  assert.deepEqual((await bridge.listThreads()).threads.filter((thread) => thread.sideChat).map((thread) => thread.id), ['side', 'older']);
});

test('a newly created shared empty thread uses thread/read metadata fallback and can start one turn', async (t) => {
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/start') child.send({ id: message.id, result: { thread: { id: 'new-empty-thread', cwd: '/tmp', status: { type: 'idle' } }, model: 'model-from-start', reasoningEffort: 'high' } });
    else if (message.method === 'thread/resume') child.send({ id: message.id, ...missingRollout(message.params.threadId) });
    else if (message.method === 'thread/read') child.send({ id: message.id, result: { thread: { id: message.params.threadId, cwd: '/tmp', status: { type: 'idle' } } } });
    else if (message.method === 'turn/start') child.send({ id: message.id, result: { turn: { id: 'first-turn', status: 'inProgress' } } });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();

  const created = await bridge.createThread();
  assert.equal(created.id, 'new-empty-thread');
  assert.equal(created.model, 'model-from-start');
  assert.equal(created.effort, 'high');

  const loaded = await bridge.getThread(created.id);
  assert.equal(loaded.messages.length, 0);
  assert.equal(loaded.model, 'model-from-start');
  assert.equal(loaded.effort, 'high');
  assert.equal(child.received.filter((message) => message.method === 'thread/read').length, 1);

  const { turnId } = await bridge.sendMessage(created.id, 'first message');
  assert.equal(turnId, 'first-turn');
  assert.equal(child.received.filter((message) => message.method === 'thread/resume').length, 2);
  assert.equal(child.received.filter((message) => message.method === 'thread/read').length, 2);
  assert.equal(child.received.filter((message) => message.method === 'turn/start').length, 1);
});

test('concurrent shared history reads reuse one hydration and return independent clones', async (t) => {
  let heldTurns: Record<string, any> | undefined;
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'thread/resume') child.send({ id: message.id, result: { thread: { id: message.params.threadId, cwd: '/tmp', status: { type: 'idle' } } } });
    else if (message.method === 'thread/turns/list') heldTurns = message;
    else if (message.method === 'thread/items/list') child.send({ id: message.id, result: { data: [{ item: { id: 'history-item', type: 'agentMessage', text: 'snapshot' } }], nextCursor: null } });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();

  const first = bridge.getThread('parallel-history', 'full-access');
  await until(() => Boolean(heldTurns), 'first history read did not reach turns/list');
  const second = bridge.getThread('parallel-history', 'on-request');
  assert.equal(child.received.filter((message) => message.method === 'thread/resume').length, 1);
  assert.equal(child.received.filter((message) => message.method === 'thread/turns/list').length, 1);

  child.send({ id: heldTurns!.id, result: { data: [{ id: 'history-turn', status: 'completed' }], nextCursor: null } });
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(child.received.filter((message) => message.method === 'thread/items/list').length, 1);
  assert.notEqual(firstResult, secondResult);
  assert.notEqual(firstResult.messages, secondResult.messages);
  assert.equal(firstResult.permissionMode, 'full-access', 'the first uncached read selects the canonical mode');
  assert.equal(secondResult.permissionMode, 'full-access', 'a concurrent requested mode cannot overwrite the canonical mode');
  firstResult.messages[0]!.text = 'mutated caller copy';
  assert.equal(secondResult.messages[0]!.text, 'snapshot');
});

test('a failed shared history read releases its slot so a later read can retry', async (t) => {
  let resumes = 0;
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'thread/resume' && ++resumes === 1) child.send({ id: message.id, error: { code: -32001, message: 'temporary history failure' } });
    else if (message.method === 'thread/resume') child.send({ id: message.id, result: { thread: { id: message.params.threadId, cwd: '/tmp', status: { type: 'idle' } } } });
    else if (message.method === 'thread/turns/list') child.send({ id: message.id, result: { data: [], nextCursor: null } });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();

  await assert.rejects(bridge.getThread('retry-history'), /temporary history failure/);
  const retried = await bridge.getThread('retry-history');
  assert.equal(retried.id, 'retry-history');
  assert.equal(resumes, 2);
});

test('an old epoch load cannot clear the loading guard for a new epoch load', async (t) => {
  let oldResume: Record<string, any> | undefined;
  let newResume: Record<string, any> | undefined;
  const first = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'thread/resume') oldResume = message;
    else first.send({ id: message.id, result: {} });
  });
  const second = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'thread/resume') newResume = message;
    else if (message.method === 'thread/turns/list') second.send({ id: message.id, result: { data: [], nextCursor: null } });
    else second.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([first, second]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const stale = bridge.getThread('epoch-history');
  await until(() => Boolean(oldResume), 'old epoch resume was not issued');

  const disconnecting = bridge.disconnect();
  const reconnecting = bridge.connect();
  const current = bridge.getThread('epoch-history');
  await until(() => Boolean(newResume), 'new epoch resume was not issued');
  await disconnecting;
  await assert.rejects(stale, /disconnected|connection changed/i);
  await assert.rejects(bridge.sendMessage('epoch-history', 'must wait'), (error: unknown) => (error as { statusCode?: number }).statusCode === 409);
  assert.equal(second.received.some((message) => message.method === 'turn/start'), false, 'a read in the new epoch still blocks sends');

  second.send({ id: newResume!.id, result: { thread: { id: 'epoch-history', cwd: '/tmp', status: { type: 'idle' } } } });
  assert.equal((await current).id, 'epoch-history');
  await reconnecting;
});

test('a thread/started notification from another shared client does not grant a writable subscription', async (t) => {
  let reads = 0;
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/resume') child.send({ id: message.id, ...missingRollout(message.params.threadId) });
    else if (message.method === 'thread/read') { reads += 1; child.send({ id: message.id, result: { thread: { id: message.params.threadId, cwd: '/tmp', status: { type: 'idle' } } } }); }
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  child.notify('thread/started', { thread: { id: 'other-client-thread', cwd: '/tmp', status: { type: 'idle' } } });

  await assert.rejects(bridge.sendMessage('other-client-thread', 'must not start'), /no rollout found for thread id other-client-thread/);
  assert.equal(reads, 0);
  assert.equal(child.received.some((message) => message.method === 'turn/start'), false);
});

test('a cold shared thread and a non-exact resume error do not use the metadata fallback', async (t) => {
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/resume') child.send({ id: message.id, error: { code: -32000, message: `no rollout found for thread id ${message.params.threadId} ` } });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();

  await assert.rejects(bridge.sendMessage('cold-thread', 'must not start'), /no rollout found for thread id cold-thread/);
  assert.equal(child.received.some((message) => message.method === 'thread/read'), false);
  assert.equal(child.received.some((message) => message.method === 'turn/start'), false);
});

test('a local-start fallback is unavailable after its thread cache entry is evicted', async (t) => {
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/start') {
      const id = `created-${child.received.filter((entry) => entry.method === 'thread/start').length}`;
      child.send({ id: message.id, result: { thread: { id, cwd: '/tmp', status: { type: 'idle' } } } });
    } else if (message.method === 'thread/resume') child.send({ id: message.id, ...missingRollout(message.params.threadId) });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  for (let index = 0; index < 41; index++) await bridge.createThread();

  await assert.rejects(bridge.sendMessage('created-1', 'evicted thread must not start'), /no rollout found for thread id created-1/);
  assert.equal(child.received.some((message) => message.method === 'thread/read'), false);
  assert.equal(child.received.some((message) => message.method === 'turn/start'), false);
});

test('failed, mismatched, or active thread/read metadata cannot start a turn', async (t) => {
  const cases = [
    { label: 'failed read', response: 'error' as const },
    { label: 'wrong id', response: 'wrong-id' as const },
    { label: 'non-idle state', response: 'active' as const },
  ];
  for (const { label, response } of cases) await t.test(label, async (st) => {
    const child = new FakeSharedChild((message) => {
      if (message.id === undefined) return;
      if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
      else if (message.method === 'thread/start') child.send({ id: message.id, result: { thread: { id: 'read-check-thread', cwd: '/tmp', status: { type: 'idle' } } } });
      else if (message.method === 'thread/resume') child.send({ id: message.id, ...missingRollout(message.params.threadId) });
      else if (message.method === 'thread/read') {
        if (response === 'error') child.send({ id: message.id, error: { code: -32000, message: 'thread/read failed' } });
        else child.send({ id: message.id, result: { thread: { id: response === 'wrong-id' ? 'different-thread' : message.params.threadId, cwd: '/tmp', status: { type: response === 'active' ? 'active' : 'idle' } } } });
      } else child.send({ id: message.id, result: {} });
    });
    const bridge = createBridge([child]);
    st.after(() => bridge.disconnect());
    await bridge.connect();
    await bridge.createThread();

    await assert.rejects(bridge.sendMessage('read-check-thread', 'must not start'));
    assert.equal(child.received.some((message) => message.method === 'turn/start'), false);
  });
});

test('a turn/started event buffered during metadata fallback prevents turn/start', async (t) => {
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/start') child.send({ id: message.id, result: { thread: { id: 'racing-thread', cwd: '/tmp', status: { type: 'idle' } } } });
    else if (message.method === 'thread/resume') child.send({ id: message.id, ...missingRollout(message.params.threadId) });
    else if (message.method === 'thread/read') {
      child.notify('turn/started', { threadId: message.params.threadId, turn: { id: 'external-turn' } });
      child.send({ id: message.id, result: { thread: { id: message.params.threadId, cwd: '/tmp', status: { type: 'idle' } } } });
    } else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.createThread();

  await assert.rejects(bridge.sendMessage('racing-thread', 'must not race'), /changed while it was being checked/);
  assert.equal(child.received.some((message) => message.method === 'turn/start'), false);
});

test('shared resume restores the active turn and refuses a competing turn/start', async (t) => {
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'thread/resume') child.send({ id: message.id, result: { thread: { id: 'thread-1', cwd: '/tmp', status: { type: 'active' } } } });
    else if (message.method === 'thread/turns/list') child.send({ id: message.id, result: { data: [{ id: 'external-turn', status: 'inProgress' }], nextCursor: null } });
    else if (message.method === 'thread/items/list') child.send({ id: message.id, result: { data: [], nextCursor: null } });
    else if (message.method === 'initialize') child.send({ id: message.id, result: {} });
    else if (message.method === 'account/read') child.send({ id: message.id, result: {} });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const thread = await bridge.getThread('thread-1');
  assert.equal(thread.activeTurnId, 'external-turn');
  await assert.rejects(bridge.sendMessage('thread-1', 'must not race'), /active turn or pending approval/);
  assert.equal(child.received.some((message) => message.method === 'turn/start'), false);
});

test('shared active state without a discoverable turn id remains blocked until refreshed', async (t) => {
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/resume') child.send({ id: message.id, result: { thread: { id: 'thread-unknown', cwd: '/tmp', status: { type: 'active' } } } });
    else if (message.method === 'thread/turns/list') child.send({ id: message.id, result: { data: [], nextCursor: null } });
    else if (message.method === 'thread/items/list') child.send({ id: message.id, result: { data: [], nextCursor: null } });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const thread = await bridge.getThread('thread-unknown');
  assert.equal(thread.activeTurnId, null);
  await assert.rejects(bridge.sendMessage('thread-unknown', 'must wait'), /active turn whose id is not yet known/);
  assert.equal(child.received.some((message) => message.method === 'turn/start'), false);
});

test('hydration replays only post-snapshot deltas and does not revive completed turns', async (t) => {
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/resume') child.send({ id: message.id, result: { thread: { id: 'thread-1', cwd: '/tmp', status: { type: 'active' } } } });
    else if (message.method === 'thread/turns/list') child.send({ id: message.id, result: { data: [{ id: 'turn-1', status: 'completed' }], nextCursor: null } });
    else if (message.method === 'thread/items/list' && message.params.cursor === null) {
      child.notify('item/started', { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'message-1', type: 'agentMessage', text: '', status: 'inProgress' } });
      child.notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'message-1', delta: 'hello' });
      child.send({ id: message.id, result: { data: [{ item: { id: 'message-1', type: 'agentMessage', text: 'hello', status: 'completed' } }], nextCursor: 'page-2' } });
    } else if (message.method === 'thread/items/list') {
      child.notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'message-1', delta: 'hello' });
      child.notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
      child.send({ id: message.id, result: { data: [], nextCursor: null } });
    } else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const thread = await bridge.getThread('thread-1');
  assert.equal(thread.messages.find((message) => message.id === 'message-1')?.text, 'hellohello');
  assert.equal(thread.activeTurnId, null, 'a buffered turn/started notification for a hydrated completed turn is stale');
  assert.equal(thread.lastTurnStatus, 'completed', 'history hydration trusts the completed turn plus its assistant item');
});

test('reconnect progress ends on matching assistant output or completion and never becomes a global error', async (t) => {
  const child = new FakeSharedChild();
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const threadId = 'retry-thread';
  await bridge.getThread(threadId);
  const latest = () => {
    const event = bridge.snapshotEvents().find((entry) => entry.type === 'thread' && entry.threadId === threadId);
    assert.ok(event?.type === 'thread');
    return event.thread;
  };
  const errors: string[] = [];
  bridge.on('event', (event) => { if (event.type === 'error') errors.push(event.message); });
  const turnId = 'retry-turn';
  child.notify('turn/started', { threadId, turn: { id: turnId } });
  child.notify('error', { threadId, turnId, willRetry: true, error: { message: 'stream disconnected' } });
  child.notify('item/agentMessage/delta', { threadId, turnId: 'old', itemId: 'old-item', delta: 'late' });
  assert.equal(latest().retryMessage, 'stream disconnected');
  child.notify('item/agentMessage/delta', { threadId, turnId, itemId: 'reply', delta: 'done' });
  assert.equal(latest().retryMessage, undefined);
  child.notify('error', { threadId, turnId, error: { message: 'Reconnecting... 2/5' } });
  assert.equal(latest().retryMessage, 'Reconnecting... 2/5');
  child.notify('item/started', { threadId, turnId, item: { type: 'commandExecution', id: 'tool', command: 'true' } });
  assert.equal(latest().retryMessage, undefined);
  child.notify('error', { threadId, turnId, error: { message: 'Reconnecting... 5/5' } });
  child.notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
  assert.equal(latest().retryMessage, undefined);
  assert.equal(latest().error, undefined);
  assert.deepEqual(errors, []);
});

test('live completion requires the current turn to complete normally with an assistant item', async (t) => {
  const child = new FakeSharedChild();
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread('turn-status-thread');

  const latestThread = () => {
    const event = [...bridge.snapshotEvents()].reverse().find((entry) => entry.type === 'thread' && entry.threadId === 'turn-status-thread');
    assert.ok(event?.type === 'thread');
    return event.thread;
  };
  const initialSortAt = latestThread().sortAt;
  const notifyItem = (turnId: string, item: Record<string, unknown>) => child.notify('item/completed', { threadId: 'turn-status-thread', turnId, item });

  child.notify('turn/started', { threadId: 'turn-status-thread', turn: { id: 'turn-success' } });
  assert.equal(latestThread().sortAt, initialSortAt, 'turn start does not advance the sidebar anchor');
  notifyItem('turn-success', { id: 'assistant-success', type: 'agentMessage', text: 'done', status: 'completed' });
  assert.equal(latestThread().sortAt, initialSortAt, 'message updates do not advance the sidebar anchor');
  const beforeSuccessAt = latestThread().updatedAt;
  child.notify('turn/completed', { threadId: 'turn-status-thread', turn: { id: 'turn-success', status: 'completed' } });
  assert.equal(latestThread().lastTurnStatus, 'completed');
  assert.ok((latestThread().sortAt ?? 0) > beforeSuccessAt, 'a successful terminal turn advances the sidebar anchor');
  const afterSuccessSortAt = latestThread().sortAt!;

  child.notify('turn/started', { threadId: 'turn-status-thread', turn: { id: 'turn-next' } });
  child.notify('turn/completed', { threadId: 'turn-status-thread', turn: { id: 'turn-success', status: 'completed' } });
  assert.equal(latestThread().activeTurnId, 'turn-next', 'a stale old completion cannot clear a newer turn');
  assert.equal(latestThread().sortAt, afterSuccessSortAt, 'a late old-turn completion cannot reorder a newer active turn');
  assert.equal(latestThread().lastTurnStatus, undefined, 'starting the next turn clears the prior success');
  notifyItem('turn-next', { id: 'tool-only', type: 'commandExecution', command: 'true', status: 'completed' });
  child.notify('turn/completed', { threadId: 'turn-status-thread', turn: { id: 'turn-next', status: 'completed' } });
  assert.ok(latestThread().sortAt! > afterSuccessSortAt, 'a completed turn advances order even without a successful assistant item');
  assert.equal(latestThread().lastTurnStatus, undefined, 'a normal turn with only tool output is not marked successful');

  child.notify('turn/started', { threadId: 'turn-status-thread', turn: { id: 'turn-interrupted' } });
  notifyItem('turn-interrupted', { id: 'assistant-interrupted', type: 'agentMessage', text: 'partial', status: 'completed' });
  const beforeInterrupted = latestThread().sortAt!;
  child.notify('turn/completed', { threadId: 'turn-status-thread', turn: { id: 'turn-interrupted', status: 'interrupted' } });
  assert.ok(latestThread().sortAt! > beforeInterrupted, 'an interrupted terminal turn also advances order');
  assert.equal(latestThread().lastTurnStatus, undefined, 'a completed assistant item cannot override an interrupted turn');

  for (const [index, status] of ['failed', 'cancelled', 'unexpected-terminal-state'].entries()) {
    const turnId = `turn-terminal-${index}`;
    child.notify('turn/started', { threadId: 'turn-status-thread', turn: { id: turnId } });
    notifyItem(turnId, { id: `assistant-${turnId}`, type: 'agentMessage', text: 'not a successful turn', status: 'completed' });
    const beforeTerminal = latestThread().sortAt!;
    child.notify('turn/completed', { threadId: 'turn-status-thread', turn: { id: turnId, status } });
    assert.ok(latestThread().sortAt! > beforeTerminal, `${status} terminal state advances order`);
    assert.equal(latestThread().lastTurnStatus, undefined, `${status} is not shown as success`);
  }
});

test('a successful turn drops abandoned assistant fragments but keeps confirmed and delta-only replies', async (t) => {
  const child = new FakeSharedChild();
  const bridge = createBridge([child]);
  const threadId = 'ghost-reply-thread';
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread(threadId);
  const messages = () => {
    const event = bridge.snapshotEvents().find((entry) => entry.type === 'thread' && entry.threadId === threadId);
    assert.ok(event?.type === 'thread');
    return event.thread.messages.map(({ id, text, status }) => [id, text, status]);
  };
  const start = (turnId: string) => child.notify('turn/started', { threadId, turn: { id: turnId } });
  const finish = (turnId: string) => child.notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
  const delta = (turnId: string, itemId: string, text: string) =>
    child.notify('item/agentMessage/delta', { threadId, turnId, itemId, delta: text });
  const answer = (turnId: string, id: string, text: string) =>
    child.notify('item/completed', { threadId, turnId, item: { id, type: 'agentMessage', text } });

  start('turn-retry');
  answer('turn-retry', 'progress', '正在检查');
  child.notify('item/started', { threadId, turnId: 'turn-retry', item: { id: 'abandoned', type: 'agentMessage', text: '' } });
  delta('turn-retry', 'abandoned', '我来');
  assert.ok(messages().some(([id, , status]) => id === 'abandoned' && status === 'running'));
  answer('turn-retry', 'real-answer', '完整回复');
  finish('turn-retry');
  assert.deepEqual(messages(), [
    ['progress', '正在检查', 'completed'],
    ['real-answer', '完整回复', 'completed'],
  ]);

  start('turn-fallback');
  answer('turn-fallback', 'another-progress', '正在处理');
  delta('turn-fallback', 'real-short-answer', '我来');
  finish('turn-fallback');
  assert.deepEqual(messages().at(-1), ['real-short-answer', '我来', 'completed']);

  start('turn-late');
  delta('turn-late', 'late-abandoned', '片段');
  finish('turn-late');
  assert.deepEqual(messages().at(-1), ['late-abandoned', '片段', 'completed']);
  answer('turn-late', 'late-answer', '完整的延迟回复');
  assert.deepEqual(messages().at(-1), ['late-answer', '完整的延迟回复', 'completed']);
  assert.ok(!messages().some(([id]) => id === 'late-abandoned'));
});

test('completed history hydration does not reattach a cache-only assistant fragment', async (t) => {
  const first = new FakeSharedChild();
  const second = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'thread/resume') {
      second.send({ id: message.id, result: { thread: { id: 'ghost-hydration', cwd: '/tmp', status: { type: 'idle' } } } });
    } else if (message.method === 'thread/turns/list') {
      second.send({ id: message.id, result: { data: [{ id: 'turn-history', status: 'completed' }], nextCursor: null } });
    } else if (message.method === 'thread/items/list') {
      second.send({ id: message.id, result: { data: [{ item: { id: 'saved-answer', type: 'agentMessage', text: '正式回复' } }], nextCursor: null } });
    } else second.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([first, second]);
  const threadId = 'ghost-hydration';
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread(threadId);
  first.notify('turn/started', { threadId, turn: { id: 'turn-history' } });
  first.notify('item/agentMessage/delta', { threadId, turnId: 'turn-history', itemId: 'cache-only', delta: '我来' });
  first.notify('turn/completed', { threadId, turn: { id: 'turn-history', status: 'completed' } });
  const cached = await bridge.getThread(threadId);
  assert.ok(cached.messages.some(({ id }) => id === 'cache-only'), 'keep a streamed reply until history confirms a replacement');

  await bridge.disconnect();
  await bridge.connect();
  const hydrated = await bridge.getThread(threadId);
  assert.deepEqual(hydrated.messages.map(({ id, text }) => [id, text]), [['saved-answer', '正式回复']]);
});

test('history refresh never appends older saved messages from cache and preserves the live order', async (t) => {
  const threadId = 'ordered-history';
  const prompt = (id: string) => ({ id, type: 'userMessage', content: [{ type: 'text', text: id }] });
  const answer = (id: string) => ({ id, type: 'agentMessage', text: id });
  let refreshed = false;
  const child = new FakeSharedChild(({ id, method, params }) => {
    if (id === undefined) return;
    let result: unknown = {};
    if (method === 'thread/resume') result = { thread: { id: threadId, cwd: '/tmp', status: { type: 'idle' } } };
    if (method === 'thread/turns/list') {
      const turns = refreshed ? ['middle-turn', 'anchor-turn'] : ['anchor-turn', 'old-turn'];
      result = { data: turns.map((turnId) => ({ id: turnId, status: 'completed' })) };
    }
    if (method === 'thread/items/list') {
      const items = params.turnId === 'middle-turn' ? [answer('middle-answer'), prompt('middle-prompt')]
        : [prompt(params.turnId === 'anchor-turn' ? 'anchor-prompt' : 'old-prompt')];
      result = { data: items.map((item) => ({ item })) };
    }
    child.send({ id, result });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const initial = await bridge.getThread(threadId);
  assert.deepEqual(initial.messages.map(({ id }) => id), ['old-prompt', 'anchor-prompt']);
  child.notify('turn/started', { threadId, turn: { id: 'middle-turn' } });
  for (const item of [prompt('middle-prompt'), prompt('middle-follow-up'), answer('middle-answer')]) {
    child.notify('item/completed', { threadId, turnId: 'middle-turn', item });
  }
  child.notify('turn/completed', { threadId, turn: { id: 'middle-turn', status: 'completed' } });
  child.notify('turn/started', { threadId, turn: { id: 'latest-turn' } });
  child.notify('item/completed', { threadId, turnId: 'latest-turn', item: prompt('latest-prompt') });
  child.notify('turn/completed', { threadId, turn: { id: 'latest-turn', status: 'completed' } });

  refreshed = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    const restored = await bridge.getThread(threadId);
    assert.deepEqual(restored.messages.map(({ id }) => id), [
      'anchor-prompt', 'middle-prompt', 'middle-follow-up', 'middle-answer', 'latest-prompt',
    ]);
  }
});

test('sidebar status reads discover unselected running and successful threads without resuming them', async (t) => {
  let state: 'running' | 'active-old-history' | 'completed' | 'failed' | 'stale-running' = 'active-old-history';
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/read') child.send({ id: message.id, result: { thread: {
      id: message.params.threadId, cwd: '/tmp', status: { type: state === 'running' || state === 'active-old-history' ? 'active' : 'idle' },
    } } });
    else if (message.method === 'thread/turns/list') child.send({ id: message.id, result: { data: [{
      id: `sidebar-${state}`, status: state === 'running' || state === 'stale-running' ? 'inProgress' : state === 'completed' || state === 'active-old-history' ? 'completed' : 'failed',
    }], nextCursor: null } });
    else if (message.method === 'thread/items/list') child.send({ id: message.id, result: { data: [{ item: {
      id: 'sidebar-assistant', type: 'agentMessage', text: 'done',
      // The app-server omits status for persisted agentMessage items; completed turn + assistant item is evidence.
    } }], nextCursor: null } });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();

  const running = await bridge.listThreadStatuses(['unselected-sidebar-thread']);
  assert.deepEqual(running.statuses, [{ id: 'unselected-sidebar-thread', activity: 'running' }]);
  assert.equal(child.received.some((message) => message.method === 'thread/resume'), false, 'status discovery never resumes a thread');
  assert.equal(child.received.some((message) => message.method === 'turn/start'), false, 'status discovery never submits work');
  assert.equal(child.received.some((message) => message.method === 'thread/turns/list'), false, 'fresh active runtime dominates potentially stale completed history');
  assert.equal(bridge.snapshotEvents().some((event) => event.type === 'thread' && event.threadId === 'unselected-sidebar-thread'), false, 'status discovery does not hydrate canonical detail');

  state = 'completed';
  const completed = await bridge.listThreadStatuses(['unselected-sidebar-thread']);
  assert.equal(completed.statuses[0]!.id, 'unselected-sidebar-thread');
  assert.equal(completed.statuses[0]!.activity, 'idle');
  assert.equal(completed.statuses[0]!.lastTurnStatus, 'completed');
  assert.equal(typeof completed.statuses[0]!.sortAt, 'number', 'observed running-to-terminal transition advances sortAt');
  const completedSortAt = completed.statuses[0]!.sortAt;
  assert.equal((await bridge.listThreadStatuses(['unselected-sidebar-thread'])).statuses[0]!.sortAt, completedSortAt, 'repeated idle polls do not advance sortAt');
  assert.equal(child.received.filter((message) => message.method === 'thread/read').every((message) => message.params.includeTurns === false), true);

  state = 'failed';
  const failed = await bridge.listThreadStatuses(['failed-sidebar-thread']);
  assert.equal(failed.statuses[0]!.activity, 'idle');
  assert.equal(failed.statuses[0]!.lastTurnStatus, undefined, 'failed turns are never marked successful');

  state = 'stale-running';
  const stale = await bridge.listThreadStatuses(['stale-history-thread']);
  assert.equal(stale.statuses[0]!.activity, 'unknown', 'an in-progress historical turn cannot imply a live run when thread/read says idle');
  assert.equal(stale.statuses[0]!.lastTurnStatus, undefined);
});

test('sidebar polling does not double-advance a canonical SSE finish or overwrite its evidence', async (t) => {
  let state: 'running' | 'completed' = 'running';
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/resume') child.send({ id: message.id, result: { thread: {
      id: message.params.threadId, cwd: '/tmp', status: { type: state === 'running' ? 'active' : 'idle' },
    } } });
    else if (message.method === 'thread/read') child.send({ id: message.id, result: { thread: {
      id: message.params.threadId, cwd: '/tmp', status: { type: state === 'running' ? 'active' : 'idle' },
    } } });
    else if (message.method === 'thread/turns/list') child.send({ id: message.id, result: { data: [{
      id: 'canonical-turn', status: state === 'running' ? 'inProgress' : 'completed',
    }], nextCursor: null } });
    else if (message.method === 'thread/items/list') child.send({ id: message.id, result: { data: [{ item: {
      id: 'canonical-assistant', type: 'agentMessage', text: 'done',
    } }], nextCursor: null } });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const threadId = 'canonical-status-thread';
  await bridge.getThread(threadId);
  assert.equal((await bridge.listThreadStatuses([threadId])).statuses[0]!.activity, 'running');

  child.notify('item/completed', { threadId, turnId: 'canonical-turn', item: { id: 'canonical-assistant', type: 'agentMessage', text: 'done' } });
  child.notify('turn/completed', { threadId, turn: { id: 'canonical-turn', status: 'completed' } });
  const terminal = [...bridge.snapshotEvents()].reverse().find((event) => event.type === 'thread' && event.threadId === threadId);
  assert.ok(terminal?.type === 'thread');
  const eventSortAt = terminal.thread.sortAt;
  assert.equal(terminal.thread.lastTurnStatus, 'completed');

  state = 'completed';
  const polled = await bridge.listThreadStatuses([threadId]);
  assert.equal(polled.statuses[0]!.lastTurnStatus, 'completed');
  assert.equal(polled.statuses[0]!.sortAt, eventSortAt, 'poll reuses the canonical finish anchor instead of advancing a second time');
});

test('sidebar status batches are bounded and a deletion during a read fences its stale result', async (t) => {
  const heldReads: Record<string, any>[] = [];
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/read') heldReads.push(message);
    else if (message.method === 'thread/turns/list' || message.method === 'thread/items/list') child.send({ id: message.id, result: { data: [], nextCursor: null } });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();

  await assert.rejects(bridge.listThreadStatuses(Array.from({ length: 9 }, (_, index) => `thread-${index}`)), /1–8 thread ids/);
  const pending = bridge.listThreadStatuses(['changed-during-status-read', 'deleted-during-status-read']);
  await until(() => heldReads.length === 2, 'bounded sidebar reads did not reach thread/read');
  await assert.rejects(bridge.listThreadStatuses(['second-batch']), (error: unknown) => Number((error as { statusCode?: unknown }).statusCode) === 429);
  child.notify('turn/started', { threadId: 'changed-during-status-read', turn: { id: 'new-turn' } });
  child.notify('thread/deleted', { threadId: 'deleted-during-status-read' });
  for (const message of heldReads) child.send({ id: message.id, result: { thread: { id: message.params.threadId, cwd: '/tmp', status: { type: 'idle' } } } });
  const result = await pending;
  assert.deepEqual(result.statuses, [
    { id: 'changed-during-status-read', activity: 'unknown' },
    { id: 'deleted-during-status-read', activity: 'unknown' },
  ]);
  assert.equal(child.received.some((message) => message.method === 'thread/turns/list' && message.params.threadId === 'changed-during-status-read'), false, 'a newer notification fences the pending read before a terminal result can be inferred');
  assert.equal(child.received.some((message) => message.method === 'thread/turns/list' && message.params.threadId === 'deleted-during-status-read'), false, 'a tombstone prevents follow-up status and completion reads');
  assert.equal(child.received.some((message) => message.method === 'thread/resume' || message.method === 'turn/start'), false);
});

test('sidebar ordering anchor ignores submission and list timestamps until the matching turn ends', async (t) => {
  const threadId = 'sort-anchor-thread';
  const initialUpdatedAt = 1_700_000_000;
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/resume') child.send({ id: message.id, result: { thread: { id: threadId, cwd: '/tmp', createdAt: initialUpdatedAt, updatedAt: initialUpdatedAt, status: { type: 'idle' } } } });
    else if (message.method === 'thread/turns/list' || message.method === 'thread/items/list') child.send({ id: message.id, result: { data: [], nextCursor: null } });
    else if (message.method === 'thread/list') child.send({ id: message.id, result: { data: [{ id: threadId, cwd: '/tmp', updatedAt: Math.floor(Date.now() / 1000) + 60 }], nextCursor: null } });
    else if (message.method === 'turn/start') child.send({ id: message.id, result: { turn: { id: 'submitted-turn', status: 'inProgress' } } });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();

  const initial = await bridge.getThread(threadId);
  const baselineSortAt = initial.sortAt;
  assert.equal(baselineSortAt, undefined, 'a cold history snapshot does not claim a finish anchor');

  await bridge.sendMessage(threadId, 'send pending before start');
  const runningEvent = [...bridge.snapshotEvents()].reverse().find((entry) => entry.type === 'thread' && entry.threadId === threadId);
  assert.ok(runningEvent?.type === 'thread');
  assert.equal(runningEvent.thread.activeTurnId, 'submitted-turn');
  assert.equal(runningEvent.thread.sortAt, baselineSortAt, 'submission and turn start keep the cold-history anchor unknown');
  assert.ok(runningEvent.thread.updatedAt > initial.updatedAt, 'normal updatedAt still tracks the submitted message');

  const refreshedList = await bridge.listThreads();
  assert.ok(refreshedList.threads[0]!.updatedAt > initial.updatedAt, 'the upstream list can expose a running timestamp');
  assert.equal(refreshedList.threads[0]!.sortAt, undefined, 'an unanchored cold-history list does not invent a terminal timestamp');

  child.notify('item/started', { threadId, turnId: 'submitted-turn', item: { id: 'assistant-running', type: 'agentMessage', text: '', status: 'inProgress' } });
  const streaming = [...bridge.snapshotEvents()].reverse().find((entry) => entry.type === 'thread' && entry.threadId === threadId);
  assert.ok(streaming?.type === 'thread');
  assert.equal(streaming.thread.sortAt, baselineSortAt, 'streaming item updates keep the same unknown anchor');
  const beforeFailureUpdatedAt = streaming.thread.updatedAt;

  child.notify('turn/completed', { threadId, turn: { id: 'submitted-turn', status: 'failed', error: { message: 'failed' } } });
  const failed = [...bridge.snapshotEvents()].reverse().find((entry) => entry.type === 'thread' && entry.threadId === threadId);
  assert.ok(failed?.type === 'thread');
  assert.equal(failed.thread.activeTurnId, null);
  assert.equal(failed.thread.lastTurnStatus, undefined, 'failure is not represented as successful completion');
  assert.ok(typeof failed.thread.sortAt === 'number' && failed.thread.sortAt > beforeFailureUpdatedAt, 'failure is still a terminal turn for ordering');
  const afterFailure = failed.thread.sortAt!;

  const afterFailureList = await bridge.listThreads();
  assert.equal(afterFailureList.threads[0]!.sortAt, afterFailure, 'cached list summaries retain an observed terminal anchor');

  child.notify('turn/completed', { threadId, turn: { id: 'submitted-turn', status: 'failed' } });
  const duplicate = [...bridge.snapshotEvents()].reverse().find((entry) => entry.type === 'thread' && entry.threadId === threadId);
  assert.ok(duplicate?.type === 'thread');
  assert.equal(duplicate.thread.sortAt, afterFailure, 'duplicate terminal events do not advance ordering again');

  child.notify('turn/started', { threadId, turn: { id: 'newer-turn' } });
  child.notify('turn/completed', { threadId, turn: { id: 'newer-turn', status: 'interrupted' } });
  const interrupted = [...bridge.snapshotEvents()].reverse().find((entry) => entry.type === 'thread' && entry.threadId === threadId);
  assert.ok(interrupted?.type === 'thread');
  assert.ok(interrupted.thread.sortAt! > afterFailure, 'interruption advances the sidebar anchor as a real terminal event');
});

test('history hydration advances only after confirming a previously active turn is terminal', async (t) => {
  const threadId = 'hydrated-sort-anchor-thread';
  const updatedAt = 1_700_000_000;
  let runtimeState: 'active' | 'idle' = 'active';
  let turnState: 'inProgress' | 'interrupted' = 'inProgress';
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/resume') child.send({ id: message.id, result: { thread: { id: threadId, cwd: '/tmp', createdAt: updatedAt, updatedAt, status: { type: runtimeState } } } });
    else if (message.method === 'thread/turns/list') child.send({ id: message.id, result: { data: [{ id: 'external-active-turn', status: turnState }], nextCursor: null } });
    else if (message.method === 'thread/items/list') child.send({ id: message.id, result: { data: [], nextCursor: null } });
    else if (message.method === 'turn/start') child.send({ id: message.id, result: { turn: { id: 'followup-turn', status: 'inProgress' } } });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  const observed: Array<{ activeTurnId: string | null; sortAt?: number }> = [];
  bridge.on('event', (event) => {
    if (event.type === 'thread' && event.threadId === threadId) observed.push({ activeTurnId: event.thread.activeTurnId, sortAt: event.thread.sortAt });
  });
  await bridge.connect();
  const initial = await bridge.getThread(threadId);
  assert.equal(initial.activeTurnId, 'external-active-turn');
  assert.equal(initial.sortAt, undefined, 'cold active history has no locally observed finish anchor');

  runtimeState = 'idle';
  turnState = 'interrupted';
  await bridge.sendMessage(threadId, 'follow up after the external turn');
  const finishSnapshot = observed.find((event) => event.activeTurnId === null && typeof event.sortAt === 'number');
  assert.ok(finishSnapshot, JSON.stringify(observed));
  assert.ok(finishSnapshot.sortAt! > initial.updatedAt, 'hydration of a cached active thread observes the terminal history status');
  const final = [...bridge.snapshotEvents()].reverse().find((event) => event.type === 'thread' && event.threadId === threadId);
  assert.ok(final?.type === 'thread');
  assert.equal(final.thread.activeTurnId, 'followup-turn');
  assert.equal(final.thread.sortAt, finishSnapshot.sortAt, 'the next turn start preserves the recovered completion anchor');
});

test('hydration preserves an in-progress item snapshot and replays later-page deltas', async (t) => {
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/resume') child.send({ id: message.id, result: { thread: { id: 'thread-active', cwd: '/tmp', status: { type: 'active' } } } });
    else if (message.method === 'thread/turns/list') child.send({ id: message.id, result: { data: [{ id: 'turn-active', status: 'inProgress' }], nextCursor: null } });
    else if (message.method === 'thread/items/list' && message.params.cursor === null) {
      child.notify('item/started', { threadId: 'thread-active', turnId: 'turn-active', item: { id: 'message-active', type: 'agentMessage', text: '', status: 'inProgress' } });
      child.notify('item/agentMessage/delta', { threadId: 'thread-active', turnId: 'turn-active', itemId: 'message-active', delta: 'hello' });
      child.send({ id: message.id, result: { data: [{ item: { id: 'message-active', type: 'agentMessage', text: 'hello', status: 'inProgress' } }], nextCursor: 'page-2' } });
    } else if (message.method === 'thread/items/list') {
      child.notify('item/agentMessage/delta', { threadId: 'thread-active', turnId: 'turn-active', itemId: 'message-active', delta: 'hello' });
      child.send({ id: message.id, result: { data: [], nextCursor: null } });
    } else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const thread = await bridge.getThread('thread-active');
  assert.equal(thread.messages.find((message) => message.id === 'message-active')?.text, 'hellohello');
  assert.equal(thread.activeTurnId, 'turn-active');
});

test('external completion releases a queued message only after the active shared turn completes', async (t) => {
  let active = true;
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/resume') child.send({ id: message.id, result: { thread: { id: 'thread-1', cwd: '/tmp', status: { type: active ? 'active' : 'idle' } } } });
    else if (message.method === 'thread/turns/list') child.send({ id: message.id, result: { data: active ? [{ id: 'external-turn', status: 'inProgress' }] : [], nextCursor: null } });
    else if (message.method === 'thread/items/list') child.send({ id: message.id, result: { data: [], nextCursor: null } });
    else if (message.method === 'turn/start') child.send({ id: message.id, result: { turn: { id: 'web-turn', status: 'inProgress' } } });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread('thread-1');
  bridge.enqueueMessage('thread-1', 'queued while another client is active', { mode: 'full-access', owner: 'owner' });
  bridge.resumeQueuedMessages();
  await delay(10);
  assert.equal(child.received.some((message) => message.method === 'turn/start'), false);
  active = false;
  child.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'external-turn', status: 'completed' } });
  await until(() => child.received.some((message) => message.method === 'turn/start'), 'completed external activity should release the queue');
});

test('queue refresh keeps a newly discovered shared active turn and leaves the item queued', async (t) => {
  let resumes = 0;
  const child = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
    else if (message.method === 'thread/resume') {
      resumes += 1;
      child.send({ id: message.id, result: { thread: { id: 'thread-queue-refresh', cwd: '/tmp', status: { type: resumes === 1 ? 'idle' : 'active' } } } });
    } else if (message.method === 'thread/turns/list') child.send({ id: message.id, result: { data: resumes > 1 ? [{ id: 'external-after-refresh', status: 'inProgress' }] : [], nextCursor: null } });
    else if (message.method === 'thread/items/list') child.send({ id: message.id, result: { data: [], nextCursor: null } });
    else if (message.method === 'turn/start') child.send({ id: message.id, result: { turn: { id: 'web-turn', status: 'inProgress' } } });
    else child.send({ id: message.id, result: {} });
  });
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread('thread-queue-refresh');
  bridge.enqueueMessage('thread-queue-refresh', 'wait for the external turn', { mode: 'full-access', owner: 'owner' });
  await until(() => {
    const event = bridge.snapshotEvents().find((entry) => entry.type === 'thread' && entry.threadId === 'thread-queue-refresh');
    return event?.type === 'thread' && resumes > 1 && event.thread.activeTurnId === 'external-after-refresh'
      && event.thread.queuedMessages?.[0]?.status === 'queued';
  }, 'refreshing an idle queue thread should retain the newly discovered active turn and queued message');
  assert.equal(child.received.some((message) => message.method === 'turn/start'), false);
});

test('approvals arriving during shared thread hydration remain current and settled approvals stay cleared', async (t) => {
  for (const settleDuringHydration of [false, true]) await t.test(settleDuringHydration ? 'resolved during hydration' : 'decidable after hydration', async (st) => {
    let turnPages = 0;
    const approvalRequestId = settleDuringHydration ? 'approval-resolved-during-hydration' : 'approval-pending-after-hydration';
    const child = new FakeSharedChild((message) => {
      if (message.id === undefined) return;
      if (message.method === 'initialize' || message.method === 'account/read') child.send({ id: message.id, result: {} });
      else if (message.method === 'thread/resume') child.send({ id: message.id, result: { thread: { id: 'hydrating-approval-thread', cwd: '/tmp', status: { type: 'idle' } } } });
      else if (message.method === 'thread/turns/list') {
        turnPages += 1;
        if (turnPages === 2) {
          child.send({ id: approvalRequestId, method: 'item/commandExecution/requestApproval', params: {
            approvalId: 'hydration-approval', threadId: 'hydrating-approval-thread', turnId: 'external-turn', itemId: 'command-during-hydration', command: 'printf safe',
          } });
          if (settleDuringHydration) child.notify('serverRequest/resolved', { requestId: approvalRequestId, threadId: 'hydrating-approval-thread' });
        }
        child.send({ id: message.id, result: { data: [], nextCursor: null } });
      } else if (message.method === 'thread/items/list') child.send({ id: message.id, result: { data: [], nextCursor: null } });
      else child.send({ id: message.id, result: {} });
    });
    const bridge = createBridge([child]);
    st.after(() => bridge.disconnect());
    await bridge.connect();
    await bridge.getThread('hydrating-approval-thread');

    const refreshed = await bridge.getThread('hydrating-approval-thread');
    const snapshot = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 'hydrating-approval-thread');
    assert.ok(snapshot?.type === 'thread');
    if (settleDuringHydration) {
      assert.deepEqual(refreshed.approvals, []);
      assert.deepEqual(snapshot.thread.approvals, []);
      await delay(5);
      assert.equal(child.received.some((entry) => entry.id === approvalRequestId && 'result' in entry), false, 'resolved approvals must not receive a second RPC response');
    } else {
      assert.deepEqual(refreshed.approvals.map((approval) => approval.id), ['hydration-approval']);
      assert.deepEqual(snapshot.thread.approvals.map((approval) => approval.id), ['hydration-approval']);
      bridge.decideApproval('hydration-approval', 'accept');
      await until(() => child.received.some((entry) => entry.id === approvalRequestId && 'result' in entry), 'the hydrated approval should be answerable once');
      const reply = child.received.find((entry) => entry.id === approvalRequestId && 'result' in entry);
      assert.deepEqual(reply?.result, { decision: 'accept' });
      assert.throws(() => bridge.decideApproval('hydration-approval', 'decline'), /Approval not found or already handled/);
    }
  });
});

test('serverRequest/resolved uses the RPC request id and suppresses a duplicate response', async (t) => {
  const child = new FakeSharedChild();
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread('thread-1');
  child.notify('item/started', { threadId: 'thread-1', turnId: 'external-turn', item: { id: 'command-1', type: 'commandExecution', command: 'printf safe' } });
  child.send({ id: 'rpc-approval-1', method: 'item/commandExecution/requestApproval', params: { approvalId: 'local-approval-1', threadId: 'thread-1', turnId: 'external-turn', itemId: 'command-1', command: 'printf safe' } });
  await until(() => bridge.snapshotEvents().some((event) => event.type === 'thread' && event.thread.approvals.length === 1), 'approval should be visible');
  const pending = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.thread.approvals.length === 1);
  assert.ok(pending?.type === 'thread');
  assert.equal(pending.thread.approvals[0]?.id, 'local-approval-1');
  child.notify('serverRequest/resolved', { requestId: 'rpc-approval-1', threadId: 'thread-1' });
  await until(() => bridge.snapshotEvents().some((event) => event.type === 'thread' && event.thread.approvals.length === 0), 'resolved notification should clear approval');
  await delay(5);
  assert.equal(child.received.some((message) => message.id === 'rpc-approval-1'), false, 'the settled request must not receive a second RPC reply');
});

test('shared disconnect clears a pending approval without declining or failing its thread', async () => {
  const child = new FakeSharedChild();
  const bridge = createBridge([child]);
  await bridge.connect();
  await bridge.getThread('thread-1');
  child.notify('item/started', { threadId: 'thread-1', turnId: 'external-turn', item: { id: 'command-1', type: 'commandExecution', command: 'printf safe' } });
  child.send({ id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', turnId: 'external-turn', itemId: 'command-1', command: 'printf safe' } });
  await until(() => bridge.snapshotEvents().some((event) => event.type === 'thread' && event.thread.approvals.length === 1), 'approval should be pending');
  await bridge.disconnect();
  await delay(5);
  assert.equal(child.received.some((message) => message.id === 7), false, 'disconnect must suppress rather than decline the shared approval');
  const thread = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 'thread-1');
  assert.ok(thread?.type === 'thread');
  assert.deepEqual(thread.thread.approvals, []);
  assert.equal(thread.thread.error, undefined);
});

test('uninspectable shared approvals and unsupported requests receive no automatic response', async (t) => {
  const child = new FakeSharedChild();
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread('thread-1');
  child.notify('item/started', { threadId: 'thread-1', turnId: 'external-turn', item: { id: 'command-1', type: 'commandExecution', command: 'printf safe' } });
  child.send({ id: 'shared-long-approval', method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', turnId: 'external-turn', itemId: 'command-1', command: `printf '${'x'.repeat(9000)}'` } });
  child.send({ id: 'shared-unsupported', method: 'some/unsupportedRequest', params: { threadId: 'thread-1' } });
  await delay(5);
  assert.equal(child.received.some((message) => message.id === 'shared-long-approval'), false);
  assert.equal(child.received.some((message) => message.id === 'shared-unsupported'), false);
});

test('shared startup failures preserve a safe actionable classification', async (t) => {
  const child = new FakeSharedChild();
  const bridge = createBridge([child]);
  t.after(() => bridge.disconnect());
  const connecting = bridge.connect();
  child.emit('error', new SharedCodexConnectionError('unavailable'));
  await assert.rejects(connecting, /本机共享 Codex app-server 不可用/);
  assert.match(bridge.getStatus().error ?? '', /Codex 共享服务状态和 CODEX_APP_SERVER_URL/);
  assert.doesNotMatch(bridge.getStatus().error ?? '', /Desktop/);
});

test('shared reconnect resumes cached active subscriptions and ignores old-epoch completions', async (t) => {
  const first = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') first.send({ id: message.id, result: {} });
    else if (message.method === 'thread/resume') first.send({ id: message.id, result: { thread: { id: 'thread-1', cwd: '/tmp', status: { type: 'active' } } } });
    else if (message.method === 'thread/turns/list') first.send({ id: message.id, result: { data: [{ id: 'old-turn', status: 'inProgress' }], nextCursor: null } });
    else if (message.method === 'thread/items/list') first.send({ id: message.id, result: { data: [], nextCursor: null } });
  });
  const second = new FakeSharedChild((message) => {
    if (message.id === undefined) return;
    if (message.method === 'initialize' || message.method === 'account/read') second.send({ id: message.id, result: {} });
    else if (message.method === 'thread/resume') second.send({ id: message.id, result: { thread: { id: 'thread-1', cwd: '/tmp', status: { type: 'active' } } } });
    else if (message.method === 'thread/turns/list') second.send({ id: message.id, result: { data: [{ id: 'new-turn', status: 'inProgress' }], nextCursor: null } });
    else if (message.method === 'thread/items/list') second.send({ id: message.id, result: { data: [], nextCursor: null } });
  });
  const bridge = createBridge([first, second]);
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.getThread('thread-1');
  first.emit('close', 1, null);
  await bridge.connect();
  assert.ok(second.received.some((message) => message.method === 'thread/resume'), 'new epoch must resume the active thread');
  assert.equal(bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 'thread-1')?.type, 'thread');
  second.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'old-turn', status: 'completed' } });
  await delay(5);
  const afterLateOldCompletion = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 'thread-1');
  assert.ok(afterLateOldCompletion?.type === 'thread');
  assert.equal(afterLateOldCompletion.thread.activeTurnId, 'new-turn', 'a stale old-turn event on the new peer must not clear the resumed turn');
  first.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'old-turn', status: 'completed' } });
  await delay(5);
  const thread = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 'thread-1');
  assert.ok(thread?.type === 'thread');
  assert.equal(thread.thread.activeTurnId, 'new-turn');
});

test('citation sources expose only visited web URLs for an authenticated matching assistant message', async (t) => {
  const child = new FakeSharedChild(({ method, id, params }) => {
    if (id === undefined) return;
    let result: unknown = {};
    if (method === 'thread/read' || method === 'thread/resume') result = { thread: { id: 'source-thread', cwd: '/tmp', status: { type: 'idle' } } };
    else if (method === 'thread/turns/list') result = { data: [{ id: 'source-turn', status: 'completed' }] };
    else if (method === 'thread/items/list') {
      if (params.cursor === null) {
        result = { data: [
          { item: { id: 'reply', type: 'agentMessage', text: 'Evidence citeturn602221view0' } },
          { item: { id: 'visited', type: 'webSearch', action: { type: 'openPage', url: 'https://example.org/document' } } },
          { item: { id: 'bad-url', type: 'webSearch', action: { type: 'openPage', url: 'javascript:alert(1)' } } },
        ], nextCursor: 'older' };
      } else {
        result = { data: [
          { item: { id: 'again', type: 'webSearch', action: { type: 'findInPage', url: 'https://example.org/document' } } },
          { item: { id: 'other', type: 'webSearch', action: { type: 'openPage', url: 'https://example.net/source' } } },
          { item: { id: 'credentials', type: 'webSearch', action: { type: 'openPage', url: 'https://user:secret@example.net/' } } },
          { item: { id: 'unrelated', type: 'commandExecution', command: 'secret output' } },
        ], nextCursor: null };
      }
    }
    child.send({ id, result });
  });
  const bridge = createBridge([child]);
  const app = createApp({ config: config(), bridge });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }),
  });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  await bridge.connect();
  await bridge.getThread('source-thread');
  const url = base + '/api/threads/source-thread/turns/source-turn/sources?messageId=reply';
  assert.equal((await fetch(url)).status, 401);
  const result = await fetch(url, { headers: { cookie } });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { urls: ['https://example.org/document', 'https://example.net/source'], truncated: false });
  assert.equal((await fetch(url.replace('messageId=reply', 'messageId=unrelated'), { headers: { cookie } })).status, 404);
  assert.equal((await fetch(url.replace('source-turn', 'other-turn'), { headers: { cookie } })).status, 404);
});
