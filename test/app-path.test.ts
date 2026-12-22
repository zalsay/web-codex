import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { appBasePath, appPath } from '../src/appPath';

test('app API paths stay at the origin root or follow the app subpath', () => {
  assert.equal(appBasePath('http://localhost/'), '');
  assert.equal(appPath('/api/session', 'http://localhost/'), '/api/session');
  assert.equal(appBasePath('https://chat.example.test/codex/'), '/codex');
  assert.equal(appPath('/api/events', 'https://chat.example.test/codex/'), '/codex/api/events');
  assert.equal(appPath('/api/session', 'https://chat.example.test/codex/index.html'), '/codex/api/session');
});

test('app path helper leaves non-root and protocol-relative URLs untouched', () => {
  assert.equal(appPath('images/output.png', 'https://chat.example.test/codex/'), 'images/output.png');
  assert.equal(appPath('//images.example.test/output.png', 'https://chat.example.test/codex/'), '//images.example.test/output.png');
});

test('HTML, Vite, and PWA manifest assets are base-relative for root and subpath hosting', async () => {
  const [html, vite, manifestText] = await Promise.all([
    readFile(new URL('../index.html', import.meta.url), 'utf8'),
    readFile(new URL('../vite.config.ts', import.meta.url), 'utf8'),
    readFile(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'),
  ]);
  const manifest = JSON.parse(manifestText) as { start_url?: string; scope?: string };
  assert.match(vite, /base:\s*['"]\.\/['"]/);
  assert.match(html, /%BASE_URL%theme-init\.js/);
  assert.match(html, /%BASE_URL%favicon\.svg/);
  assert.match(html, /%BASE_URL%manifest\.webmanifest/);
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');
});
