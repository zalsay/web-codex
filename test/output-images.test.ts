import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.js';
import { CodexBridge } from '../server/bridge.js';
import { loadConfig } from '../server/config.js';
import { extractMarkdownImageSources, messageReferencesImage, readOutputImage } from '../server/output-images.js';
import { splitVisualizationMessage } from '../shared/visualization.js';
import type { ThreadDetail } from '../shared/protocol.js';

const TOKEN = '0123456789abcdef0123456789abcdef';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

class FakeImageBridge extends EventEmitter {
  state: 'connected' | 'disconnected' = 'connected';
  transport: 'local' | 'ssh' = 'local';
  previews = 0;
  mutations = 0;
  snapshot: ThreadDetail;
  constructor(cwd: string, messageText: string) {
    super();
    this.snapshot = {
      id: 'thread-1', title: 'snapshot', preview: '', cwd, updatedAt: 1,
      messages: [{ id: 'assistant-1', role: 'assistant', text: messageText, status: 'completed' }],
      activeTurnId: null, approvals: [], readOnly: true,
    };
  }
  setQueueAttachmentGate(): void {}
  getStatus() { return { state: this.state, connected: this.state === 'connected', transport: this.transport, label: 'fake', cwd: '/not-the-thread-cwd' }; }
  async getThreadPreview(id: string) { this.previews += 1; return { ...structuredClone(this.snapshot), id }; }
  snapshotEvents() { return []; }
  cancelQueuedMessagesByOwner(): void { this.mutations += 1; }
  resumeQueuedMessages(): void { this.mutations += 1; }
  async disconnect() { this.state = 'disconnected'; return this.getStatus(); }
}

async function serve(t: { after(callback: () => void | Promise<void>): void }, bridge: FakeImageBridge, transport: 'local' | 'ssh' = 'local') {
  const config = loadConfig({ TRANSPORT: transport, SSH_HOST: transport === 'ssh' ? 'example.invalid' : '', CODEX_CWD: '/not-the-thread-cwd', WEB_AUTH_TOKEN: TOKEN });
  const app = createApp({ config, bridge: bridge as unknown as CodexBridge, heartbeatMs: 60_000 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  return {
    base,
    cookie,
    get: (src: string, extraQuery = '', headers: Record<string, string> = { cookie }, messageId = 'assistant-1') => {
      const query = `messageId=${encodeURIComponent(messageId)}&src=${encodeURIComponent(src)}${extraQuery}`;
      return fetch(`${base}/api/threads/thread-1/image?${query}`, { headers });
    },
    route: (query: string, headers: Record<string, string> = { cookie }) => fetch(`${base}/api/threads/thread-1/image?${query}`, { headers }),
  };
}

test('Markdown source extraction grants only exact image/link destinations, including references and encoded spaces', () => {
  const markdown = [
    '![a](<images/screenshot one.png>)',
    '[linked image](images/output.webp "title")',
    '![ref][plot]',
    '[plot]: file:///tmp/picture%20one.jpeg',
    '`![code](/etc/passwd.png)`',
    'plain mention: /tmp/secret.png',
    '![remote](https://example.test/image.png)',
  ].join('\n');
  assert.deepEqual(extractMarkdownImageSources(markdown), [
    'images/screenshot one.png', 'images/output.webp', 'file:///tmp/picture%20one.jpeg', 'https://example.test/image.png',
  ]);
  assert.equal(messageReferencesImage(markdown, 'images/screenshot%20one.png'), true);
  assert.equal(messageReferencesImage(markdown, '/tmp/secret.png'), false);
  assert.equal(messageReferencesImage('A code mention /tmp/secret.png and plain text.', '/tmp/secret.png'), false);
  assert.equal(messageReferencesImage('    ![indented code](/etc/passwd.png)\n![real](images/ok.png)', '/etc/passwd.png'), false);
  const adversarial = `${'['.repeat(120_000)} plain mention /etc/passwd.png`;
  assert.equal(messageReferencesImage(adversarial, '/etc/passwd.png'), false, 'unbalanced Markdown brackets are scanned linearly and do not authorize arbitrary data');
  const balanced = `${'['.repeat(60_000)}${']'.repeat(60_000)} plain mention /etc/passwd.png`;
  assert.equal(messageReferencesImage(balanced, '/etc/passwd.png'), false, 'large balanced labels are bounded and do not grant arbitrary file reads');
});

test('visualization preview serves only assistant references in an isolated frame', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'output-visualization-'));
  const oldHome = process.env.HOME;
  process.env.HOME = await realpath(home);
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    await rm(home, { recursive: true, force: true });
  });
  const directory = path.join(process.env.HOME, 'visualizations');
  await mkdir(directory, { mode: 0o700 });
  const source = path.join(directory, 'chart.html');
  const link = path.join(directory, 'linked.html');
  const outside = path.join(process.env.HOME, 'outside.html');
  await writeFile(source, '<div>Chart</div><script>document.body.dataset.loaded = "yes"</script>', { mode: 0o600 });
  await writeFile(outside, '<div>Outside</div>', { mode: 0o600 });
  await symlink(outside, link);
  const marker = (file: string) => `visualize${JSON.stringify({ path: file })}`;
  const reply = `Before\n\n${marker(source)}\n\nAfter\n\n\`\`\`\n${marker(link)}\n\`\`\``;
  assert.equal(splitVisualizationMessage(reply).filter((part) => 'visualization' in part).length, 1);
  const bridge = new FakeImageBridge(process.env.HOME, reply);
  const client = await serve(t, bridge);
  const get = (file: string, headers: Record<string, string> = { cookie: client.cookie }) => {
    const query = new URLSearchParams({ messageId: 'assistant-1', src: file });
    return fetch(`${client.base}/api/threads/thread-1/visualization?${query}`, { headers });
  };
  assert.equal((await get(source, {})).status, 401);
  assert.equal((await get(link)).status, 403);
  const preview = await get(source);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(preview.headers.get('content-security-policy') ?? '', /default-src 'none'.*sandbox allow-scripts$/);
  assert.match(await preview.text(), /<div>Chart<\/div>/);
  bridge.snapshot.messages[0]!.text = [marker(outside), marker(link)].join('\n');
  assert.equal((await get(outside)).status, 403);
  assert.equal((await get(link)).status, 404);
  bridge.snapshot.messages[0]!.text = marker(source);
  bridge.snapshot.messages[0]!.role = 'user';
  assert.equal((await get(source)).status, 403);
});

test('output image endpoint is authenticated, read-only, cwd-scoped, MIME checked, and snapshot-gated', async (t) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'output-images-'));
  const cwd = path.join(parent, 'workspace');
  const outside = path.join(parent, 'outside');
  const tmpAliasDir = path.join('/tmp', `output-images-alias-${path.basename(parent)}`);
  await mkdir(path.join(cwd, 'images'), { recursive: true });
  await Promise.all([mkdir(outside), mkdir(tmpAliasDir)]);
  const spaced = path.join(cwd, 'images', 'screenshot one.png');
  const relative = path.join(cwd, 'images', 'relative.png');
  const badMagic = path.join(cwd, 'images', 'bad.png');
  const wrongExtension = path.join(cwd, 'images', 'mismatch.jpg');
  const oversized = path.join(cwd, 'images', 'large.png');
  const outsideImage = path.join(outside, 'outside.png');
  const tmpAliasImage = path.join(tmpAliasDir, 'tmp.png');
  await writeFile(spaced, PNG);
  await writeFile(relative, PNG);
  await writeFile(badMagic, '<html>not an image</html>');
  await writeFile(wrongExtension, PNG);
  await writeFile(oversized, Buffer.alloc(20 * 1024 * 1024 + 1, 0x41));
  await writeFile(outsideImage, PNG);
  await writeFile(tmpAliasImage, PNG);
  const canonicalOsTempImage = await realpath(outsideImage);
  const canonicalTmpAliasImage = await realpath(tmpAliasImage);
  await symlink(outsideImage, path.join(cwd, 'images', 'linked.png'));
  await writeFile(path.join(cwd, '.env.png'), PNG);
  await writeFile(path.join(cwd, 'credentials.png'), PNG);
  t.after(async () => { await rm(parent, { recursive: true, force: true }); await rm(tmpAliasDir, { recursive: true, force: true }); });

  const bridge = new FakeImageBridge(cwd, [
    '![space](<images/screenshot one.png>)',
    '![relative](images/relative.png)',
    '![leading dot](./images/relative.png)',
    '![file](<file://' + spaced + '>)',
    '![sandbox](<sandbox:' + spaced + '>)',
    '![temporary](<' + outsideImage + '>)',
    '![canonical os temp](<' + canonicalOsTempImage + '>)',
    '![tmp alias](<' + tmpAliasImage + '>)',
    '![canonical tmp](<' + canonicalTmpAliasImage + '>)',
    '[linked](images/bad.png)',
    '![mismatch](images/mismatch.jpg)',
    '![large](images/large.png)',
    '![symlink](images/linked.png)',
    '![dotenv](' + path.join(cwd, '.env.png') + ')',
    '![credential](' + path.join(cwd, 'credentials.png') + ')',
    '![outside](' + outsideImage + ')',
    '![outside root](/etc/passwd.png)',
    '![traversal](images/../images/relative.png)',
    'Text mentions /etc/passwd.png without a Markdown image.',
  ].join('\n'));
  const http = await serve(t, bridge);
  const unauth = await http.get('images/relative.png', '', {});
  assert.equal(unauth.status, 401);
  assert.equal(bridge.previews, 0);

  for (const source of [
    'images/screenshot%20one.png', 'images/relative.png', './images/relative.png',
    `file://${spaced.replaceAll(' ', '%20')}`, `sandbox:${spaced.replaceAll(' ', '%20')}`,
    outsideImage, canonicalOsTempImage, tmpAliasImage, canonicalTmpAliasImage,
  ]) {
    const response = await http.get(source);
    assert.equal(response.status, 200, source);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);
  }

  for (const [source, status] of [
    ['images/not-mentioned.png', 403],
    [`sandbox:${path.join(parent, 'outside', '..', 'outside', 'outside.png')}`, 403],
    ['/etc/passwd.png', 403],
    ['images/bad.png', 415],
    ['images/mismatch.jpg', 415],
    ['images/large.png', 413],
    ['images/linked.png', 403],
    [path.join(cwd, '.env.png'), 403],
    [path.join(cwd, 'credentials.png'), 403],
    ['images/../images/relative.png', 403],
    ['https://example.test/remote.png', 403],
  ] as const) {
    const response = await http.get(source);
    assert.equal(response.status, status, source);
    const body = await response.text();
    assert.ok(!body.includes('PNG') && !body.includes(cwd) && !body.includes(TOKEN), `error response leaked image data or paths: ${source}`);
  }
  assert.equal((await http.get('images/relative.png', '', { cookie: http.cookie }, 'user-1')).status, 403, 'only assistant messages authorize image reads');
  assert.equal((await http.get('images/relative.png', '', { cookie: http.cookie }, 'missing')).status, 403, 'message ID must match');
  assert.equal((await http.get('images/relative.png', '&src=images%2Frelative.png')).status, 400, 'duplicate source parameter rejected');
  assert.equal((await http.route('messageId=assistant-1&src=%ZZ')).status, 400, 'malformed percent encoding rejected');
  assert.equal((await http.route('messageId=assistant-1&src=images%2Frelative.png&root=%2F')).status, 400, 'unexpected root parameter rejected');
  assert.equal((await http.get('images/relative.png', '', {}, 'assistant-1')).status, 401);
  assert.ok(bridge.previews > 0);
  assert.equal(bridge.mutations, 0, 'image reads do not call thread start/resume/write, queue, or disconnect mutations');
  assert.deepEqual(await readFile(relative), PNG, 'source image remains unchanged');
});

test('output image route rejects invalid requests before snapshot, disconnected sessions, SSH, and unsafe cwd roots', async (t) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'output-images-state-'));
  const cwd = path.join(parent, 'workspace');
  await mkdir(cwd);
  t.after(() => rm(parent, { recursive: true, force: true }));
  const bridge = new FakeImageBridge(cwd, '![image](image.png)');
  const local = await serve(t, bridge);
  assert.equal((await local.route('messageId=a&src=x&src=y')).status, 400);
  assert.equal(bridge.previews, 0, 'invalid parameters do not trigger a Codex thread snapshot');
  bridge.state = 'disconnected';
  assert.equal((await local.get('image.png')).status, 409);
  assert.equal(bridge.previews, 0, 'disconnected guard runs before thread snapshot');

  const sshBridge = new FakeImageBridge(cwd, '![image](image.png)');
  sshBridge.transport = 'ssh';
  const ssh = await serve(t, sshBridge, 'ssh');
  assert.equal((await ssh.get('image.png')).status, 409);
  assert.equal(sshBridge.previews, 0, 'SSH guard prevents any Web-host filesystem access');

  const rootBridge = new FakeImageBridge('/', '![image](/tmp/image.png)');
  assert.equal((await readOutputImage('/', '/tmp/image.png').catch((error: unknown) => (error as { statusCode?: number }).statusCode)), 403,
    'filesystem root cwd cannot be used to grant broad filesystem access');
  assert.equal(rootBridge.mutations, 0);
});
