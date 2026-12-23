import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn, type SpawnOptions } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { CodexBridge } from '../server/bridge.js';
import { AttachmentStore } from '../server/attachment-store.js';
import { buildSshArgs, JsonRpcPeer, RpcError, spawnCodex, type ChildLike } from '../server/rpc.js';
import { HISTORY_NOTICE_ID, MAX_MESSAGE_CHARS, MAX_THREAD_BYTES, TEXT_TRUNCATION_NOTICE } from '../server/display-limits.js';
import { MAX_ATTACHMENT_BYTES } from '../shared/protocol.js';

const TOKEN = '0123456789abcdef0123456789abcdef';
const config = (extra: NodeJS.ProcessEnv = {}) => loadConfig({
  TRANSPORT: 'local', CODEX_CWD: '/Users/test/project', WEB_AUTH_TOKEN: TOKEN, ...extra,
});

function delay(ms: number) { return new Promise((resolve) => setTimeout(resolve, ms)); }

test('loadConfig enforces auth secret and local transport does not require an SSH host', () => {
  assert.equal(config().host, '');
  assert.equal(config().bindHost, '127.0.0.1');
  assert.throws(() => loadConfig({ TRANSPORT: 'local', CODEX_CWD: '/tmp', WEB_AUTH_TOKEN: 'short' }), /at least 24/);
  assert.throws(() => loadConfig({ TRANSPORT: 'local', CODEX_CWD: '/tmp', WEB_AUTH_TOKEN: '1277', ALLOW_SHORT_AUTH_TOKEN: '0' }), /at least 24/);
  assert.equal(loadConfig({ TRANSPORT: 'local', CODEX_CWD: '/tmp', WEB_AUTH_TOKEN: '1277', ALLOW_SHORT_AUTH_TOKEN: '1' }).authToken, '1277');
  for (const token of ['', '123']) {
    assert.throws(() => loadConfig({ TRANSPORT: 'local', CODEX_CWD: '/tmp', WEB_AUTH_TOKEN: token, ALLOW_SHORT_AUTH_TOKEN: '1' }), /at least 4/);
  }
  assert.throws(() => loadConfig({ TRANSPORT: 'local', CODEX_CWD: '/tmp', WEB_AUTH_TOKEN: TOKEN, ALLOW_SHORT_AUTH_TOKEN: 'true' }), /ALLOW_SHORT_AUTH_TOKEN must be 0 or 1/);
  assert.throws(() => loadConfig({ TRANSPORT: 'ssh', SSH_HOST: '-oProxyCommand=bad', CODEX_CWD: '/tmp', WEB_AUTH_TOKEN: TOKEN }), /SSH_HOST/);
  assert.throws(() => loadConfig({ TRANSPORT: 'local', CODEX_CWD: 'relative', WEB_AUTH_TOKEN: TOKEN }), /absolute/);
  assert.throws(() => loadConfig({ TRANSPORT: 'local', CODEX_CWD: '/tmp', WEB_AUTH_TOKEN: TOKEN, SSH_PORT: '65536' }), /65535/);
});

test('SSH transport uses strict host checking and quotes remote arguments without disabling stdin', () => {
  const args = buildSshArgs({
    host: 'mac.example', sshPort: 2200, sshUser: 'sisu', identityFile: '/keys/my key',
    codexBin: '/Applications/Codex CLI/bin/codex', cwd: "/Users/sisu/Code's project",
  });
  assert.ok(args.includes('-T'));
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  assert.ok(args.includes('ConnectTimeout=10'));
  assert.ok(!args.some((arg) => arg === '-n' || arg === '--no-stdin'));
  assert.equal(args.at(-2), 'sisu@mac.example');
  assert.match(args.at(-1)!, /\/bin\/zsh -lc/);
  assert.ok(args.at(-1)!.includes("Code'\\''"), 'single quotes in configured paths are escaped for the remote shell');
  assert.throws(() => buildSshArgs({ host: 'mac host', sshPort: 22, codexBin: 'codex', cwd: '/tmp' }), /SSH_HOST/);
});

test('spawnCodex keeps JSON-RPC stdin and removes web secrets from the child environment', () => {
  const prior = process.env.WEB_AUTH_TOKEN;
  const priorAllowShort = process.env.ALLOW_SHORT_AUTH_TOKEN;
  process.env.WEB_AUTH_TOKEN = TOKEN;
  process.env.ALLOW_SHORT_AUTH_TOKEN = '1';
  let captured: { command: string; args: string[]; options: Record<string, unknown> } | undefined;
  const child = { stdin: new PassThrough(), stdout: new PassThrough(), kill: () => true, once: () => child } as unknown as ChildLike;
  spawnCodex({ transport: 'local', host: '', sshPort: 22, codexBin: '/usr/local/bin/codex', cwd: '/tmp' }, ((command: string, args: string[], options: SpawnOptions) => {
    captured = { command, args, options: options as Record<string, unknown> };
    return child as never;
  }) as unknown as typeof spawn);
  if (prior === undefined) delete process.env.WEB_AUTH_TOKEN; else process.env.WEB_AUTH_TOKEN = prior;
  if (priorAllowShort === undefined) delete process.env.ALLOW_SHORT_AUTH_TOKEN; else process.env.ALLOW_SHORT_AUTH_TOKEN = priorAllowShort;
  assert.equal(captured?.command, '/usr/local/bin/codex');
  assert.deepEqual(captured?.args, ['app-server', '--listen', 'stdio://']);
  assert.deepEqual((captured?.options.stdio as string[]), ['pipe', 'pipe', 'pipe']);
  assert.equal((captured?.options.env as NodeJS.ProcessEnv).WEB_AUTH_TOKEN, undefined);
  assert.equal((captured?.options.env as NodeJS.ProcessEnv).ALLOW_SHORT_AUTH_TOKEN, undefined);
});

test('JSON-RPC survives UTF-8 chunk boundaries, reports server errors, times out, and closes pending calls', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const peer = new JsonRpcPeer(input, output, undefined, 1000);
  let written = '';
  output.on('data', (chunk: Buffer) => { written += chunk.toString('utf8'); });

  const responsePromise = peer.request<{ answer: string }>('test/chinese', {});
  await delay(0);
  const request = JSON.parse(written.trim()) as { id: number };
  const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { answer: '你好🌙' } }) + '\n');
  const split = bytes.indexOf(Buffer.from('你')) + 1;
  input.write(bytes.subarray(0, split));
  input.write(bytes.subarray(split));
  assert.deepEqual(await responsePromise, { answer: '你好🌙' });

  const errorPromise = peer.request('test/error');
  await delay(0);
  const next = JSON.parse(written.trim().split('\n').at(-1)!) as { id: number };
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: next.id, error: { code: -32001, message: 'expected failure' } })}\n`);
  await assert.rejects(errorPromise, (error: unknown) => error instanceof RpcError && error.code === -32001 && error.message === 'expected failure');
  await assert.rejects(peer.request('test/timeout', {}, 15), /timed out/);

  const pending = peer.request('test/pending');
  await delay(0);
  input.end();
  await assert.rejects(pending, /disconnected/);
  peer.close();

  const lateOutput = new PassThrough();
  lateOutput.resume();
  const latePeer = new JsonRpcPeer(new PassThrough(), lateOutput);
  latePeer.close();
  assert.doesNotThrow(() => lateOutput.emit('error', Object.assign(new Error('late write failed'), { code: 'EPIPE' })));
});

test('JSON-RPC rejects invalid JSON values instead of crashing on null or arrays', async () => {
  for (const invalid of ['null\n', '[]\n', '"primitive"\n']) {
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    const peer = new JsonRpcPeer(input, output);
    const closed = new Promise<Error>((resolve) => peer.once('close', resolve));
    input.write(invalid);
    assert.match((await closed).message, /invalid JSON-RPC data/);
  }
});

test('Codex wire protocol accepts omitted JSON-RPC version on responses, notifications, and approvals', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const sent: Record<string, any>[] = [];
  output.on('data', (chunk: Buffer) => sent.push(JSON.parse(chunk.toString('utf8'))));
  const peer = new JsonRpcPeer(input, output, async () => ({ decision: 'decline' }));
  let notification = '';
  peer.on('notification', (method) => { notification = method; });
  const response = peer.request('initialize', {});
  assert.equal(sent[0]?.jsonrpc, undefined);
  input.write(`${JSON.stringify({ id: sent[0]!.id, result: { ok: true } })}\n`);
  assert.deepEqual(await response, { ok: true });
  input.write(`${JSON.stringify({ method: 'turn/started', params: {} })}\n`);
  assert.equal(notification, 'turn/started');
  input.write(`${JSON.stringify({ id: 'approval', method: 'item/commandExecution/requestApproval', params: {} })}\n`);
  await delay(0);
  assert.deepEqual(sent.at(-1), { id: 'approval', result: { decision: 'decline' } });
  peer.close();
});

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  received: Record<string, any>[] = [];
  constructor() {
    super();
    let buffer = '';
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const index = buffer.indexOf('\n');
        if (index < 0) break;
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        const message = JSON.parse(line) as Record<string, any>;
        this.received.push(message);
        this.onMessage(message);
      }
    });
  }
  kill(): boolean { this.emit('close', null); return true; }
  send(message: unknown): void { this.stdout.write(`${JSON.stringify(message)}\n`); }
  sendRaw(message: string): void { this.stdout.write(message); }
  protected onMessage(message: Record<string, any>): void {
    if (message.method === 'initialized') return;
    if (message.id === undefined) return;
    if (message.method === 'initialize') this.send({ jsonrpc: '2.0', id: message.id, result: { platformFamily: 'unix' } });
    else if (message.method === 'account/read') this.send({ jsonrpc: '2.0', id: message.id, result: { account: null, requiresOpenaiAuth: false } });
    else if (message.method === 'thread/start') {
      this.send({ jsonrpc: '2.0', id: message.id, result: { thread: { id: 't1', cwd: '/Users/test/project', createdAt: 1, updatedAt: 2, status: { type: 'idle' } } } });
    } else if (message.method === 'thread/list') this.send({ jsonrpc: '2.0', id: message.id, result: { data: [], nextCursor: null } });
    else if (message.method === 'turn/start') {
      this.send({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'turn1', status: 'inProgress' } } });
      this.send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 't1', turn: { id: 'turn1' } } });
      this.send({ jsonrpc: '2.0', method: 'item/started', params: { threadId: 't1', turnId: 'turn1', item: { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'hello' }] } } });
    } else if (message.method === 'turn/interrupt') {
      this.send({ jsonrpc: '2.0', id: message.id, result: {} });
    } else if (['fs/createDirectory', 'fs/writeFile', 'fs/remove'].includes(message.method)) {
      this.send({ jsonrpc: '2.0', id: message.id, result: {} });
    }
  }
}

class AttachmentHistoryChild extends FakeChild {
  constructor(private readonly historicalItems: Record<string, any>[]) { super(); }
  protected override onMessage(message: Record<string, any>): void {
    if (message.method === 'thread/resume') this.send({ jsonrpc: '2.0', id: message.id, result: { thread: { id: 't1', cwd: '/Users/test/project', createdAt: 1, updatedAt: 2 } } });
    else if (message.method === 'thread/turns/list') this.send({ jsonrpc: '2.0', id: message.id, result: { data: [{ id: 'turn-history', status: 'completed' }], nextCursor: null } });
    else if (message.method === 'thread/items/list') this.send({ jsonrpc: '2.0', id: message.id, result: { data: this.historicalItems.map((item) => ({ item })), nextCursor: null } });
    else super.onMessage(message);
  }
}

class RejectFirstTurnStartChild extends FakeChild {
  private rejected = false;
  protected override onMessage(message: Record<string, any>): void {
    if (message.method === 'turn/start' && !this.rejected) {
      this.rejected = true;
      this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32001, message: 'temporary turn rejection' } });
      return;
    }
    super.onMessage(message);
  }
}

class RejectAttachmentFsChild extends FakeChild {
  protected override onMessage(message: Record<string, any>): void {
    if (message.method === 'fs/createDirectory') {
      this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    if (message.method === 'fs/remove') {
      this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    super.onMessage(message);
  }
}

class DelayedAttachmentDirectoryChild extends FakeChild {
  heldDirectoryRequest?: Record<string, any>;
  heldSteerRequest?: Record<string, any>;
  protected override onMessage(message: Record<string, any>): void {
    if (message.method === 'fs/createDirectory') { this.heldDirectoryRequest = message; return; }
    if (message.method === 'turn/steer') { this.heldSteerRequest = message; return; }
    super.onMessage(message);
  }
  finishDirectory(): void {
    assert.ok(this.heldDirectoryRequest);
    this.send({ jsonrpc: '2.0', id: this.heldDirectoryRequest.id, result: {} });
    this.heldDirectoryRequest = undefined;
  }
  rejectSteer(): void {
    assert.ok(this.heldSteerRequest);
    this.send({ jsonrpc: '2.0', id: this.heldSteerRequest.id, error: { code: -32001, message: 'explicit steer rejection' } });
    this.heldSteerRequest = undefined;
  }
}

class FourHeldTurnStartsChild extends FakeChild {
  private threadCount = 0;
  private turnCount = 0;
  heldTurns: Record<string, any>[] = [];
  protected override onMessage(message: Record<string, any>): void {
    if (message.method === 'thread/start') {
      const id = `t${++this.threadCount}`;
      this.send({ jsonrpc: '2.0', id: message.id, result: { thread: { id, cwd: '/Users/test/project', createdAt: 1, updatedAt: 2, status: { type: 'idle' } } } });
      return;
    }
    if (message.method === 'thread/resume') {
      this.send({ jsonrpc: '2.0', id: message.id, result: { thread: { id: message.params.threadId, cwd: '/Users/test/project', createdAt: 1, updatedAt: 2, status: { type: 'idle' } } } });
      return;
    }
    if (message.method === 'thread/turns/list') {
      this.send({ jsonrpc: '2.0', id: message.id, result: { data: [], nextCursor: null } });
      return;
    }
    if (message.method === 'turn/start') {
      this.turnCount += 1;
      if (this.turnCount <= 4) { this.heldTurns.push(message); return; }
      this.finishTurn(message);
      return;
    }
    super.onMessage(message);
  }
  finishTurn(message: Record<string, any>): void {
    const turnId = `turn-${this.turnCount}`;
    this.send({ jsonrpc: '2.0', id: message.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    this.send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: message.params.threadId, turn: { id: turnId } } });
  }
  finishHeldTurn(index: number): void {
    const message = this.heldTurns[index];
    assert.ok(message);
    const turnId = `turn-${index + 1}`;
    this.send({ jsonrpc: '2.0', id: message.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    this.send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: message.params.threadId, turn: { id: turnId } } });
  }
}

class ModelCatalogChild extends FakeChild {
  private turnCount = 0;
  protected override onMessage(message: Record<string, any>): void {
    if (message.method === 'model/list') {
      const secondPage = message.params.cursor === 'page-2';
      this.send({ jsonrpc: '2.0', id: message.id, result: secondPage ? {
        data: [{ id: 'model-three-id', model: 'model-three', displayName: 'Third model', supportedReasoningEfforts: [] }], nextCursor: null,
      } : {
        data: [
          { id: 'model-one-id', model: 'model-one', displayName: 'Model one', description: 'safe description', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }, { reasoningEffort: 'medium', description: 'Balanced' }, { reasoningEffort: 'high', description: 'Deep' }], serviceTiers: [{ id: 'priority', name: 'Fast', description: 'priority service' }, { id: 'ultra-fast', name: 'Ultra-fast', description: 'not Fast mode' }], inputModalities: ['text', 'image'] },
          { id: 'hidden-id', model: 'hidden-model', hidden: true },
          { id: 'duplicate-id', model: 'model-one', displayName: 'Duplicate must be ignored' },
          { id: 'bad\nmodel-id', model: 'invalid-model' },
        ], nextCursor: 'page-2',
      } });
      return;
    }
    if (message.method === 'turn/start') {
      const id = `catalog-turn-${++this.turnCount}`;
      this.send({ jsonrpc: '2.0', id: message.id, result: { turn: { id, status: 'inProgress' } } });
      this.send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: message.params.threadId, turn: { id } } });
      return;
    }
    super.onMessage(message);
  }
}

class RejectFirstPriorityChild extends ModelCatalogChild {
  private rejectedPriority = false;
  protected override onMessage(message: Record<string, any>): void {
    if (message.method === 'turn/start' && message.params.serviceTierForTurn === 'priority' && !this.rejectedPriority) {
      this.rejectedPriority = true;
      this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32001, message: 'temporary priority rejection' } });
      return;
    }
    super.onMessage(message);
  }
}

class SequencedTurnChild extends FakeChild {
  private sequence = 0;
  protected override onMessage(message: Record<string, any>): void {
    if (message.method === 'turn/start') {
      const id = `turn-${++this.sequence}`;
      this.send({ jsonrpc: '2.0', id: message.id, result: { turn: { id, status: 'inProgress' } } });
      this.send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 't1', turn: { id } } });
      return;
    }
    super.onMessage(message);
  }
}

async function until(assertion: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (assertion()) return;
    await delay(2);
  }
  assert.fail(message);
}

test('model catalog is paginated, filters hidden/duplicate/invalid entries, and applies model plus effort', async (t) => {
  const child = new ModelCatalogChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const { models } = await bridge.listModels();
  assert.deepEqual(models.map((model) => model.model), ['model-one', 'model-three']);
  assert.equal(models[0]?.supportedReasoningEfforts.length, 3);
  assert.deepEqual(models[0]?.serviceTiers, [{ id: 'priority', name: 'Fast', description: 'priority service' }, { id: 'ultra-fast', name: 'Ultra-fast', description: 'not Fast mode' }]);
  assert.deepEqual(models[0]?.inputModalities, ['text', 'image']);
  const listCalls = child.received.filter((message) => message.method === 'model/list');
  assert.deepEqual(listCalls.map((message) => message.params.cursor), [null, 'page-2']);
  assert.ok(listCalls.every((message) => message.params.includeHidden === false));

  const thread = await bridge.createThread(undefined, 'full-access', { model: 'model-one', effort: 'high' });
  assert.equal(thread.model, 'model-one');
  assert.equal(thread.effort, 'high');
  const threadStart = child.received.find((message) => message.method === 'thread/start');
  assert.equal(threadStart?.params.model, 'model-one');
  assert.equal(Object.hasOwn(threadStart?.params ?? {}, 'effort'), false, 'thread/start schema does not accept reasoning effort');
  await assert.rejects(bridge.sendMessage('t1', 'reject unsupported fast', undefined, [], { model: 'model-three', serviceTierForTurn: 'priority' }), (error: unknown) => (error as { statusCode?: number }).statusCode === 400);
  const complete = async (id: string) => {
    child.send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 't1', turn: { id, status: 'completed' } } });
    await delay(0);
    const threadEvent = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 't1');
    assert.ok(threadEvent?.type === 'thread');
    assert.equal(threadEvent.thread.activeTurnId, null, 'turn completion was not observed');
  };
  await bridge.sendMessage('t1', 'selected model turn');
  const turnStart = child.received.find((message) => message.method === 'turn/start');
  assert.deepEqual({ model: turnStart?.params.model, effort: turnStart?.params.effort }, { model: 'model-one', effort: 'high' });
  await complete('catalog-turn-1');
  await bridge.sendMessage('t1', 'fast turn', undefined, [], { serviceTierForTurn: 'priority' });
  assert.equal(child.received.filter((message) => message.method === 'turn/start').at(-1)?.params.serviceTierForTurn, 'priority');
  await complete('catalog-turn-2');
  await bridge.sendMessage('t1', 'standard turn', undefined, [], { model: 'model-one', serviceTierForTurn: 'default' });
  assert.equal(child.received.filter((message) => message.method === 'turn/start').at(-1)?.params.serviceTierForTurn, 'default');
  await complete('catalog-turn-3');
  await bridge.sendMessage('t1', 'switch to a model without effort options', undefined, [], { model: 'model-three' });
  const switched = child.received.filter((message) => message.method === 'turn/start').at(-1);
  assert.equal(switched?.params.model, 'model-three');
  assert.equal(Object.hasOwn(switched?.params ?? {}, 'effort'), false, 'the previous model effort does not reach a model without effort options');
  await complete('catalog-turn-4');
  await assert.rejects(bridge.createThread(undefined, 'full-access', { serviceTierForTurn: 'priority' }), (error: unknown) => (error as { statusCode?: number }).statusCode === 400);
  await assert.rejects(bridge.validateComposerSelection({ model: 'not-in-catalog' }), (error: unknown) => (error as { statusCode?: number }).statusCode === 400);
});

test('queued Fast choice is captured and reaches only a new turn/start', async (t) => {
  const child = new RejectFirstPriorityChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.listModels();
  await bridge.createThread();
  await bridge.sendMessage('t1', 'initial turn');
  const queued = bridge.enqueueMessage('t1', 'fast next turn', { mode: 'full-access', owner: 'owner-one', model: 'model-one', serviceTierForTurn: 'priority' });
  assert.equal(queued.serviceTierForTurn, 'priority');
  assert.equal(child.received.filter((message) => message.method === 'turn/start').length, 1, 'Fast remains queued while the initial turn runs');
  child.send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 't1', turn: { id: 'catalog-turn-1', status: 'completed' } } });
  await until(() => child.received.filter((message) => message.method === 'turn/start').length === 2, 'queued Fast item did not reach turn/start');
  await until(() => bridge.snapshotEvents().some((event) => event.type === 'thread' && event.threadId === 't1' && event.thread.queuedMessages?.[0]?.status === 'failed'), 'definitive Fast rejection did not preserve the queue item for retry');
  assert.equal(child.received.filter((message) => message.method === 'turn/start').at(-1)?.params.serviceTierForTurn, 'priority');
  bridge.retryQueuedMessage('t1', queued.id, 'owner-one');
  await until(() => child.received.filter((message) => message.method === 'turn/start').length === 3, 'explicit queue retry did not submit');
  assert.equal(child.received.filter((message) => message.method === 'turn/start').at(-1)?.params.serviceTierForTurn, 'priority', 'definitive retry preserves captured Fast setting');
  assert.equal(child.received.find((message) => message.method === 'thread/start')?.params.serviceTierForTurn, undefined, 'thread/start never receives the per-turn service tier');
});

test('queued messages send FIFO after completion and expose no bridge-only state', async (t) => {
  const child = new SequencedTurnChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.createThread();
  await bridge.sendMessage('t1', 'initial');
  const first = bridge.enqueueMessage('t1', 'first queued', { mode: 'full-access', owner: 'owner-one' });
  bridge.enqueueMessage('t1', 'second queued', { mode: 'full-access', owner: 'owner-one' });
  assert.deepEqual(Object.keys(first).sort(), ['createdAt', 'id', 'mode', 'status', 'text']);
  await assert.rejects(bridge.editQueuedMessage('t1', first.id, 'foreign edit', 'owner-two'), (error: unknown) => (error as { statusCode?: number }).statusCode === 404);
  await assert.rejects(bridge.steerQueuedMessage('t1', first.id, 'stale-turn', 'owner-one'), (error: unknown) => (error as { statusCode?: number }).statusCode === 409);
  assert.equal(child.received.some((message) => message.method === 'turn/steer'), false);

  const complete = (id: string) => child.send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 't1', turn: { id, status: 'completed' } } });
  complete('turn-1');
  await until(() => child.received.filter((message) => message.method === 'turn/start').length === 2, 'first queued item did not start after completion');
  let snapshot = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 't1');
  assert.ok(snapshot?.type === 'thread');
  assert.deepEqual(snapshot.thread.queuedMessages?.map((item) => item.text), ['second queued']);
  assert.equal(child.received.filter((message) => message.method === 'turn/start')[1]?.params.input[0]?.text, 'first queued');

  complete('turn-2');
  await until(() => child.received.filter((message) => message.method === 'turn/start').length === 3, 'second queued item did not start after first completion');
  assert.equal(child.received.filter((message) => message.method === 'turn/start')[2]?.params.input[0]?.text, 'second queued');
  complete('turn-3');
  await delay(8);
  assert.equal(child.received.filter((message) => message.method === 'turn/start').length, 3, 'completion must not cause duplicate or empty queue submissions');
  snapshot = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 't1');
  assert.ok(snapshot?.type === 'thread');
  assert.deepEqual(snapshot.thread.queuedMessages, []);
});

test('interrupted turns publish a retryable queue pause, and retry resubmits explicitly', async (t) => {
  const child = new SequencedTurnChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.createThread();
  await bridge.sendMessage('t1', 'initial');
  const queued = bridge.enqueueMessage('t1', 'retry me', { mode: 'full-access', owner: 'owner-one' });
  child.send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn-1', status: 'interrupted' } } });
  let snapshot = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 't1');
  assert.ok(snapshot?.type === 'thread');
  assert.equal(snapshot.thread.queuedMessages?.[0]?.status, 'failed', 'SSE snapshot reflects the pause rather than stale queued state');
  assert.match(snapshot.thread.queuedMessages?.[0]?.error ?? '', /interrupted/);
  await delay(5);
  assert.equal(child.received.filter((message) => message.method === 'turn/start').length, 1, 'interruption must not auto-send queued work');
  assert.throws(() => bridge.retryQueuedMessage('t1', queued.id, 'other-owner'), (error: unknown) => (error as { statusCode?: number }).statusCode === 404);
  const retried = bridge.retryQueuedMessage('t1', queued.id, 'owner-one');
  assert.equal(retried.status, 'queued');
  await until(() => child.received.filter((message) => message.method === 'turn/start').length === 2, 'explicit retry did not resubmit the item');
});

test('an ambiguous queued timeout cannot be edited or retried into a duplicate submission', async (t) => {
  class IgnoreTurnStartChild extends FakeChild {
    protected override onMessage(message: Record<string, any>): void {
      if (message.method === 'turn/start') return;
      super.onMessage(message);
    }
  }
  const child = new IgnoreTurnStartChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child, rpcTimeoutMs: 15 });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.createThread();
  const queued = bridge.enqueueMessage('t1', 'delivery may be ambiguous', { mode: 'full-access', owner: 'owner-one' });
  await until(() => child.received.filter((message) => message.method === 'turn/start').length === 1, 'queue item did not reach turn/start');
  await until(() => bridge.snapshotEvents().some((event) => event.type === 'thread' && event.threadId === 't1' && event.thread.queuedMessages?.[0]?.status === 'failed'), 'ambiguous timeout did not pause the queue');
  const snapshot = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 't1');
  assert.ok(snapshot?.type === 'thread');
  assert.equal(snapshot.thread.queuedMessages?.[0]?.retryable, false);
  await assert.rejects(bridge.editQueuedMessage('t1', queued.id, 'edited duplicate', 'owner-one'), (error: unknown) => (error as { statusCode?: number }).statusCode === 409);
  assert.throws(() => bridge.retryQueuedMessage('t1', queued.id, 'owner-one'), (error: unknown) => (error as { statusCode?: number }).statusCode === 409);
  assert.equal(child.received.filter((message) => message.method === 'turn/start').length, 1, 'uncertain delivery must never be resubmitted through edit or retry');
});

class TurnActionChild extends FakeChild {
  rejectAction = false;
  latestStatus = 'inProgress';
  heldHistory?: Record<string, any>;
  holdHistory = false;
  protected override onMessage(message: Record<string, any>): void {
    if (message.method === 'thread/turns/list') {
      if (this.holdHistory) { this.heldHistory = message; return; }
      this.send({ id: message.id, result: { data: [{ id: 'turn1', status: this.latestStatus }], nextCursor: null } });
    } else if (message.method === 'turn/steer' || message.method === 'turn/interrupt') {
      this.send(this.rejectAction ? { id: message.id, error: { code: -32000, message: 'private provider details' } }
        : { id: message.id, result: message.method === 'turn/steer' ? { turnId: 'turn1' } : {} });
    } else super.onMessage(message);
  }
}

test('steer keeps current turn settings even when the queued next-turn model differs, and rejection remains definitive', async (t) => {
  const child = new TurnActionChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.createThread();
  await bridge.sendMessage('t1', 'hello');
  const queued = bridge.enqueueMessage('t1', 'please focus here', { mode: 'full-access', owner: 'owner-one', model: 'next-model', effort: 'high', serviceTierForTurn: 'priority' });
  assert.deepEqual(await bridge.steerQueuedMessage('t1', queued.id, 'turn1', 'owner-one'), { turnId: 'turn1' });
  const rpc = child.received.find((item) => item.method === 'turn/steer')!;
  assert.equal(rpc.params.model, undefined);
  assert.equal(rpc.params.effort, undefined);
  assert.equal(rpc.params.serviceTierForTurn, undefined, 'steer never applies queued next-turn service tier');
  const snapshot = await bridge.getThread('t1');
  assert.equal(snapshot.messages.filter((message) => message.text === 'please focus here').length, 1);
  assert.deepEqual(snapshot.queuedMessages, []);

  child.rejectAction = true;
  const rejected = bridge.enqueueMessage('t1', 'rejected input', { mode: 'full-access', owner: 'owner-one' });
  await assert.rejects(bridge.steerQueuedMessage('t1', rejected.id, 'turn1', 'owner-one'), (error: any) => error.statusCode === 409 && !error.message.includes('private'));
  const failed = await bridge.getThread('t1');
  assert.equal(failed.messages.some((message) => message.text === 'rejected input'), false);
  assert.equal(failed.queuedMessages?.[0]?.retryable, true);
  await assert.rejects(bridge.interrupt('t1', 'turn1'), (error: any) => error.statusCode === 409 && /停止/.test(error.message));
});

test('explicit activity refresh recovers missed interrupt completion and pauses the queue without resume or resending', async (t) => {
  const child = new TurnActionChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.createThread();
  await bridge.sendMessage('t1', 'hello');
  bridge.enqueueMessage('t1', 'keep queued', { mode: 'full-access', owner: 'owner-one' });
  await bridge.interrupt('t1', 'turn1');
  child.latestStatus = 'interrupted';
  assert.equal((await bridge.getThread('t1')).activeTurnId, 'turn1', 'ordinary cached reads cannot recover the missing event');
  const refreshed = await bridge.getThread('t1', undefined, true);
  assert.equal(refreshed.activeTurnId, null);
  assert.equal(refreshed.queuedMessages?.[0]?.status, 'failed');
  assert.equal(refreshed.queuedMessages?.[0]?.retryable, true);
  await delay(0);
  assert.equal(child.received.filter((message) => message.method === 'turn/start').length, 1);
  assert.equal(child.received.filter((message) => message.method === 'thread/resume').length, 0);
  assert.equal(child.received.filter((message) => message.method === 'thread/turns/list').length, 1);
});

test('an older activity read cannot clear a newer active turn', async (t) => {
  const child = new TurnActionChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.createThread();
  await bridge.sendMessage('t1', 'hello');
  child.holdHistory = true;
  const refreshing = bridge.getThread('t1', undefined, true);
  await until(() => Boolean(child.heldHistory), 'missing activity read');
  child.send({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'turn-new' } } });
  child.send({ id: child.heldHistory!.id, result: { data: [{ id: 'turn1', status: 'interrupted' }], nextCursor: null } });
  assert.equal((await refreshing).activeTurnId, 'turn-new');
});

test('bridge applies explicit on-request policy, normalizes stream deltas, and emits exactly one user bubble', async () => {
  const child = new FakeChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  await bridge.connect();
  const thread = await bridge.createThread(undefined, 'on-request');
  assert.equal(thread.id, 't1');
  const threadStart = child.received.find((message) => message.method === 'thread/start');
  assert.equal(threadStart?.params.approvalPolicy, 'on-request');
  assert.equal(threadStart?.params.approvalsReviewer, 'user');
  assert.equal(threadStart?.params.sandbox, 'workspace-write');
  const result = await bridge.sendMessage('t1', 'hello', 'on-request');
  assert.equal(result.turnId, 'turn1');
  const turnStart = child.received.find((message) => message.method === 'turn/start');
  assert.ok(turnStart);
  assert.equal(turnStart.params.approvalPolicy, 'on-request');
  assert.equal(turnStart.params.approvalsReviewer, 'user');
  assert.deepEqual(turnStart.params.sandboxPolicy, { type: 'workspaceWrite' });
  child.send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 't1', turnId: 'turn1', itemId: 'a1', delta: '回答' } });
  child.send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn1', status: 'interrupted' } } });
  await delay(5);
  const final = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 't1');
  assert.ok(final && final.type === 'thread');
  assert.equal(final.thread.activeTurnId, null);
  assert.equal(final.thread.messages.filter((message) => message.role === 'user' && message.text === 'hello').length, 1);
  assert.equal(final.thread.messages.find((message) => message.id === 'a1')?.status, 'interrupted');
  await bridge.disconnect();
});

test('turn/start response arriving before native user item keeps one optimistic bubble', async (t) => {
  class ResponseBeforeItemsChild extends FakeChild {
    protected override onMessage(message: Record<string, any>): void {
      if (message.method === 'turn/start') {
        this.send({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'turn-race', status: 'inProgress' } } });
        this.send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 't1', turn: { id: 'turn-race' } } });
        return;
      }
      super.onMessage(message);
    }
  }
  const child = new ResponseBeforeItemsChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.createThread();
  await bridge.sendMessage('t1', 'race the app-server notification');
  const nativeUser = { id: 'user-turn-race', type: 'userMessage', content: [{ type: 'text', text: 'race the app-server notification' }] };
  child.send({ jsonrpc: '2.0', method: 'item/started', params: { threadId: 't1', turnId: 'turn-race', item: nativeUser } });
  child.send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 't1', turnId: 'turn-race', item: nativeUser } });
  const snapshot = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 't1');
  assert.ok(snapshot?.type === 'thread');
  assert.equal(snapshot.thread.messages.filter((message) => message.role === 'user' && message.text === 'race the app-server notification').length, 1);
  assert.equal(snapshot.thread.messages.some((message) => message.id === 'pending-user-turn-race'), false, 'native app-server item replaces the optimistic placeholder');
});

test('authenticated HTTP enforces permission enums before RPC and preserves a thread selection when message mode is omitted', async (t) => {
  const child = new FakeChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  const app = createApp({ config: config(), bridge, heartbeatMs: 500 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const send = (pathname: string, body: unknown) => fetch(new URL(pathname, base), {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const login = await fetch(new URL('/api/login', base), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }),
  });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  const connect = await fetch(new URL('/api/connect', base), { method: 'POST', headers: { cookie } });
  assert.equal(connect.status, 200);

  const invalidModes: unknown[] = ['admin', '', 1, null, {}, []];
  for (const mode of invalidModes) {
    const before = child.received.filter((message) => message.method === 'thread/start').length;
    const invalidCreate = await send('/api/threads', { mode });
    assert.equal(invalidCreate.status, 400, `create mode ${JSON.stringify(mode)} must be rejected`);
    assert.equal(child.received.filter((message) => message.method === 'thread/start').length, before, 'invalid mode must not reach Codex');
  }

  const omittedCreate = await send('/api/threads', {});
  assert.equal(omittedCreate.status, 201);
  const defaultCreateRequest = child.received.filter((message) => message.method === 'thread/start').at(-1)!;
  assert.deepEqual({ approvalPolicy: defaultCreateRequest.params.approvalPolicy, sandbox: defaultCreateRequest.params.sandbox }, {
    approvalPolicy: 'never', sandbox: 'danger-full-access',
  });

  const selectedCreate = await send('/api/threads', { mode: 'on-request' });
  assert.equal(selectedCreate.status, 201);
  const onRequestCreateRequest = child.received.filter((message) => message.method === 'thread/start').at(-1)!;
  assert.deepEqual({ approvalPolicy: onRequestCreateRequest.params.approvalPolicy, approvalsReviewer: onRequestCreateRequest.params.approvalsReviewer, sandbox: onRequestCreateRequest.params.sandbox }, {
    approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write',
  });

  for (const mode of invalidModes) {
    const before = child.received.filter((message) => message.method === 'turn/start').length;
    const invalidMessage = await send('/api/threads/t1/messages', { text: 'must not start', mode });
    assert.equal(invalidMessage.status, 400, `message mode ${JSON.stringify(mode)} must be rejected`);
    assert.equal(child.received.filter((message) => message.method === 'turn/start').length, before, 'invalid mode must not reach Codex');
  }

  const beforeInvalidResume = child.received.filter((message) => message.method === 'thread/resume').length;
  const invalidUnloadedMessage = await send('/api/threads/not-loaded/messages', { text: 'must reject before resume', mode: 'invalid' });
  assert.equal(invalidUnloadedMessage.status, 400);
  assert.equal(child.received.filter((message) => message.method === 'thread/resume').length, beforeInvalidResume, 'invalid message fields must be rejected before loading a thread');
  const invalidQueueBody = await send('/api/threads/not-loaded/queue', { text: '', mode: 'full-access', attachmentIds: 'not-an-array' });
  assert.equal(invalidQueueBody.status, 400);
  assert.equal(child.received.filter((message) => message.method === 'thread/resume').length, beforeInvalidResume, 'malformed queue input must be rejected before loading a thread');

  const omittedMessage = await send('/api/threads/t1/messages', { text: 'inherits explicit thread selection' });
  assert.equal(omittedMessage.status, 202);
  const onRequestTurn = child.received.filter((message) => message.method === 'turn/start').at(-1)!;
  assert.deepEqual({ approvalPolicy: onRequestTurn.params.approvalPolicy, approvalsReviewer: onRequestTurn.params.approvalsReviewer, sandboxPolicy: onRequestTurn.params.sandboxPolicy }, {
    approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'workspaceWrite' },
  });

  child.send({ jsonrpc: '2.0', id: 'unexpected-approval', method: 'item/commandExecution/requestApproval', params: {
    threadId: 't1', turnId: 'turn1', itemId: 'command-1', command: 'printf safe-check', cwd: '/Users/test/project',
  } });
  await delay(5);
  assert.equal(child.received.some((message) => message.id === 'unexpected-approval'), false, 'even an unexpected approval is never auto-accepted');
  const pendingSnapshot = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 't1');
  assert.ok(pendingSnapshot?.type === 'thread' && pendingSnapshot.thread.approvals.length === 1, 'unexpected approval remains visible for one-time user action');

  const beforeBusySwitch = child.received.filter((message) => message.method === 'turn/start').length;
  const busySwitch = await send('/api/threads/t1/messages', { text: 'cannot elevate an active turn', mode: 'full-access' });
  assert.equal(busySwitch.status, 409);
  assert.equal(child.received.filter((message) => message.method === 'turn/start').length, beforeBusySwitch, 'active turns cannot switch policy');

  for (const query of ['unknown', '', 'full-access&mode=on-request']) {
    const invalidGet = await fetch(new URL(`/api/threads/t1?mode=${query}`, base), { headers: { cookie } });
    assert.equal(invalidGet.status, 400, `invalid resume mode query ${query} must be rejected before RPC`);
  }
});

test('sidebar status endpoint is authenticated, accepts at most eight ids, and only performs read-only discovery', async (t) => {
  class SidebarStatusChild extends FakeChild {
    protected override onMessage(message: Record<string, any>): void {
      if (message.id === undefined) return;
      if (message.method === 'thread/read') this.send({ jsonrpc: '2.0', id: message.id, result: { thread: {
        id: message.params.threadId, cwd: '/Users/test/project', status: { type: 'active' },
      } } });
      else if (message.method === 'thread/turns/list') this.send({ jsonrpc: '2.0', id: message.id, result: { data: [], nextCursor: null } });
      else super.onMessage(message);
    }
  }
  const child = new SidebarStatusChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  const app = createApp({ config: config(), bridge, heartbeatMs: 60_000 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const unauthenticated = await fetch(new URL('/api/threads/status?id=unselected', base));
  assert.equal(unauthenticated.status, 401);
  assert.equal(child.received.some((message) => message.method === 'thread/read'), false, 'unauthenticated discovery never reaches Codex');

  const login = await fetch(new URL('/api/login', base), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }),
  });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  await fetch(new URL('/api/connect', base), { method: 'POST', headers: { cookie } });

  const url = new URL('/api/threads/status', base);
  url.searchParams.append('id', 'unselected');
  url.searchParams.append('id', 'another-unselected');
  const response = await fetch(url, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { statuses: [
    { id: 'unselected', activity: 'running' }, { id: 'another-unselected', activity: 'running' },
  ] });
  assert.equal(child.received.some((message) => message.method === 'thread/resume' || message.method === 'turn/start'), false);
  assert.equal(child.received.filter((message) => message.method === 'thread/read').every((message) => message.params.includeTurns === false), true);

  const before = child.received.filter((message) => message.method === 'thread/read').length;
  const tooMany = new URL('/api/threads/status', base);
  for (let index = 0; index < 9; index++) tooMany.searchParams.append('id', `thread-${index}`);
  assert.equal((await fetch(tooMany, { headers: { cookie } })).status, 400);
  const unsupportedQuery = await fetch(new URL('/api/threads/status?id=x&cursor=y', base), { headers: { cookie } });
  assert.equal(unsupportedQuery.status, 400);
  assert.equal(child.received.filter((message) => message.method === 'thread/read').length, before, 'invalid batches are rejected before RPC');
});

test('a history permission refresh cannot race and change policy while turn/start is pending', async (t) => {
  class DelayedTurnChild extends FakeChild {
    protected override onMessage(message: Record<string, any>): void {
      if (message.method === 'turn/start') return;
      super.onMessage(message);
    }
  }
  const child = new DelayedTurnChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.createThread(undefined, 'on-request');
  const submitted = bridge.sendMessage('t1', 'pending task', 'on-request');
  await delay(5);
  const turnStart = child.received.find((message) => message.method === 'turn/start');
  assert.ok(turnStart, 'the send reached turn/start and is awaiting its response');
  assert.equal(turnStart.params.approvalPolicy, 'on-request');

  await assert.rejects(bridge.getThread('t1', 'full-access'), (error: unknown) =>
    (error as { statusCode?: number }).statusCode === 409,
  );
  assert.equal(child.received.some((message) => message.method === 'thread/resume'), false, 'mode refresh is rejected before resume RPC');

  child.send({ jsonrpc: '2.0', id: turnStart.id, result: { turn: { id: 'slow-turn', status: 'inProgress' } } });
  assert.deepEqual(await submitted, { turnId: 'slow-turn' });
  const snapshot = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 't1');
  assert.ok(snapshot?.type === 'thread');
  assert.equal(snapshot.thread.permissionMode, 'on-request');
});

test('concurrent authenticated history GETs share one complete resume and hydration', async (t) => {
  class HeldHistoryChild extends FakeChild {
    heldTurns?: Record<string, any>;
    protected override onMessage(message: Record<string, any>): void {
      if (message.method === 'thread/resume') {
        this.send({ jsonrpc: '2.0', id: message.id, result: { thread: { id: message.params.threadId, cwd: '/Users/test/project', status: { type: 'idle' } } } });
      } else if (message.method === 'thread/turns/list') this.heldTurns = message;
      else if (message.method === 'thread/items/list') {
        this.send({ jsonrpc: '2.0', id: message.id, result: { data: [{ item: { id: 'http-history-item', type: 'agentMessage', text: 'hydrated once' } }], nextCursor: null } });
      } else super.onMessage(message);
    }
  }
  const child = new HeldHistoryChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  await bridge.connect();
  const app = createApp({ config: config(), bridge, heartbeatMs: 500 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await bridge.disconnect(); });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;

  let acceptedHistoryGets = 0;
  app.server.on('request', (request) => { if (request.url?.startsWith('/api/threads/http-history?')) acceptedHistoryGets += 1; });
  const first = fetch(`${base}/api/threads/http-history?mode=full-access`, { headers: { cookie } });
  await until(() => Boolean(child.heldTurns), 'shared history hydration did not reach turns/list');
  const second = fetch(`${base}/api/threads/http-history?mode=on-request`, { headers: { cookie } });
  await until(() => acceptedHistoryGets === 2, 'both authenticated history GETs did not reach the route');
  assert.equal(child.received.filter((message) => message.method === 'thread/resume').length, 1);
  assert.equal(child.received.filter((message) => message.method === 'thread/turns/list').length, 1);

  child.send({ jsonrpc: '2.0', id: child.heldTurns!.id, result: { data: [{ id: 'http-history-turn', status: 'completed' }], nextCursor: null } });
  const [firstResponse, secondResponse] = await Promise.all([first, second]);
  assert.equal(firstResponse.status, 200);
  assert.equal(secondResponse.status, 200);
  const [firstThread, secondThread] = await Promise.all([
    firstResponse.json() as Promise<{ permissionMode: string; messages: { text: string }[] }>,
    secondResponse.json() as Promise<{ permissionMode: string; messages: { text: string }[] }>,
  ]);
  assert.equal(firstThread.messages[0]?.text, 'hydrated once');
  assert.equal(secondThread.messages[0]?.text, 'hydrated once');
  assert.equal(firstThread.permissionMode, 'full-access');
  assert.equal(secondThread.permissionMode, 'full-access', 'the second requested mode cannot replace the canonical first-load mode');
  assert.equal(child.received.filter((message) => message.method === 'thread/items/list').length, 1);
});

test('HTTP auth, CSRF, static traversal, and untrusted-origin checks happen before bridge actions', async (t) => {
  const bridge = new CodexBridge(config());
  const app = createApp({ config: config(), bridge, loginMaxAttempts: 2, heartbeatMs: 500 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const get = (path: string, init?: RequestInit) => fetch(new URL(path, base), init);
  const forgedPortalHeaders = {
    authorization: `Bearer ${TOKEN}`,
    'x-portal-user-id': '00000000-0000-4000-8000-000000000001',
    'x-auth-request-user': 'admin',
  };
  assert.deepEqual(await (await get('/api/session', { headers: forgedPortalHeaders })).json(), { authenticated: false, requiresToken: true });
  assert.equal((await get('/api/status', { headers: forgedPortalHeaders })).status, 401, 'caller-supplied bearer and portal identity headers are not a session');
  assert.equal((await get('/api/events', { headers: forgedPortalHeaders })).status, 401, 'the protected event stream uses the same cookie session boundary');
  const login = await get('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  assert.match(login.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
  const csrf = await get('/api/connect', { method: 'POST', headers: { cookie, origin: 'https://evil.invalid' } });
  assert.equal(csrf.status, 403);
  assert.equal(bridge.getStatus().state, 'disconnected');
  const protectedThread = await get('/api/threads', { headers: { cookie } });
  assert.equal(protectedThread.status, 503, 'authorized API still reports offline bridge safely');
  assert.equal((await get('/api/no-such-route', { headers: { cookie } })).status, 404, 'unknown API routes never fall through to static files');
  assert.equal((await get('/.env.example', { headers: { cookie } })).status, 404, 'dotfiles are never exposed or treated as SPA navigations');
  assert.equal((await get('/api/%2e%2e/.env.example', { headers: { cookie } })).status, 404, 'normalized traversal does not fall through to the SPA');
  const logout = await get('/api/logout', { method: 'POST', headers: { cookie } });
  assert.equal(logout.status, 200);
  assert.equal((await get('/api/status', { headers: { cookie } })).status, 401);
});

test('HTTP auth accepts the configured short token only and rejects incorrect login tokens', async (t) => {
  const shortConfig = config({ WEB_AUTH_TOKEN: '1277', ALLOW_SHORT_AUTH_TOKEN: '1' });
  const bridge = new CodexBridge(shortConfig);
  const app = createApp({ config: shortConfig, bridge, loginMaxAttempts: 2, heartbeatMs: 500 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const login = (token: string) => fetch(new URL('/api/login', base), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
  });
  assert.equal((await login('wrong')).status, 401);
  const accepted = await login('1277');
  assert.equal(accepted.status, 200);
  assert.match(accepted.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
});

test('authenticated attachments are session-bound, signature-checked, staged through app-server, and retained remotely', async (t) => {
  const child = new FakeChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  await bridge.connect();
  await bridge.createThread();
  const app = createApp({ config: config(), bridge, heartbeatMs: 500 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const login = async () => {
    const response = await fetch(new URL('/api/login', base), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }),
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';', 1)[0]!;
  };
  const cookie = await login();
  const upload = async (session: string, name: string, mimeType: string, bytes: Buffer) => fetch(new URL('/api/attachments', base), {
    method: 'POST', headers: { cookie: session, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name), 'x-file-type': mimeType }, body: new Blob([new Uint8Array(bytes)]),
  });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const uploadedResponse = await upload(cookie, 'diagram.png', 'image/png', png);
  assert.equal(uploadedResponse.status, 201);
  const attachment = await uploadedResponse.json() as { id: string; kind: string; mimeType: string };
  assert.equal(attachment.kind, 'image');
  assert.equal(attachment.mimeType, 'image/png');
  const fileResponse = await upload(cookie, 'notes.txt', 'text/plain', Buffer.from('plain-text bytes'));
  assert.equal(fileResponse.status, 201);
  const fileAttachment = await fileResponse.json() as { id: string; kind: string };
  assert.equal(fileAttachment.kind, 'file');

  const badImage = await upload(cookie, 'fake.png', 'image/png', Buffer.from('not png'));
  assert.equal(badImage.status, 415);

  const sent = await fetch(new URL('/api/threads/t1/messages', base), {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ text: '', attachmentIds: [attachment.id, fileAttachment.id] }),
  });
  assert.equal(sent.status, 202);
  const turn = child.received.find((message) => message.method === 'turn/start');
  assert.ok(turn);
  const imageInput = turn.params.input.find((part: Record<string, unknown>) => part.type === 'localImage');
  assert.ok(imageInput);
  assert.match(String(imageInput.path), /^\/tmp\/mac-chat-attachments-[a-f0-9]{48}\//);
  const fileInput = turn.params.input.find((part: Record<string, unknown>) => part.type === 'text' && String(part.text).includes('notes.txt'));
  assert.ok(fileInput);
  assert.match(String(fileInput.text), /Read it from \/tmp\/mac-chat-attachments-[a-f0-9]{48}\//);
  const directory = child.received.find((message) => message.method === 'fs/createDirectory');
  const writes = child.received.filter((message) => message.method === 'fs/writeFile');
  const write = writes.find((message) => message.params.path.endsWith(`/${attachment.id}`));
  assert.ok(directory && write);
  assert.equal(write.params.path, `${directory.params.path}/${attachment.id}`);
  assert.equal(Buffer.from(write.params.dataBase64, 'base64').toString('hex'), png.toString('hex'));
  assert.equal(writes.length, 2);
  assert.equal(child.received.some((message) => message.method === 'command/exec'), false, 'attachment staging does not use shell execution');
  assert.equal(child.received.some((message) => message.method === 'fs/remove'), false, 'successfully sent files stay available to later turns');
  const snapshot = bridge.snapshotEvents().find((event) => event.type === 'thread');
  assert.ok(snapshot?.type === 'thread');
  assert.deepEqual(snapshot.thread.messages.find((message) => message.role === 'user')?.attachments?.map((entry) => entry.id), [attachment.id, fileAttachment.id]);

  const staleSend = await fetch(new URL('/api/threads/t1/messages', base), {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'retry', attachmentIds: [attachment.id] }),
  });
  assert.equal(staleSend.status, 404, 'successful send consumes the session staging ID');

  const pending = await upload(cookie, 'pending.txt', 'text/plain', Buffer.from('pending'));
  assert.equal(pending.status, 201);
  const pendingAttachment = await pending.json() as { id: string };
  await fetch(new URL('/api/logout', base), { method: 'POST', headers: { cookie } });
  const otherCookie = await login();
  const foreignSend = await fetch(new URL('/api/threads/t1/messages', base), {
    method: 'POST', headers: { cookie: otherCookie, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'no', attachmentIds: [pendingAttachment.id] }),
  });
  assert.equal(foreignSend.status, 404, 'attachment IDs cannot cross login sessions');
});

test('logout during steer staging cancels submission and releases the reserved attachment', async (t) => {
  const child = new DelayedAttachmentDirectoryChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  await bridge.connect();
  await bridge.createThread();
  await bridge.sendMessage('t1', 'active turn');
  const app = createApp({ config: config(), bridge, heartbeatMs: 500 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const login = async () => {
    const response = await fetch(new URL('/api/login', base), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';', 1)[0]!;
  };
  const cookie = await login();
  const upload = await fetch(new URL('/api/attachments', base), {
    method: 'POST', headers: { cookie, 'content-type': 'application/octet-stream', 'x-file-name': 'steer.txt', 'x-file-type': 'text/plain' }, body: new Blob(['steer attachment']),
  });
  assert.equal(upload.status, 201);
  const attachment = await upload.json() as { id: string };
  const queued = await fetch(new URL('/api/threads/t1/queue', base), {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'steer me', mode: 'full-access', attachmentIds: [attachment.id] }),
  });
  assert.equal(queued.status, 202);
  const { queuedMessage } = await queued.json() as { queuedMessage: { id: string } };
  const steering = fetch(new URL(`/api/threads/t1/queue/${queuedMessage.id}/steer`, base), {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ expectedTurnId: 'turn1' }),
  });
  await until(() => Boolean(child.heldDirectoryRequest), 'steer did not pause while staging its attachment');
  const logout = await fetch(new URL('/api/logout', base), { method: 'POST', headers: { cookie } });
  assert.equal(logout.status, 200);
  child.finishDirectory();
  const steerResponse = await steering;
  assert.equal(steerResponse.status, 401, 'owner logout is observed before turn/steer submission');
  assert.equal(child.received.some((message) => message.method === 'turn/steer'), false);
  const snapshot = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 't1');
  assert.ok(snapshot?.type === 'thread');
  assert.deepEqual(snapshot.thread.queuedMessages, []);
  assert.equal(snapshot.thread.messages.some((message) => message.text === 'steer me'), false, 'canceled optimistic message is removed');
  const otherCookie = await login();
  const stale = await fetch(new URL('/api/threads/t1/messages', base), {
    method: 'POST', headers: { cookie: otherCookie, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'reuse must fail', attachmentIds: [attachment.id] }),
  });
  assert.equal(stale.status, 404, 'logout cleanup removes the released staged attachment');

  const secondCookie = await login();
  const secondUpload = await fetch(new URL('/api/attachments', base), {
    method: 'POST', headers: { cookie: secondCookie, 'content-type': 'application/octet-stream', 'x-file-name': 'submitted.txt', 'x-file-type': 'text/plain' }, body: new Blob(['submitted steer attachment']),
  });
  assert.equal(secondUpload.status, 201);
  const secondAttachment = await secondUpload.json() as { id: string };
  const secondQueuedResponse = await fetch(new URL('/api/threads/t1/queue', base), {
    method: 'POST', headers: { cookie: secondCookie, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'submitted steer', mode: 'full-access', attachmentIds: [secondAttachment.id] }),
  });
  assert.equal(secondQueuedResponse.status, 202);
  const { queuedMessage: secondQueued } = await secondQueuedResponse.json() as { queuedMessage: { id: string } };
  const submittedSteer = fetch(new URL(`/api/threads/t1/queue/${secondQueued.id}/steer`, base), {
    method: 'POST', headers: { cookie: secondCookie, 'content-type': 'application/json' }, body: JSON.stringify({ expectedTurnId: 'turn1' }),
  });
  await until(() => Boolean(child.heldDirectoryRequest), 'second steer did not begin staging');
  child.finishDirectory();
  await until(() => Boolean(child.heldSteerRequest), 'steer RPC was not submitted');
  const secondLogout = await fetch(new URL('/api/logout', base), { method: 'POST', headers: { cookie: secondCookie } });
  assert.equal(secondLogout.status, 200);
  child.rejectSteer();
  assert.equal((await submittedSteer).status, 500, 'an explicit app-server rejection remains visible to the request');
  const afterRejectedLogout = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 't1');
  assert.ok(afterRejectedLogout?.type === 'thread');
  assert.deepEqual(afterRejectedLogout.thread.queuedMessages, [], 'logout settles even a submitted steer that receives an explicit RPC rejection');
  const thirdCookie = await login();
  const rejectedAttachment = await fetch(new URL('/api/threads/t1/messages', base), {
    method: 'POST', headers: { cookie: thirdCookie, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'must not reuse rejected ID', attachmentIds: [secondAttachment.id] }),
  });
  assert.equal(rejectedAttachment.status, 404, 'logout plus definitive rejection deletes the attachment reservation');
});

test('ordinary attachment send release wakes an attachment queue blocked by the concurrency gate', async (t) => {
  const child = new FourHeldTurnStartsChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  await bridge.connect();
  const threads = await Promise.all(Array.from({ length: 5 }, () => bridge.createThread()));
  const app = createApp({ config: config(), bridge, heartbeatMs: 500 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(new URL('/api/login', base), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  const upload = async (name: string) => {
    const response = await fetch(new URL('/api/attachments', base), {
      method: 'POST', headers: { cookie, 'content-type': 'application/octet-stream', 'x-file-name': name, 'x-file-type': 'text/plain' }, body: new Blob([name]),
    });
    assert.equal(response.status, 201);
    return await response.json() as { id: string };
  };
  const attachments = [] as { id: string }[];
  for (let index = 0; index < 5; index++) attachments.push(await upload(`gate-${index}.txt`));
  const direct = threads.slice(0, 4).map((thread, index) => fetch(new URL(`/api/threads/${thread.id}/messages`, base), {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ text: `direct ${index}`, attachmentIds: [attachments[index]!.id] }),
  }));
  await until(() => child.heldTurns.length === 4, 'four direct attachment sends did not occupy the send slots');
  const queuedResponse = await fetch(new URL(`/api/threads/${threads[4]!.id}/queue`, base), {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'queued after release', mode: 'full-access', attachmentIds: [attachments[4]!.id] }),
  });
  assert.equal(queuedResponse.status, 202);
  await until(() => {
    const event = bridge.snapshotEvents().find((entry) => entry.type === 'thread' && entry.threadId === threads[4]!.id);
    return event?.type === 'thread' && event.thread.queuedMessages?.[0]?.status === 'queued';
  }, 'queue item did not remain queued while all attachment slots were occupied');
  assert.equal(child.received.filter((message) => message.method === 'turn/start').length, 4);

  const releasedThreadId = threads[0]!.id;
  const releasedHeldIndex = child.heldTurns.findIndex((message) => message.params.threadId === releasedThreadId);
  assert.notEqual(releasedHeldIndex, -1, 'the first direct send must have a held turn start');
  child.finishHeldTurn(releasedHeldIndex);
  const releasedSend = await direct[0];
  assert.equal(releasedSend.status, 202);
  await until(() => child.received.some((message) => message.method === 'turn/start' && message.params.threadId === threads[4]!.id), 'queue did not start after an ordinary send released an attachment slot');

  for (let index = 0; index < 4; index++) {
    if (index !== releasedHeldIndex) child.finishHeldTurn(index);
  }
  const remaining = await Promise.all(direct.slice(1));
  assert.ok(remaining.every((response) => response.status === 202));
});

test('attachment store reserves concurrent quota and defers expiry/logout cleanup for in-flight sends', async (t) => {
  const store = new AttachmentStore(1);
  t.after(() => store.close());
  const put = (owner: string, bytes = Buffer.from('x')) => store.put(owner, {
    name: 'x.txt', size: bytes.byteLength, mimeType: 'text/plain', kind: 'file',
  }, bytes);
  const results = await Promise.allSettled(Array.from({ length: 11 }, () => put('quota-owner')));
  assert.equal(results.filter((entry) => entry.status === 'fulfilled').length, 10);
  const rejected = results.find((entry) => entry.status === 'rejected') as PromiseRejectedResult;
  assert.equal((rejected.reason as { statusCode?: number }).statusCode, 429);

  const attachment = await put('active-owner', Buffer.from('keep until send ends'));
  const reserved = store.reserve('active-owner', [attachment.id]);
  const localPath = reserved[0]!.localPath;
  await delay(3);
  await store.prune();
  await store.removeOwner('active-owner');
  await access(localPath);
  await store.release('active-owner', [attachment.id]);
  await assert.rejects(access(localPath));
});

test('failed app-server staging rejects safely, and definitive turn/start failure releases IDs for retry', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'mac-chat-attachment-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const localPath = path.join(temp, 'attachment');
  const bytes = Buffer.from('retry me');
  await writeFile(localPath, bytes);
  const attachment = { id: 'f'.repeat(32), name: 'retry.txt', size: bytes.byteLength, mimeType: 'text/plain', kind: 'file' as const, localPath };
  const unsupportedChild = new RejectAttachmentFsChild();
  const unsupported = new CodexBridge(config(), { childFactory: () => unsupportedChild });
  t.after(() => unsupported.disconnect());
  await unsupported.connect();
  await unsupported.createThread();
  await assert.rejects(unsupported.sendMessage('t1', '', undefined, [attachment]), (error: unknown) => {
    assert.equal((error as { statusCode?: number }).statusCode, 422);
    assert.match((error as Error).message, /不支持安全附件传输/);
    return true;
  });
  assert.equal(unsupportedChild.received.some((message) => message.method === 'command/exec'), false);
  assert.equal(unsupportedChild.received.some((message) => message.method === 'turn/start'), false);

  const retryChild = new RejectFirstTurnStartChild();
  const retryBridge = new CodexBridge(config(), { childFactory: () => retryChild });
  t.after(() => retryBridge.disconnect());
  await retryBridge.connect();
  await retryBridge.createThread();
  await assert.rejects(retryBridge.sendMessage('t1', '', undefined, [attachment]), /temporary turn rejection/);
  const secondAttempt = await retryBridge.sendMessage('t1', '', undefined, [attachment]);
  assert.equal(secondAttempt.turnId, 'turn1');
  assert.equal(retryChild.received.filter((message) => message.method === 'turn/start').length, 2);
  assert.equal(retryChild.received.filter((message) => message.method === 'fs/writeFile').length, 2);
  assert.equal(retryChild.received.filter((message) => message.method === 'fs/remove').length, 1, 'only the definitively rejected first staging directory is removed');
});

test('history restores bounded attachment chips, falls back for local images, and preserves invalid metadata text', async (t) => {
  const imageId = 'b'.repeat(32);
  const fileId = 'c'.repeat(32);
  const directory = `/tmp/mac-chat-attachments-${'a'.repeat(48)}`;
  const makeMarker = (value: Record<string, unknown>) => `[mac-chat-attachment:${Buffer.from(JSON.stringify(value)).toString('base64url')}]`;
  const image = { id: imageId, name: '画面.png', size: 321, mimeType: 'image/png', kind: 'image', path: `${directory}/${imageId}` };
  const file = { id: fileId, name: '配置.txt', size: 654, mimeType: 'text/plain', kind: 'file', path: `${directory}/${fileId}` };
  const extras = Array.from({ length: 4 }, (_, index) => {
    const id = String.fromCharCode(102 + index).repeat(32);
    return { id, name: `extra-${index}.txt`, size: 10, mimeType: 'text/plain', kind: 'file', path: `${directory}/${id}` };
  });
  const oversized = { id: 'd'.repeat(32), name: '伪造.txt', size: MAX_ATTACHMENT_BYTES + 1, mimeType: 'text/plain', kind: 'file', path: `${directory}/${'d'.repeat(32)}` };
  const child = new AttachmentHistoryChild([{
    id: 'history-user', type: 'userMessage', content: [
      { type: 'text', text: '请查看' }, { type: 'localImage', path: image.path },
      { type: 'text', text: `Attached image: ${JSON.stringify(image.name)}. The file is available at ${image.path}.\n${makeMarker(image)}` },
      { type: 'text', text: `Attached file: ${JSON.stringify(file.name)}. Read it from ${file.path}.\n${makeMarker(file)}` },
      ...extras.map((extra) => ({ type: 'text', text: `Attached file: ${JSON.stringify(extra.name)}. Read it from ${extra.path}.\n${makeMarker(extra)}` })),
      { type: 'text', text: `malicious ${makeMarker(oversized)}` },
      { type: 'localImage', path: `${directory}/${'e'.repeat(32)}` },
    ],
  }, { id: 'history-image-only', type: 'userMessage', content: [{ type: 'localImage', path: '/tmp/legacy-image.png' }] }]);
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const thread = await bridge.getThread('t1');
  const message = thread.messages.find((entry) => entry.id === 'history-user');
  assert.ok(message);
  assert.ok(message.text.includes(`malicious ${makeMarker(oversized)}`), 'oversized metadata remains visible user text');
  assert.ok(message.text.includes(makeMarker(extras[3]!)), 'metadata beyond the per-message attachment cap is not stripped');
  assert.deepEqual(message.attachments, [
    { id: imageId, name: '画面.png', size: 321, mimeType: 'image/png', kind: 'image' },
    { id: fileId, name: '配置.txt', size: 654, mimeType: 'text/plain', kind: 'file' },
    ...extras.slice(0, 3).map(({ id, name, size, mimeType, kind }) => ({ id, name, size, mimeType, kind })),
  ]);
  const fallback = thread.messages.find((entry) => entry.id === 'history-image-only');
  assert.deepEqual(fallback?.attachments, [{ id: 'history-image-history-image-only-1', name: '图片附件', size: 0, mimeType: 'image/*', kind: 'image' }]);
});

test('bridge preserves long streamed and completed replies and visibly bounds oversized text', async (t) => {
  const child = new FakeChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.createThread();
  await bridge.sendMessage('t1', 'hello');
  const read = () => {
    const event = bridge.snapshotEvents().find((entry) => entry.type === 'thread');
    assert.ok(event?.type === 'thread');
    return event.thread;
  };
  const sendItem = (method: string, data: Record<string, unknown>) => child.send({
    jsonrpc: '2.0', method, params: { threadId: 't1', turnId: 'turn1', ...data },
  });
  const longReply = '自然语言回答🌙'.repeat(3000);
  sendItem('item/agentMessage/delta', { itemId: 'long', delta: longReply.slice(0, 10000) });
  sendItem('item/agentMessage/delta', { itemId: 'long', delta: longReply.slice(10000) });
  await delay(5);
  assert.equal(read().messages.find((message) => message.id === 'long')?.text, longReply);
  sendItem('item/completed', { item: { type: 'agentMessage', id: 'long', text: longReply } });
  await delay(5);
  assert.equal(read().messages.find((message) => message.id === 'long')?.text, longReply);
  const hugeReply = '中文🌙'.repeat(MAX_MESSAGE_CHARS);
  sendItem('item/agentMessage/delta', { itemId: 'huge', delta: hugeReply });
  sendItem('item/agentMessage/delta', { itemId: 'huge', delta: '后续不能淹没截断提示' });
  sendItem('item/completed', { item: { type: 'agentMessage', id: 'huge', text: hugeReply } });
  await delay(5);
  const bounded = read();
  const text = bounded.messages.find((message) => message.id === 'huge')!.text;
  assert.ok(text.length <= MAX_MESSAGE_CHARS);
  assert.ok(text.endsWith(TEXT_TRUNCATION_NOTICE));
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= MAX_THREAD_BYTES);
});

test('bridge loads the latest bounded history in chronological order instead of rejecting old conversations', async (t) => {
  class HistoryChild extends FakeChild {
    protected override onMessage(message: Record<string, any>): void {
      if (message.method === 'thread/resume') {
        this.send({ jsonrpc: '2.0', id: message.id, result: { thread: { id: 'history', cwd: '/Users/test/project', status: { type: 'idle' } } } });
      } else if (message.method === 'thread/turns/list') {
        const offset = Number(message.params.cursor ?? 0);
        const turns = Array.from({ length: 250 }, (_, i) => ({ id: `turn-${i}`, status: 'completed' }));
        const sorted = message.params.sortDirection === 'desc' ? turns.reverse() : turns;
        const limit = message.params.limit;
        this.send({ jsonrpc: '2.0', id: message.id, result: { data: sorted.slice(offset, offset + limit), nextCursor: offset + limit < sorted.length ? String(offset + limit) : null } });
      } else if (message.method === 'thread/items/list') {
        const turnIndex = Number(String(message.params.turnId).slice('turn-'.length));
        const items = [
          { type: 'agentMessage', id: `a-${turnIndex}`, text: `回答 ${turnIndex}` },
          { type: 'userMessage', id: `u-${turnIndex}`, content: [{ type: 'text', text: `问题 ${turnIndex}` }] },
        ];
        const offset = Number(message.params.cursor ?? 0);
        const limit = message.params.limit;
        this.send({ jsonrpc: '2.0', id: message.id, result: { data: items.slice(offset, offset + limit).map((item) => ({ turnId: message.params.turnId, item })), nextCursor: offset + limit < items.length ? String(offset + limit) : null } });
      } else super.onMessage(message);
    }
  }
  const child = new HistoryChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const history = await bridge.getThread('history');
  assert.equal(history.activeTurnId, null);
  assert.ok(history.messages.length <= 200);
  assert.ok(history.messages.some((message) => message.id === HISTORY_NOTICE_ID));
  assert.equal(history.messages.at(-1)?.id, 'a-249');
  assert.equal(history.messages.at(-2)?.id, 'u-249');
  assert.ok(!history.messages.some((message) => message.id === 'a-0'));
  assert.equal(child.received.filter((request) => request.method === 'thread/turns/list').length, 10);
  assert.ok(child.received.filter((request) => request.method === 'thread/turns/list').every((request) => request.params.itemsView === 'notLoaded'));
  assert.ok(child.received.filter((request) => request.method === 'thread/items/list').every((request) => request.params.limit === 5));
});

test('an active writer conflict yields a read-only snapshot, rejects writes, and recovers after the owner releases it', async (t) => {
  class WriterConflictChild extends FakeChild {
    ownerActive = true;
    conflictCode = -32600;
    conflictMessage = 'thread t1 already has an active writer';
    protected override onMessage(message: Record<string, any>): void {
      if (message.method === 'thread/resume') {
        if (this.ownerActive) this.send({ jsonrpc: '2.0', id: message.id, error: { code: this.conflictCode, message: this.conflictMessage } });
        else this.send({ jsonrpc: '2.0', id: message.id, result: { thread: { id: 't1', cwd: '/Users/test/project', status: { type: 'idle' } } } });
      } else if (message.method === 'thread/read') {
        this.send({ jsonrpc: '2.0', id: message.id, result: { thread: { id: 't1', cwd: '/Users/test/project', status: { type: 'active' } } } });
      } else if (message.method === 'thread/turns/list') {
        this.send({ jsonrpc: '2.0', id: message.id, result: { data: [{ id: 'external-turn', status: 'inProgress' }], nextCursor: null } });
      } else if (message.method === 'thread/items/list') {
        this.send({ jsonrpc: '2.0', id: message.id, result: { data: [{ turnId: 'external-turn', item: { id: 'external-command', type: 'commandExecution', status: 'inProgress', command: 'still running elsewhere' } }], nextCursor: null } });
      } else super.onMessage(message);
    }
  }
  const child = new WriterConflictChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();

  const snapshot = await bridge.getThread('t1');
  assert.equal(snapshot.readOnly, true);
  assert.equal(snapshot.activeTurnId, null, 'another client’s running turn is not exposed as interruptible here');
  assert.equal(snapshot.messages.find((message) => message.id === 'external-command')?.status, 'running', 'external running work is not mislabeled interrupted');
  assert.equal(child.received.filter((message) => message.method === 'thread/read').length, 1, 'only the exact writer conflict falls back to thread/read');
  await assert.rejects(bridge.sendMessage('t1', 'must wait'), (error: unknown) => (error as { statusCode?: number }).statusCode === 409);
  assert.throws(() => bridge.enqueueMessage('t1', 'must wait', { mode: 'full-access', owner: 'owner' }), (error: unknown) => (error as { statusCode?: number }).statusCode === 409);
  await assert.rejects(bridge.interrupt('t1', 'external-turn'), (error: unknown) => (error as { statusCode?: number }).statusCode === 409);
  assert.equal(child.received.filter((message) => message.method === 'turn/start').length, 0);

  child.ownerActive = false;
  const recovered = await bridge.getThread('t1');
  assert.equal(recovered.readOnly, undefined, 'a later normal resume restores write access');
  await bridge.sendMessage('t1', 'continue after release');
  assert.equal(child.received.filter((message) => message.method === 'thread/read').length, 1);
  assert.equal(child.received.filter((message) => message.method === 'turn/start').length, 1);
});

test('writer conflict fallback is exact and legacy item listing remains safely bounded', async (t) => {
  for (const [conflictCode, conflictMessage] of [
    [-32600, 'thread t1 has a different writer conflict'],
    [-32001, 'thread t1 already has an active writer'],
  ] as const) {
    class NonMatchingConflictChild extends FakeChild {
      protected override onMessage(message: Record<string, any>): void {
        if (message.method === 'thread/resume') this.send({ jsonrpc: '2.0', id: message.id, error: { code: conflictCode, message: conflictMessage } });
        else super.onMessage(message);
      }
    }
    const child = new NonMatchingConflictChild();
    const bridge = new CodexBridge(config(), { childFactory: () => child });
    t.after(() => bridge.disconnect());
    await bridge.connect();
    await assert.rejects(bridge.getThread('t1'), RpcError);
    assert.equal(child.received.some((message) => message.method === 'thread/read'), false, 'unrelated RPC errors must not trigger read-only fallback');
  }

  class LegacyHistoryChild extends FakeChild {
    protected override onMessage(message: Record<string, any>): void {
      if (message.method === 'thread/resume') this.send({ jsonrpc: '2.0', id: message.id, result: { thread: { id: 'legacy', cwd: '/Users/test/project', status: { type: 'idle' } } } });
      else if (message.method === 'thread/turns/list') this.send({ jsonrpc: '2.0', id: message.id, result: { data: [{ id: 'legacy-turn', status: 'completed' }], nextCursor: null } });
      else if (message.method === 'thread/items/list') this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
      else super.onMessage(message);
    }
  }
  const legacyChild = new LegacyHistoryChild();
  const legacyBridge = new CodexBridge(config(), { childFactory: () => legacyChild });
  t.after(() => legacyBridge.disconnect());
  await legacyBridge.connect();
  await assert.rejects(legacyBridge.getThread('legacy'), (error: unknown) => (error as { statusCode?: number }).statusCode === 422);
  const itemRequests = legacyChild.received.filter((message) => message.method === 'thread/items/list');
  assert.equal(itemRequests.length, 1);
  assert.equal(itemRequests[0]?.params.limit, 5, 'unsupported legacy history remains a bounded paging error');
});

test('bridge pages a single multi-megabyte turn without exceeding the JSON-RPC cap', async (t) => {
  class LargeHistoryChild extends FakeChild {
    protected override onMessage(message: Record<string, any>): void {
      if (message.method === 'thread/resume') {
        this.send({ id: message.id, result: { thread: { id: 'large-history', cwd: '/Users/test/project', status: { type: 'idle' } } } });
      } else if (message.method === 'thread/turns/list') {
        this.send({ id: message.id, result: { data: [{ id: 'large-turn', status: 'completed' }], nextCursor: null } });
      } else if (message.method === 'thread/items/list') {
        assert.equal(message.params.itemsView, undefined);
        assert.equal(message.params.limit, 5);
        const offset = Number(message.params.cursor ?? 0);
        const descending = Array.from({ length: 2100 }, (_, i) => ({
          type: 'agentMessage', id: `large-item-${i}`, text: `历史 ${i} `.padEnd(1100, '字'),
        })).reverse();
        const items = descending.slice(offset, offset + message.params.limit);
        const wireBytes = Buffer.byteLength(JSON.stringify({ data: items.map((item) => ({ turnId: 'large-turn', item })) }));
        assert.ok(wireBytes < 4 * 1024 * 1024, `each item page must stay below the 4 MiB peer cap (${wireBytes})`);
        this.send({ id: message.id, result: { data: items.map((item) => ({ turnId: 'large-turn', item })), nextCursor: offset + message.params.limit < descending.length ? String(offset + message.params.limit) : null } });
      } else super.onMessage(message);
    }
  }
  const child = new LargeHistoryChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const history = await bridge.getThread('large-history');
  assert.equal(bridge.getStatus().state, 'connected');
  assert.equal(history.messages.at(-1)?.id, 'large-item-2099');
  assert.ok(history.messages.some((message) => message.id === HISTORY_NOTICE_ID));
  assert.ok(history.messages.length <= 200);
  assert.ok(Buffer.byteLength(JSON.stringify(history)) <= MAX_THREAD_BYTES);
  assert.ok(child.received.filter((request) => request.method === 'thread/items/list').length > 1, 'a large turn must be fetched through multiple bounded item pages');
});

test('connection errors classify spawn failures, runtime protocol failures, secrets, exits, and recovery safely', async (t) => {
  for (const [code, expected] of [
    ['ENOENT', /找不到 Codex 可执行文件或工作目录/],
    ['EACCES', /无访问权限/],
  ] as const) {
    const child = new FakeChild();
    const bridge = new CodexBridge(config(), { childFactory: () => child });
    const failed = bridge.connect();
    child.emit('error', Object.assign(new Error('/private/path and secret'), { code }));
    await assert.rejects(failed);
    assert.match(bridge.getStatus().error ?? '', expected);
    assert.doesNotMatch(bridge.getStatus().error ?? '', /private\/path|secret/);
    await bridge.disconnect();
  }

  class InitFailureChild extends FakeChild {
    protected override onMessage(message: Record<string, any>): void {
      if (message.method === 'initialize') this.send({ id: message.id, error: { code: -32001, message: '/private/path init-secret' } });
      else super.onMessage(message);
    }
  }
  const initBridge = new CodexBridge(config(), { childFactory: () => new InitFailureChild() });
  await assert.rejects(initBridge.connect());
  assert.match(initBridge.getStatus().error ?? '', /拒绝了初始化请求/);
  assert.doesNotMatch(initBridge.getStatus().error ?? '', /private\/path|init-secret/);
  await initBridge.disconnect();

  const sshChild = new FakeChild();
  const sshConfig = config({ TRANSPORT: 'ssh', SSH_HOST: 'host.example' });
  const sshBridge = new CodexBridge(sshConfig, { childFactory: () => sshChild });
  const sshConnect = sshBridge.connect();
  sshChild.stderr.write('Permission denied (publickey) /private/credential-path\n');
  sshChild.emit('close', 255, null);
  await assert.rejects(sshConnect);
  assert.match(sshBridge.getStatus().error ?? '', /SSH 公钥认证失败/);
  assert.doesNotMatch(sshBridge.getStatus().error ?? '', /credential-path|publickey/);
  await sshBridge.disconnect();

  const first = new FakeChild();
  const recovered = new FakeChild();
  const children = [first, recovered];
  const bridge = new CodexBridge(config(), { childFactory: () => children.shift()! });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  const secret = 'stderr-token-do-not-leak';
  first.stderr.write(`${secret}\n`);
  first.emit('close', 23, null);
  assert.equal(bridge.getStatus().state, 'error');
  assert.match(bridge.getStatus().error ?? '', /已退出/);
  assert.doesNotMatch(bridge.getStatus().error ?? '', /stderr-token/);
  await bridge.connect();
  assert.equal(bridge.getStatus().state, 'connected');

  recovered.sendRaw('not-json\n');
  await delay(0);
  assert.equal(bridge.getStatus().state, 'error');
  assert.match(bridge.getStatus().error ?? '', /无法识别的数据/);
});

test('runtime oversized JSON-RPC responses are not mislabeled as startup failures', async (t) => {
  const child = new FakeChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  child.sendRaw(`${'x'.repeat(4 * 1024 * 1024 + 1)}\n`);
  await delay(0);
  assert.equal(bridge.getStatus().state, 'error');
  assert.match(bridge.getStatus().error ?? '', /超过安全上限/);
  assert.doesNotMatch(bridge.getStatus().error ?? '', /无法启动/);
});

test('uninspectable oversized approvals fail closed without exposing a truncated approval action', async (t) => {
  const child = new FakeChild();
  const bridge = new CodexBridge(config(), { childFactory: () => child });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.createThread();
  child.send({ jsonrpc: '2.0', id: 'long-approval', method: 'item/commandExecution/requestApproval', params: {
    threadId: 't1', itemId: 'command', command: `printf '${'x'.repeat(9000)}'`,
  } });
  await delay(5);
  const result = child.received.find((message) => message.id === 'long-approval');
  assert.ok(result?.error);
  const event = bridge.snapshotEvents().find((entry) => entry.type === 'thread');
  assert.ok(event?.type === 'thread');
  assert.equal(event.thread.approvals.length, 0);
});

test('oversized SSE events emit an explicit error and close instead of stalling silently', async (t) => {
  const bridge = new CodexBridge(config());
  const app = createApp({ config: config(), bridge });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  const response = await fetch(`${base}/api/events`, { headers: { cookie }, signal: AbortSignal.timeout(3000) });
  const streamText = response.text();
  bridge.emit('event', { type: 'error', message: '大'.repeat(700000) });
  const text = await streamText;
  assert.ok(text.includes('Web 显示数据超过安全上限'));
  assert.ok(text.length < 2000);
});

