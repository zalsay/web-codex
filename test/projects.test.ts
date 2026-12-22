import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.js';
import { createProject, listProjects } from '../server/projects.js';
import { loadConfig } from '../server/config.js';
import { CodexBridge } from '../server/bridge.js';

const TOKEN = '0123456789abcdef0123456789abcdef';

class FakeBridge extends EventEmitter {
  calls = 0;
  setQueueAttachmentGate(): void {}
  snapshotEvents() { this.calls += 1; return []; }
  getStatus() { this.calls += 1; return { state: 'disconnected', connected: false, transport: 'local' as const, label: 'fake', cwd: '/unavailable' }; }
  async disconnect() { return this.getStatus(); }
  async createThread() { this.calls += 1; throw new Error('must not create a thread'); }
  async listThreads() { this.calls += 1; throw new Error('must not list threads'); }
}

async function serve(t: { after(callback: () => void | Promise<void>): void }, config: ReturnType<typeof loadConfig>, bridge = new FakeBridge()) {
  const app = createApp({ config, bridge: bridge as unknown as CodexBridge, heartbeatMs: 60_000 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  return { base, cookie, bridge, request: (route: string, init: RequestInit = {}) => fetch(`${base}${route}`, init) };
}

function localConfig(root: string, cwd = path.join(root, 'default-project')) {
  return loadConfig({ TRANSPORT: 'local', CODEX_CWD: cwd, PROJECTS_ROOT: root, WEB_AUTH_TOKEN: TOKEN });
}

test('PROJECTS_ROOT is optional, must be absolute, and rejects control characters', () => {
  const base = { TRANSPORT: 'local', CODEX_CWD: '/tmp/default-project', WEB_AUTH_TOKEN: TOKEN };
  assert.equal(loadConfig(base).projectsRoot, undefined);
  assert.equal(loadConfig({ ...base, PROJECTS_ROOT: '/tmp/projects' }).projectsRoot, '/tmp/projects');
  assert.throws(() => loadConfig({ ...base, PROJECTS_ROOT: 'relative/projects' }), /PROJECTS_ROOT must be an absolute path/);
  assert.throws(() => loadConfig({ ...base, PROJECTS_ROOT: '/tmp/projects\nunsafe' }), /PROJECTS_ROOT is invalid/);
  assert.throws(() => loadConfig({ ...base, PROJECTS_ROOT: '/tmp/projects\u0085unsafe' }), /PROJECTS_ROOT is invalid/);
});

test('listing /home requires explicit opt-in and never changes project creation safeguards', async () => {
  const base = { TRANSPORT: 'local', CODEX_CWD: '/tmp/default-project', PROJECTS_ROOT: '/home', WEB_AUTH_TOKEN: TOKEN };
  assert.equal(loadConfig(base).allowHomeProjectRoot, false);
  assert.equal(loadConfig({ ...base, ALLOW_HOME_PROJECT_ROOT: '1' }).allowHomeProjectRoot, true);
  assert.throws(() => loadConfig({ ...base, PROJECTS_ROOT: '/root', ALLOW_HOME_PROJECT_ROOT: '1' }), /requires local transport and PROJECTS_ROOT=\/home/);
  const forbidden = (error: unknown) => (error as { statusCode?: number }).statusCode === 403;
  await assert.rejects(listProjects('/home', '/tmp/default'), forbidden);
  await assert.rejects(listProjects('/root', '/tmp/default', true), forbidden);
  await assert.rejects(createProject('/home', 'example-project'), forbidden);
});

test('GET /api/projects is authenticated, local-only, bounded, filtered, sorted, and independent of Codex', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'projects list '));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'projects outside '));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });
  await mkdir(path.join(root, 'Zoo project'));
  await mkdir(path.join(root, 'alpha'));
  await mkdir(path.join(root, '.hidden'));
  await mkdir(path.join(root, 'credentials'));
  await mkdir(path.join(root, 'ordinary-secret-token'));
  await writeFile(path.join(root, 'plain-file'), 'not a project');
  await mkdir(path.join(outside, 'escaped'));
  await symlink(path.join(outside, 'escaped'), path.join(root, 'linked-project'));

  const http = await serve(t, localConfig(root, path.join(root, 'configured cwd')));
  const unauthenticated = await http.request('/api/projects');
  assert.equal(unauthenticated.status, 401);
  const listedResponse = await http.request('/api/projects', { headers: { cookie: http.cookie } });
  assert.equal(listedResponse.status, 200);
  const canonicalRoot = await realpath(root);
  const listed = await listedResponse.json() as { root: string; defaultPath: string; projects: { name: string; path: string }[]; truncated: boolean };
  assert.equal(listed.root, canonicalRoot);
  assert.equal(listed.defaultPath, path.join(root, 'configured cwd'));
  assert.equal(listed.truncated, false);
  assert.deepEqual(listed.projects, [
    { name: path.basename(canonicalRoot), path: canonicalRoot },
    { name: 'alpha', path: path.join(canonicalRoot, 'alpha') },
    { name: 'Zoo project', path: path.join(canonicalRoot, 'Zoo project') },
  ]);
  assert.equal(http.bridge.calls, 0, 'listing uses the local filesystem and never asks Codex for status or sessions');

  const many = await mkdtemp(path.join(os.tmpdir(), 'projects cap '));
  t.after(() => rm(many, { recursive: true, force: true }));
  for (let index = 0; index < 1010; index++) await mkdir(path.join(many, `project-${String(index).padStart(4, '0')}`));
  const capped = await serve(t, localConfig(many));
  const concurrentLists = await Promise.all(Array.from({ length: 6 }, () => capped.request('/api/projects', { headers: { cookie: capped.cookie } })));
  assert.equal(concurrentLists.filter((response) => response.status === 429).length, 2, 'the fifth and later concurrent operations are rejected');
  const cappedResult = await (async () => {
    const response = concurrentLists.find((entry) => entry.status === 200)!;
    return await response.json() as { projects: unknown[]; truncated: boolean };
  })();
  assert.equal(cappedResult.projects.length, 500);
  assert.equal(cappedResult.truncated, true);
  assert.equal((await capped.request('/api/projects?root=%2F', { headers: { cookie: capped.cookie } })).status, 400);
  assert.equal((await capped.request('/api/projects?ignored=1', { method: 'POST', headers: { cookie: capped.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'ignored-query' }) })).status, 400);

  const fallbackParent = await mkdtemp(path.join(os.tmpdir(), 'projects fallback '));
  t.after(() => rm(fallbackParent, { recursive: true, force: true }));
  const fallbackConfig = loadConfig({ TRANSPORT: 'local', CODEX_CWD: path.join(fallbackParent, 'default-project'), WEB_AUTH_TOKEN: TOKEN });
  const fallback = await serve(t, fallbackConfig);
  const fallbackResult = await (await fallback.request('/api/projects', { headers: { cookie: fallback.cookie } })).json() as { root: string; defaultPath: string };
  assert.equal(fallbackResult.root, await realpath(fallbackParent));
  assert.equal(fallbackResult.defaultPath, path.join(fallbackParent, 'default-project'));
});

test('POST /api/projects validates a single safe name, creates only one directory, and rejects repeats', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'projects create '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const http = await serve(t, localConfig(root));
  const headers = { cookie: http.cookie, 'content-type': 'application/json' };
  assert.equal((await http.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'unauth' }) })).status, 401);
  const created = await http.request('/api/projects', { method: 'POST', headers, body: JSON.stringify({ name: '你好 project' }) });
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { project: { name: '你好 project', path: path.join(await realpath(root), '你好 project') } });
  await assert.rejects(stat(path.join(root, '你好 project', 'nested')), { code: 'ENOENT' }, 'creation is non-recursive');
  assert.equal(http.bridge.calls, 0, 'directory creation does not create a session or issue an RPC');

  const duplicate = await http.request('/api/projects', { method: 'POST', headers, body: JSON.stringify({ name: '你好 project' }) });
  assert.equal(duplicate.status, 409);
  for (const name of ['tokenizer', 'secretary']) {
    const response = await http.request('/api/projects', { method: 'POST', headers, body: JSON.stringify({ name }) });
    assert.equal(response.status, 201, `${name} is an ordinary project name`);
  }
  const competing = await Promise.all(Array.from({ length: 2 }, () => http.request('/api/projects', {
    method: 'POST', headers, body: JSON.stringify({ name: 'racing project' }),
  })));
  assert.deepEqual(competing.map((response) => response.status).sort(), [201, 409], 'exclusive mkdir gives exactly one winner');
  for (const name of ['', '   ', '.', '..', '.hidden', 'a/b', 'a\\b', 'credentials', 'my-api-key', 'my api key project', 'my secret project', 'name\n', '界'.repeat(100)]) {
    const response = await http.request('/api/projects', { method: 'POST', headers, body: JSON.stringify({ name }) });
    assert.equal(response.status, 400, JSON.stringify(name));
  }
  for (const body of [{ name: 'valid', path: '/tmp/elsewhere' }, { name: 'valid', root: '/' }, { name: 'valid', extra: true }]) {
    const response = await http.request('/api/projects', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(response.status, 400);
  }
  const originDenied = await http.request('/api/projects', {
    method: 'POST', headers: { ...headers, origin: 'https://evil.example' }, body: JSON.stringify({ name: 'should-not-exist' }),
  });
  assert.equal(originDenied.status, 403);
  assert.equal(http.bridge.calls, 0);
});

test('project routes reject SSH before touching a nonexistent Web-host root', async (t) => {
  const unavailable = path.join(os.tmpdir(), `projects-ssh-not-created-${process.pid}`);
  await rm(unavailable, { recursive: true, force: true });
  const config = loadConfig({ TRANSPORT: 'ssh', SSH_HOST: 'example.invalid', CODEX_CWD: '/remote/project', PROJECTS_ROOT: unavailable, WEB_AUTH_TOKEN: TOKEN });
  const http = await serve(t, config);
  const headers = { cookie: http.cookie, 'content-type': 'application/json' };
  const listed = await http.request('/api/projects', { headers: { cookie: http.cookie } });
  assert.equal(listed.status, 409);
  assert.match((await listed.json() as { error: string }).error, /SSH.*不会读取 Web 主机文件/);
  const created = await http.request('/api/projects', { method: 'POST', headers, body: JSON.stringify({ name: 'remote-confusion' }) });
  assert.equal(created.status, 409);
  await assert.rejects(stat(unavailable), { code: 'ENOENT' });
  assert.equal(http.bridge.calls, 0);
});

test('project root denies filesystem/system roots and symlink escapes while allowing a real temporary root', async (t) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'projects safety '));
  const root = path.join(parent, 'safe-root');
  const outside = path.join(parent, 'outside');
  const alias = path.join(parent, 'root-alias');
  const parentAlias = path.join(parent, 'parent-alias');
  await mkdir(root);
  await mkdir(outside);
  await symlink(outside, alias);
  await symlink(parent, parentAlias);
  t.after(() => rm(parent, { recursive: true, force: true }));
  const http = await serve(t, localConfig(root));
  for (const forbidden of ['/', '/etc', '/System', '/Users']) {
    await assert.rejects(listProjects(forbidden, '/tmp/default'), (error: unknown) => (error as { statusCode?: number }).statusCode === 403);
  }
  await assert.rejects(listProjects(alias, '/tmp/default'), (error: unknown) => (error as { statusCode?: number }).statusCode === 403);
  await assert.rejects(listProjects(path.join(parentAlias, 'safe-root'), '/tmp/default'), (error: unknown) => (error as { statusCode?: number }).statusCode === 403);
  assert.equal((await listProjects(root, '/tmp/default')).root, await realpath(root));
});

