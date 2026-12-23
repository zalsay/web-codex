import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.js';
import { CodexBridge } from '../server/bridge.js';
import { loadConfig } from '../server/config.js';

test('terminal API binds a real PTY to its authenticated session and conversation directory', async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'codex-terminal-'));
  const token = 'terminal-test-secret-0123456789abcdef';
  const config = loadConfig({ TRANSPORT: 'local', CODEX_CWD: cwd, WEB_AUTH_TOKEN: token });
  const bridge = new CodexBridge(config);
  bridge.getStatus = () => ({ state: 'connected', connected: true, transport: 'local', cwd, label: 'test' });
  bridge.getThreadWorkspace = (id) => id === 'thread-one' ? cwd : undefined;
  const app = createApp({ config, bridge, heartbeatMs: 100 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await rm(cwd, { recursive: true, force: true }); });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const login = async () => {
    const response = await fetch(base + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
    });
    return response.headers.get('set-cookie')!.split(';')[0]!;
  };
  const owner = await login();
  const stranger = await login();
  const request = (url: string, cookie: string | undefined, method: string, body?: unknown, origin?: string) =>
    fetch(base + url, {
      method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...(origin ? { Origin: origin } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  const payload = { threadId: 'thread-one', cols: 80, rows: 24 };
  assert.equal((await request('/api/terminals', undefined, 'POST', payload)).status, 401);
  assert.equal((await request('/api/terminals', owner, 'POST', payload, 'https://attacker.invalid')).status, 403);
  assert.equal((await request('/api/terminals', owner, 'POST', { ...payload, threadId: 'other' })).status, 404);
  assert.equal((await request('/api/terminals', owner, 'POST', { ...payload, cols: 0 })).status, 400);

  const create = await request('/api/terminals', owner, 'POST', payload);
  assert.equal(create.status, 201);
  const { id } = await create.json() as { id: string };
  const terminal = `/api/terminals/${id}`;
  assert.equal((await request(terminal + '/events', stranger, 'GET')).status, 404);
  assert.equal((await request(terminal + '/input', stranger, 'POST', { text: 'pwd\n' })).status, 404);
  const events = await request(terminal + '/events', owner, 'GET');
  assert.equal(events.status, 200);
  const reader = events.body!.getReader();
  const output = (async () => {
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('codex-terminal-ok')) {
      const value = await reader.read();
      if (value.done) throw new Error('Terminal stream closed before output');
      text += decoder.decode(value.value, { stream: true });
      if (text.length > 100_000) throw new Error('Unexpected terminal output');
    }
    return text;
  })();
  assert.equal((await request(terminal + '/resize', owner, 'POST', { cols: 90, rows: 30 })).status, 200);
  assert.equal((await request(terminal + '/input', owner, 'POST', { text: 'pwd; printf codex-terminal-ok\\n\n' })).status, 200);
  const text = await Promise.race([output, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Terminal output timed out')), 5000))]);
  assert.match(text, new RegExp(cwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal((await request(terminal, owner, 'DELETE')).status, 200);
  await reader.cancel();
  assert.equal((await request(terminal + '/input', owner, 'POST', { text: 'pwd\n' })).status, 404);
});
