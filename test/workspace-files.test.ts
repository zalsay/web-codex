import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.js';
import { CodexBridge } from '../server/bridge.js';
import { loadConfig } from '../server/config.js';
import { PassThrough } from 'node:stream';

const TOKEN = '0123456789abcdef0123456789abcdef';

class FakeWorkspaceBridge extends EventEmitter {
  lookups = 0;
  previews = 0;
  workspace?: string;
  state: 'connected' | 'disconnected' = 'connected';
  setQueueAttachmentGate(): void {}
  getStatus() { return { state: this.state, connected: this.state === 'connected', transport: 'local' as const, label: 'fake', cwd: '/config/cwd' }; }
  getThreadWorkspace(id: string): string | undefined { this.lookups += 1; return id === 'loaded' ? this.workspace : undefined; }
  async getThreadPreview(id: string) { this.previews += 1; return { id, title: 'snapshot', preview: '', cwd: '/actual/cwd', updatedAt: 1, messages: [], activeTurnId: null, approvals: [], readOnly: true }; }
  snapshotEvents() { return []; }
  cancelQueuedMessagesByOwner(): void {}
  resumeQueuedMessages(): void {}
  async disconnect() { this.state = 'disconnected'; return this.getStatus(); }
}

async function serve(t: { after(callback: () => void | Promise<void>): void }, bridge: FakeWorkspaceBridge, configOverride: NodeJS.ProcessEnv = {}) {
  const config = loadConfig({ TRANSPORT: 'local', CODEX_CWD: '/config/cwd', WEB_AUTH_TOKEN: TOKEN, ...configOverride });
  const app = createApp({ config, bridge: bridge as unknown as CodexBridge, heartbeatMs: 60_000 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  return { base, cookie, get: (route: string, headers: Record<string, string> = { cookie }) => fetch(`${base}${route}`, { headers }) };
}

test('workspace file API is authenticated, rooted at the loaded thread cwd, bounded, read-only, and JSON-only', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'workspace-files-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'workspace-outside-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });
  await mkdir(path.join(root, 'src'));
  await mkdir(path.join(root, '.git'));
  await mkdir(path.join(root, '.ssh'));
  await mkdir(path.join(root, '.codex'));
  await mkdir(path.join(root, '.aws'));
  await mkdir(path.join(root, '.gnupg'));
  await writeFile(path.join(root, 'src', 'hello.txt'), '<script>alert("x")</script>\n你好🌙\n');
  await writeFile(path.join(root, 'src', 'ok.ts'), 'export const fine = true;\n');
  await writeFile(path.join(root, '.gitignore'), 'node_modules\n');
  await writeFile(path.join(root, '.env.local'), 'SECRET=secret-value');
  await writeFile(path.join(root, 'credentials.json'), '{}');
  await writeFile(path.join(root, 'client.key'), 'private');
  await writeFile(path.join(root, 'cert.pem'), 'private');
  await writeFile(path.join(root, 'id_rsa'), 'private');
  await writeFile(path.join(root, 'passwords.txt'), 'private');
  await writeFile(path.join(root, 'binary.bin'), Buffer.from([0x41, 0x00, 0x42]));
  await writeFile(path.join(root, 'invalid-utf8.txt'), Buffer.from([0xc3, 0x28]));
  await writeFile(path.join(root, 'exact-limit.txt'), Buffer.alloc(256 * 1024, 0x61));
  await writeFile(path.join(root, 'too-large.txt'), Buffer.alloc(256 * 1024 + 1, 0x61));
  await writeFile(path.join(outside, 'escape.txt'), 'outside');
  await writeFile(path.join(outside, 'config-only.txt'), 'must not use config cwd');
  await symlink(outside, path.join(root, 'linked-dir'));
  await symlink(path.join(outside, 'escape.txt'), path.join(root, 'linked-file'));
  await symlink(path.join(outside, 'escape.txt'), path.join(root, 'src', 'parent-link'));
  execFileSync('mkfifo', [path.join(root, 'pipe.fifo')]);
  for (let index = 0; index < 505; index++) await writeFile(path.join(root, `item-${String(index).padStart(3, '0')}.txt`), 'x');

  const bridge = new FakeWorkspaceBridge();
  bridge.workspace = root;
  const http = await serve(t, bridge, { CODEX_CWD: outside });
  const unauth = await http.get('/api/threads/loaded/files', {});
  assert.equal(unauth.status, 401);

  const headers = { cookie: http.cookie };
  const directoryResponse = await http.get('/api/threads/loaded/files?path=src', headers);
  assert.equal(directoryResponse.status, 200);
  assert.equal(directoryResponse.headers.get('cache-control'), 'no-store');
  assert.equal(directoryResponse.headers.get('x-content-type-options'), 'nosniff');
  const directory = await directoryResponse.json() as { path: string; entries: { name: string; path: string; kind: string; size?: number }[]; truncated: boolean };
  assert.equal(directory.path, 'src');
  assert.ok(directory.entries.some((entry) => entry.name === 'hello.txt' && entry.kind === 'file'));

  const home = await (await http.get('/api/threads/loaded/files', headers)).json() as { entries: { name: string; path: string; kind: string }[]; truncated: boolean };
  assert.equal(home.truncated, true);
  assert.equal(home.entries.length, 500);
  assert.equal(home.entries[0]?.kind, 'directory', 'directories sort before files');
  assert.ok(home.entries.every((entry) => entry.kind === 'directory' || entry.kind === 'file'));
  assert.ok(!home.entries.some((entry) => ['.git', '.ssh', '.codex', '.aws', '.gnupg', '.env.local', 'credentials.json', 'client.key', 'cert.pem', 'id_rsa', 'passwords.txt', 'linked-dir', 'linked-file', 'pipe.fifo'].includes(entry.name)));
  assert.ok(home.entries.some((entry) => entry.name === '.gitignore'), 'safe allowlisted dotfiles remain visible');

  const previewResponse = await http.get('/api/threads/loaded/file?path=src/hello.txt', headers);
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json() as { path: string; content: string; size: number };
  assert.equal(preview.content, '<script>alert("x")</script>\n你好🌙\n');
  assert.equal(preview.size, Buffer.byteLength(preview.content));
  assert.equal(preview.path, 'src/hello.txt');
  assert.match(previewResponse.headers.get('content-type')!, /^application\/json; charset=utf-8$/);
  assert.equal((await http.get('/api/threads/loaded/file?path=exact-limit.txt', headers)).status, 200);
  for (const [route, status] of [
    ['/api/threads/loaded/file?path=too-large.txt', 413],
    ['/api/threads/loaded/file?path=binary.bin', 415],
    ['/api/threads/loaded/file?path=invalid-utf8.txt', 415],
    ['/api/threads/loaded/file?path=pipe.fifo', 415],
    ['/api/threads/loaded/file?path=linked-file', 403],
    ['/api/threads/loaded/files?path=linked-dir', 403],
    ['/api/threads/loaded/file?path=linked-dir/escape.txt', 403],
    ['/api/threads/loaded/files?path=src/parent-link', 403],
    ['/api/threads/loaded/file?path=%2Fetc%2Fpasswd', 400],
    ['/api/threads/loaded/file?path=%2e%2e%2Foutside%2Fescape.txt', 400],
    ['/api/threads/loaded/file?path=src%5Chello.txt', 400],
    ['/api/threads/loaded/file?path=src%00hello.txt', 400],
    ['/api/threads/loaded/file?path=.ENV.local', 403],
    ['/api/threads/loaded/files?path=.ssh', 403],
    ['/api/threads/loaded/files?path=.codex', 403],
    ['/api/threads/loaded/files?path=.aws', 403],
    ['/api/threads/loaded/files?path=.gnupg', 403],
    ['/api/threads/loaded/file?path=credentials.json', 403],
    ['/api/threads/loaded/file?path=client.key', 403],
    ['/api/threads/loaded/file?path=cert.pem', 403],
    ['/api/threads/loaded/file?path=id_rsa', 403],
    ['/api/threads/loaded/file?path=passwords.txt', 403],
    ['/api/threads/loaded/files?path=src&path=src', 400],
    ['/api/threads/loaded/files?path=%FF', 400],
    ['/api/threads/loaded/files?root=%2F', 400],
    ['/api/threads/loaded/files?path=src&root=%2F', 400],
    ['/api/threads/loaded/file', 400],
  ] as const) {
    const result = await http.get(route, headers);
    assert.equal(result.status, status, route);
    const body = await result.text();
    assert.ok(!body.includes(root) && !body.includes(TOKEN) && !body.includes('/etc/passwd'), `error response must not disclose host path or token: ${route}`);
  }

  const missing = await http.get('/api/threads/not-loaded/files', headers);
  assert.equal(missing.status, 404);
  assert.match((await missing.json() as { error: string }).error, /尚未.*加载/);
  const fileOnConfigCwd = await http.get('/api/threads/loaded/file?path=config-only.txt', headers);
  assert.equal(fileOnConfigCwd.status, 404, 'the configured server cwd is not substituted for the loaded thread cwd');
  const before = await readFile(path.join(root, 'src', 'hello.txt'), 'utf8');
  assert.equal(before, preview.content, 'the endpoints did not write or mutate workspace files');
  assert.equal(bridge.previews, 0, 'file browsing never asks the bridge to load or resume a thread');
  bridge.workspace = '/';
  assert.equal((await http.get('/api/threads/loaded/files', headers)).status, 403, 'the filesystem root is never browseable');
});

test('workspace routes reject unavailable transport/state and sensitive/root workspaces', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'workspace-sensitive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bridge = new FakeWorkspaceBridge();
  bridge.workspace = path.join(root, '.ssh');
  await mkdir(bridge.workspace, { recursive: true });
  const local = await serve(t, bridge);
  assert.equal((await local.get('/api/threads/loaded/files')).status, 403, 'a loaded cwd under .ssh is denied');
  bridge.workspace = root;
  bridge.state = 'disconnected';
  assert.equal((await local.get('/api/threads/loaded/files')).status, 409);
});

test('SSH transport never reads the Web host and read-only thread preview is its own route', async (t) => {
  const bridge = new FakeWorkspaceBridge();
  const config = loadConfig({ TRANSPORT: 'ssh', SSH_HOST: 'example.invalid', CODEX_CWD: '/remote/project', WEB_AUTH_TOKEN: TOKEN });
  const app = createApp({ config, bridge: bridge as unknown as CodexBridge, heartbeatMs: 60_000 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  const ssh = await fetch(`${base}/api/threads/loaded/files`, { headers: { cookie } });
  assert.equal(ssh.status, 409);
  assert.match((await ssh.json() as { error: string }).error, /SSH 会话不会读取 Web 主机文件/);
  assert.equal(bridge.lookups, 0);

  const preview = await fetch(`${base}/api/threads/uncached/preview`, { headers: { cookie } });
  assert.equal(preview.status, 200);
  assert.equal((await preview.json() as { readOnly: boolean }).readOnly, true);
  assert.equal(bridge.previews, 1);
  assert.equal((await fetch(`${base}/api/threads/uncached/preview?root=%2F`, { headers: { cookie } })).status, 400);
});

class PreviewRpcChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  received: Record<string, any>[] = [];
  constructor(private readonly historyText = 'read-only history') {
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
        if (message.method === 'initialized') continue;
        let result: unknown = {};
        if (message.method === 'initialize') result = { platformFamily: 'unix' };
        else if (message.method === 'account/read') result = { account: null, requiresOpenaiAuth: false };
        else if (message.method === 'thread/start') result = { thread: { id: 'writer', cwd: '/actual/cwd', createdAt: 1, updatedAt: 2, status: { type: 'idle' } } };
        else if (message.method === 'thread/resume' || message.method === 'thread/read') result = { thread: { id: message.params.threadId, cwd: '/actual/cwd', createdAt: 1, updatedAt: 2, status: { type: 'idle' } } };
        else if (message.method === 'thread/turns/list') result = { data: [{ id: 'turn-history', status: 'completed' }], nextCursor: null };
        else if (message.method === 'thread/items/list') result = { data: [{ item: { id: 'history-item', type: 'agentMessage', text: this.historyText, status: 'completed' } }], nextCursor: null };
        if (message.id !== undefined) this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
      }
    });
  }
  kill(): boolean { this.emit('close', null, null); return true; }
}

test('bridge read-only preview avoids resume/start, canonical state changes, events, and queue pumping', async (t) => {
  const child = new PreviewRpcChild();
  const reconnectedChild = new PreviewRpcChild('fresh remote state');
  const children = [child, reconnectedChild];
  let nextChild = 0;
  const config = loadConfig({ TRANSPORT: 'local', CODEX_CWD: '/config/cwd', WEB_AUTH_TOKEN: TOKEN });
  const bridge = new CodexBridge(config, { childFactory: () => children[nextChild++] as never });
  t.after(() => bridge.disconnect());
  await bridge.connect();
  await bridge.createThread(undefined, 'on-request');
  const events: unknown[] = [];
  bridge.on('event', (event) => events.push(event));
  const beforeCalls = child.received.length;
  const canonicalBefore = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 'writer');
  assert.ok(canonicalBefore?.type === 'thread');
  const cachedSnapshot = await bridge.getThreadPreview('writer');
  assert.equal(cachedSnapshot.permissionMode, 'on-request');
  assert.equal(cachedSnapshot.readOnly, true);
  assert.equal(child.received.length, beforeCalls, 'cached preview is returned as an independent clone');

  const preview = await bridge.getThreadPreview('cold-thread');
  assert.equal(preview.cwd, '/actual/cwd');
  assert.equal(preview.messages[0]?.text, 'read-only history');
  assert.deepEqual(events, [], 'an uncached preview does not publish to canonical thread/SSE subscribers');
  const called = child.received.slice(beforeCalls).map((message) => message.method);
  assert.ok(called.includes('thread/read'));
  assert.ok(called.includes('thread/turns/list'));
  assert.ok(called.includes('thread/items/list'));
  assert.ok(!called.some((method) => ['thread/resume', 'thread/start', 'turn/start'].includes(method)));
  const canonicalAfter = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 'writer');
  assert.ok(canonicalAfter?.type === 'thread');
  assert.equal(canonicalAfter.thread.permissionMode, 'on-request');
  assert.equal(child.received.some((message) => message.method === 'turn/start'), false, 'preview never pumps or submits queued work');
  assert.equal(bridge.getThreadWorkspace('cold-thread'), undefined, 'preview does not register an un-loaded canonical workspace cwd');

  await bridge.disconnect();
  await bridge.connect();
  events.length = 0;
  const reconnectedPreview = await bridge.getThreadPreview('writer');
  assert.equal(reconnectedPreview.messages[0]?.text, 'fresh remote state', 'an old cache without a current peer subscription is refreshed by read-only RPC');
  assert.deepEqual(events, []);
  assert.ok(!reconnectedChild.received.some((message) => message.method === 'thread/resume'));
  const stillCanonical = bridge.snapshotEvents().find((event) => event.type === 'thread' && event.threadId === 'writer');
  assert.ok(stillCanonical?.type === 'thread');
  assert.equal(stillCanonical.thread.permissionMode, 'on-request');
  assert.equal(bridge.getThreadWorkspace('writer'), undefined, 'disconnect clears prior-peer cwd authorization');
});
