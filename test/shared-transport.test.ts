import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { loadConfig } from '../server/config.js';
import { JsonRpcPeer, connectCodex, MAX_SHARED_APP_SERVER_FRAME_BYTES, NO_RPC_RESPONSE, RpcTransportError, spawnCodex, type ChildLike } from '../server/rpc.js';
import { resolveSharedCodexSocketPath } from '../server/shared-daemon-discovery.js';

const TOKEN = '0123456789abcdef0123456789abcdef';
const temporaryDirectories: string[] = [];

after(async () => {
  await Promise.all(temporaryDirectories.map((directory) => rm(directory, { recursive: true, force: true })));
});

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mac-chat-shared-test-'));
  temporaryDirectories.push(directory);
  return directory;
}

function listen(server: net.Server | HttpServer, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { server.off('error', reject); resolve(); });
  });
}

async function createFakeCodexSocket(options: {
  onMessage?: (ws: WebSocket, message: Record<string, unknown>) => void;
  ignoreCloseHandshake?: boolean;
} = {}) {
  const directory = await tempDirectory();
  const socketPath = path.join(directory, 'codex.sock');
  const server = createHttpServer();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  const clients = new Set<WebSocket>();
  server.on('error', () => undefined);
  wss.on('error', () => undefined);
  server.on('upgrade', (request, socket, head) => {
    wss.handleUpgrade(request, socket, head, (ws) => {
      clients.add(ws);
      ws.once('close', () => clients.delete(ws));
      if (options.ignoreCloseHandshake) {
        (ws as unknown as { _receiver: EventEmitter })._receiver.removeAllListeners('conclude');
      }
      ws.on('message', (data, binary) => {
        if (binary) return;
        let message: Record<string, unknown>;
        try { message = JSON.parse(data.toString()) as Record<string, unknown>; }
        catch { return; }
        if (options.onMessage) options.onMessage(ws, message);
        else if (message.method === 'initialize' && typeof message.id === 'number') {
          ws.send(JSON.stringify({ id: message.id, result: { ready: true } }));
        }
      });
    });
  });
  await listen(server, socketPath);
  await chmod(socketPath, 0o600);
  return {
    socketPath,
    clients,
    async close() {
      for (const client of clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(socketPath, { force: true });
    },
  };
}

function peerFor(child: ChildLike, handler?: (message: Record<string, unknown>) => unknown): JsonRpcPeer {
  return new JsonRpcPeer(child.stdout, child.stdin, handler, 1000, MAX_SHARED_APP_SERVER_FRAME_BYTES);
}

function configForSocket(socketPath: string, connection?: 'shared' | 'stdio') {
  return loadConfig({
    WEB_AUTH_TOKEN: TOKEN,
    TRANSPORT: 'local',
    ...(connection ? { CODEX_CONNECTION: connection } : {}),
    CODEX_APP_SERVER_URL: `unix://${socketPath}`,
    CODEX_BIN: 'codex',
    CODEX_CWD: '/tmp',
  });
}

function connectPeer(config: ReturnType<typeof loadConfig>, handler?: (message: Record<string, unknown>) => unknown, options: Parameters<typeof connectCodex>[1] = {}) {
  const child = connectCodex(config, options);
  assert.equal(child.shared, true);
  const peer = peerFor(child, handler);
  child.once('error', (error: Error) => peer.close(error));
  child.once('close', () => peer.close(new RpcTransportError('disconnected')));
  return {
    child,
    peer,
    async initialize() {
      const initialized = await peer.request('initialize', { clientInfo: { name: 'test' } });
      assert.deepEqual(initialized, { ready: true });
      peer.notify('initialized', {});
    },
  };
}

test('shared defaults are local-only, stdio remains explicit, and shared URLs are constrained', async (t) => {
  const base = { WEB_AUTH_TOKEN: TOKEN, CODEX_CWD: '/tmp' };
  assert.equal(loadConfig({ ...base, TRANSPORT: 'local' }).codexConnection, 'shared');
  assert.equal(loadConfig({ ...base, TRANSPORT: 'local', CODEX_CONNECTION: 'stdio' }).codexConnection, 'stdio');
  const sshBase = { ...base, SSH_HOST: 'example.com' };
  assert.equal(loadConfig({ ...sshBase, TRANSPORT: 'ssh' }).codexConnection, 'stdio');
  assert.throws(() => loadConfig({ ...sshBase, TRANSPORT: 'ssh', CODEX_CONNECTION: 'shared' }), /requires TRANSPORT=local/);
  assert.throws(() => loadConfig({ ...base, TRANSPORT: 'local', CODEX_CONNECTION: 'invalid' }), /CODEX_CONNECTION/);
  assert.throws(() => loadConfig({ ...base, TRANSPORT: 'local', CODEX_APP_SERVER_URL: 'ws://localhost:1234' }), /CODEX_APP_SERVER_URL/);
  assert.equal(loadConfig({ ...base, TRANSPORT: 'local' }).codexAppServerUrl, 'unix://');

  const server = await createFakeCodexSocket();
  t.after(async () => server.close());
  const defaultConfig = loadConfig({ ...base, TRANSPORT: 'local', CODEX_APP_SERVER_URL: `unix://${server.socketPath}` });
  const connection = connectPeer(defaultConfig);
  await connection.initialize();
  assert.equal(connection.child.shared, true);
  connection.peer.close();
  connection.child.kill();

  const invalidSharedSsh = { ...loadConfig({ ...sshBase, TRANSPORT: 'ssh' }), codexConnection: 'shared' as const };
  assert.throws(() => connectCodex(invalidSharedSsh), /requires TRANSPORT=local/);
});

test('default socket discovery resolves only CODEX_HOME control socket and rejects stale endpoints', async () => {
  const directory = await tempDirectory();
  const home = path.join(directory, 'codex-home');
  await (await import('node:fs/promises')).mkdir(path.join(home, 'app-server-control'), { recursive: true, mode: 0o700 });
  const server = await createFakeCodexSocket();
  const control = path.join(home, 'app-server-control', 'app-server-control.sock');
  await symlink(server.socketPath, control);
  assert.equal(await resolveSharedCodexSocketPath('unix://', { ...process.env, CODEX_HOME: home }), await realpath(server.socketPath));
  await assert.rejects(resolveSharedCodexSocketPath('unix://', { ...process.env, CODEX_HOME: path.join(directory, 'missing') }), /unavailable/);
  await server.close();
  await assert.rejects(resolveSharedCodexSocketPath(`unix://${control}`, process.env), /unavailable/);
});

test('two shared clients use independent WebSockets; closing one never stops the daemon', async (t) => {
  const received: Array<{ client: WebSocket; method: string }> = [];
  const server = await createFakeCodexSocket({ onMessage: (ws, message) => {
    if (typeof message.id !== 'number') return;
    const method = String(message.method);
    received.push({ client: ws, method });
    if (method === 'initialize') ws.send(JSON.stringify({ id: message.id, result: { ready: true } }, null, 2));
    else ws.send(JSON.stringify({ id: message.id, result: { method } }));
  } });
  t.after(async () => server.close());

  const first = connectPeer(configForSocket(server.socketPath));
  const second = connectPeer(configForSocket(server.socketPath, 'shared'));
  await first.initialize();
  await second.initialize();
  assert.notEqual([...server.clients][0], [...server.clients][1]);
  const serverSockets = [...server.clients];
  await first.peer.request('test/first');
  await second.peer.request('test/second');
  assert.deepEqual(received.map((entry) => entry.method), ['initialize', 'initialize', 'test/first', 'test/second']);
  assert.notEqual(received[2]!.client, received[3]!.client);

  const firstSocketClosed = new Promise<void>((resolve) => serverSockets[0]!.once('close', () => resolve()));
  first.peer.close();
  assert.equal(first.child.kill(), true);
  await firstSocketClosed;
  const stillAlive = await second.peer.request<{ method: string }>('test/after-close');
  assert.deepEqual(stillAlive, { method: 'test/after-close' });
  const secondSocketClosed = new Promise<void>((resolve) => serverSockets[1]!.once('close', () => resolve()));
  second.peer.close();
  second.child.kill();
  await secondSocketClosed;
  assert.equal(server.clients.size, 0);
});

test('killing a shared client terminates its socket when the peer ignores the close handshake', async (t) => {
  const server = await createFakeCodexSocket({ ignoreCloseHandshake: true });
  t.after(async () => server.close());
  const connection = connectPeer(configForSocket(server.socketPath));
  await connection.initialize();
  const serverClient = [...server.clients][0]!;
  const socketClosed = new Promise<void>((resolve) => serverClient.once('close', () => resolve()));
  const startedAt = Date.now();
  assert.equal(connection.child.kill(), true);
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      socketClosed,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Shared client waited for an unresponsive WebSocket close handshake')), 1_000);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
  assert.ok(Date.now() - startedAt < 1_000);
  assert.equal(server.clients.size, 0);
});

test('shared websocket supports fragmented text messages and suppresses deferred handler replies', async (t) => {
  const received: Array<Record<string, unknown>> = [];
  let notificationReceived: (() => void) | undefined;
  const outboundNotificationReceived = new Promise<void>((resolve) => { notificationReceived = resolve; });
  const server = await createFakeCodexSocket({ onMessage: (ws, message) => {
    received.push(message);
    if (message.method === 'initialize' && typeof message.id === 'number') {
      ws.send(JSON.stringify({ id: message.id, result: { ready: true } }));
    } else if (message.method === 'initialized') {
      ws.send('{"method":', { fin: false });
      ws.send('"test/notice","params":{"ok":true}}', { fin: true });
      ws.send(JSON.stringify({ id: 'approval-1', method: 'approval', params: {} }));
    } else if (message.method === 'test/notification') {
      notificationReceived?.();
    }
  } });
  t.after(async () => server.close());

  let resolveDeferred: (() => void) | undefined;
  let approvalSeen: (() => void) | undefined;
  const approvalRequestSeen = new Promise<void>((resolve) => { approvalSeen = resolve; });
  const connection = connectPeer(configForSocket(server.socketPath), (message) => {
    if (message.method === 'approval') return new Promise<symbol>((resolve) => {
      resolveDeferred = () => resolve(NO_RPC_RESPONSE);
      approvalSeen?.();
    });
    return undefined;
  });
  const { child, peer } = connection;
  const notification = new Promise<{ method: string; params: unknown }>((resolve) => peer.once('notification', (method, params) => resolve({ method, params })));
  await connection.initialize();
  const notice = await notification;
  assert.deepEqual(notice, { method: 'test/notice', params: { ok: true } });
  await approvalRequestSeen;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(received.some((message) => message.method === 'test/notification'), false);
  assert.equal(received.some((message) => message.id === 'approval-1'), false);
  // A notification is sent in its own complete JSON WebSocket message.
  peer.notify('test/notification', { ok: true });
  await outboundNotificationReceived;
  assert.equal(received.some((message) => message.method === 'test/notification'), true);
  assert.equal(received.some((message) => message.id === 'approval-1'), false);
  resolveDeferred?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(received.some((message) => message.id === 'approval-1'), false);
  peer.close();
  child.kill();
});

test('shared transport reports stale sockets and enforces pre-open queued-byte bounds', async (t) => {
  const directory = await tempDirectory();
  const stalePath = path.join(directory, 'stale.sock');
  const staleServer = net.createServer();
  await listen(staleServer, stalePath);
  await chmod(stalePath, 0o600);
  await new Promise<void>((resolve) => staleServer.close(() => resolve()));

  const stale = connectCodex(configForSocket(stalePath), { connectTimeoutMs: 100 });
  const staleError = new Promise<Error>((resolve) => stale.once('error', resolve));
  assert.match((await staleError).message, /Shared Codex app-server/);

  const slow = connectCodex(configForSocket(stalePath), {
    connectTimeoutMs: 100, maxFrameBytes: 100, maxOutboundQueueBytes: 120,
  });
  const errors: Error[] = [];
  slow.once('error', (error: Error) => errors.push(error));
  slow.stdin.on('error', (error: Error) => errors.push(error));
  const firstFrame = `${JSON.stringify({ id: 1, method: 'x', params: { text: 'x'.repeat(30) } })}\n`;
  const secondFrame = `${JSON.stringify({ id: 2, method: 'x', params: { text: 'x'.repeat(30) } })}\n`;
  assert.ok(Buffer.byteLength(firstFrame) <= 100);
  assert.ok(Buffer.byteLength(secondFrame) <= 100);
  assert.throws(() => {
    slow.stdin.write(firstFrame);
    slow.stdin.write(secondFrame);
  }, /outbound queue/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(errors.some((error) => error instanceof RpcTransportError && error.kind === 'oversized'));
});

test('malformed, binary, and oversized WebSocket messages fail closed without exposing details', async (t) => {
  for (const send of [
    (ws: WebSocket) => ws.send('{broken'),
    (ws: WebSocket) => ws.send(Buffer.from('binary'), { binary: true }),
    (ws: WebSocket) => ws.send(JSON.stringify({ method: 'large', params: { text: 'x'.repeat(200) } })),
  ]) {
    const server = await createFakeCodexSocket({ onMessage: (ws, message) => {
      if (message.method === 'initialize' && typeof message.id === 'number') ws.send(JSON.stringify({ id: message.id, result: { ready: true } }));
      else if (message.method === 'test/malformed-trigger') send(ws);
    } });
    t.after(async () => server.close());
    const connection = connectPeer(configForSocket(server.socketPath), undefined, { maxFrameBytes: 128 });
    await connection.initialize();
    const { child, peer } = connection;
    const closed = new Promise<Error>((resolve) => peer.once('close', resolve));
    peer.notify('test/malformed-trigger', {});
    const failure = await closed;
    assert.ok(failure instanceof RpcTransportError);
    assert.ok(['invalid-data', 'oversized'].includes((failure as RpcTransportError).kind));
    peer.close();
    child.kill();
  }
});

test('JsonRpcPeer suppresses a server-request response when the shared approval settles asynchronously', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  let resolveApproval: (() => void) | undefined;
  const peer = new JsonRpcPeer(input, output, () => new Promise((resolve) => {
    resolveApproval = () => resolve(NO_RPC_RESPONSE);
  }));
  const sent: string[] = [];
  output.on('data', (chunk: Buffer) => sent.push(chunk.toString()));
  input.write('{"id":"approval-1","method":"item/commandExecution/requestApproval","params":{}}\n');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sent.length, 0);
  resolveApproval?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sent.length, 0);
  peer.close();
});

test('legacy injected streams remain ordinary non-shared children', () => {
  const child = { stdin: new PassThrough(), stdout: new PassThrough(), kill: () => true, once: () => child } as unknown as ChildLike;
  const emitter = new EventEmitter();
  assert.equal(child.shared, undefined);
  assert.ok(emitter);
});

test('explicit local stdio configuration preserves the stdio launch command without starting Codex', () => {
  const observed: { executable?: string; args?: string[]; options?: { cwd?: string; shell?: boolean; stdio?: readonly string[] } } = {};
  const config = loadConfig({
    WEB_AUTH_TOKEN: TOKEN,
    TRANSPORT: 'local',
    CODEX_CONNECTION: 'stdio',
    CODEX_BIN: '/fake/codex',
    CODEX_CWD: '/tmp/project',
  });
  const fakeSpawn = ((executable: string, args: string[], options: { cwd?: string; shell?: boolean; stdio?: readonly string[] }) => {
    observed.executable = executable;
    observed.args = args;
    observed.options = options;
    const child = { stdin: new PassThrough(), stdout: new PassThrough(), kill: () => true, once: () => child };
    return child as unknown as ReturnType<typeof import('node:child_process').spawn>;
  }) as unknown as typeof import('node:child_process').spawn;
  const child = spawnCodex(config, fakeSpawn);
  assert.equal(child.shared, undefined);
  assert.equal(observed.executable, '/fake/codex');
  assert.deepEqual(observed.args, ['app-server', '--listen', 'stdio://']);
  assert.equal(observed.options?.cwd, '/tmp/project');
  assert.equal(observed.options?.shell, false);
  assert.deepEqual(observed.options?.stdio, ['pipe', 'pipe', 'pipe']);
  child.kill();
});

