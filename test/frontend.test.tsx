import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFile } from 'node:fs/promises';
import { StrictMode } from 'react';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE, MAX_MESSAGE_ATTACHMENT_BYTES, type Approval, type ConnectionStatus, type ModelOption, type QueuedMessage, type ThreadDetail, type ThreadSummary } from '../shared/protocol';

const dom = new JSDOM('<!doctype html><html><head><meta name="theme-color" content="#ffffff" /></head><body></body></html>', { url: 'http://localhost/', runScripts: 'outside-only' });
for (const [name, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  localStorage: dom.window.localStorage,
  HTMLElement: dom.window.HTMLElement,
  Node: dom.window.Node,
  Event: dom.window.Event,
  File: dom.window.File,
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  getComputedStyle: dom.window.getComputedStyle,
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
const initialClipboardDescriptor = Object.getOwnPropertyDescriptor(dom.window.navigator, 'clipboard');
const initialExecCommandDescriptor = Object.getOwnPropertyDescriptor(dom.window.document, 'execCommand');
const nativeWindowSetTimeout = dom.window.setTimeout.bind(dom.window);
const nativeWindowClearTimeout = dom.window.clearTimeout.bind(dom.window);
let fakeSidebarPollClock = false;
let nextFakeSidebarPollTimer = 100_000;
let fakeSidebarPollTimers = new Map<number, () => void>();
let documentHidden = false;
Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => documentHidden });
const { act, cleanup, fireEvent, render, screen, waitFor, within } = await import('@testing-library/react');
const themeInitScript = await readFile(new URL('../public/theme-init.js', import.meta.url), 'utf8');
const responsiveStyles = await readFile(new URL('../src/styles.css', import.meta.url), 'utf8');
const TOUCH_KEYBOARD_QUERY = '(pointer: coarse) and (hover: none)';

let narrow = false;
let workspaceOverlay = false;
let touchKeyboard = false;
const layoutMediaListeners = new Set<(event: MediaQueryListEvent) => void>();
const workspaceMediaListeners = new Set<(event: MediaQueryListEvent) => void>();
const layoutMedia = {
  get matches() { return narrow; },
  media: '(max-width: 959px)',
  onchange: null,
  addEventListener(_type: string, listener: (event: MediaQueryListEvent) => void) { layoutMediaListeners.add(listener); },
  removeEventListener(_type: string, listener: (event: MediaQueryListEvent) => void) { layoutMediaListeners.delete(listener); },
  addListener(listener: (event: MediaQueryListEvent) => void) { layoutMediaListeners.add(listener); },
  removeListener(listener: (event: MediaQueryListEvent) => void) { layoutMediaListeners.delete(listener); },
  dispatchEvent() { return true; },
};
const workspaceMedia = {
  get matches() { return workspaceOverlay || narrow; },
  media: '(max-width: 1279px)',
  onchange: null,
  addEventListener(_type: string, listener: (event: MediaQueryListEvent) => void) { workspaceMediaListeners.add(listener); },
  removeEventListener(_type: string, listener: (event: MediaQueryListEvent) => void) { workspaceMediaListeners.delete(listener); },
  addListener(listener: (event: MediaQueryListEvent) => void) { workspaceMediaListeners.add(listener); },
  removeListener(listener: (event: MediaQueryListEvent) => void) { workspaceMediaListeners.delete(listener); },
  dispatchEvent() { return true; },
};
let systemDark = false;
const themeMediaListeners = new Set<(event: MediaQueryListEvent) => void>();
const themeMedia = {
  get matches() { return systemDark; },
  media: '(prefers-color-scheme: dark)',
  onchange: null,
  addEventListener(_type: string, listener: (event: MediaQueryListEvent) => void) { themeMediaListeners.add(listener); },
  removeEventListener(_type: string, listener: (event: MediaQueryListEvent) => void) { themeMediaListeners.delete(listener); },
  addListener(listener: (event: MediaQueryListEvent) => void) { themeMediaListeners.add(listener); },
  removeListener(listener: (event: MediaQueryListEvent) => void) { themeMediaListeners.delete(listener); },
  dispatchEvent() { return true; },
};
Object.defineProperty(dom.window, 'matchMedia', {
  configurable: true,
  value: (query: string) => query === '(prefers-color-scheme: dark)' ? themeMedia : query === layoutMedia.media ? layoutMedia : query === workspaceMedia.media ? workspaceMedia : query === TOUCH_KEYBOARD_QUERY ? ({
    get matches() { return touchKeyboard; }, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return true; },
  }) : ({
    matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return true; },
  }),
});

function extractCssBlock(source: string, selector: string) {
  const selectorIndex = source.indexOf(selector);
  assert.notEqual(selectorIndex, -1, `expected CSS block ${selector}`);
  const openingBrace = source.indexOf('{', selectorIndex);
  let depth = 0;
  for (let index = openingBrace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) return source.slice(openingBrace + 1, index);
  }
  throw new Error(`unclosed CSS block ${selector}`);
}

async function setNarrowLayout(value: boolean) {
  narrow = value;
  await act(async () => {
    for (const listener of [...layoutMediaListeners]) {
      listener({ matches: value, media: layoutMedia.media, onchange: null } as unknown as MediaQueryListEvent);
    }
    for (const listener of [...workspaceMediaListeners]) {
      listener({ matches: workspaceOverlay || value, media: workspaceMedia.media, onchange: null } as unknown as MediaQueryListEvent);
    }
  });
}

async function setWorkspaceOverlay(value: boolean) {
  workspaceOverlay = value;
  await act(async () => {
    for (const listener of [...workspaceMediaListeners]) {
      listener({ matches: value || narrow, media: workspaceMedia.media, onchange: null } as unknown as MediaQueryListEvent);
    }
  });
}

function setSystemDark(value: boolean) {
  systemDark = value;
  for (const listener of [...themeMediaListeners]) {
    listener({ matches: value, media: themeMedia.media, onchange: null } as unknown as MediaQueryListEvent);
  }
}

type RequestRecord = { url: string; method: string; body?: Record<string, unknown>; rawBody?: unknown; headers?: HeadersInit; credentials?: RequestCredentials; signal?: AbortSignal | null };
let requests: RequestRecord[] = [];
let authenticated = true;
let sessionHandler: (() => Promise<ReturnType<typeof response>>) | null = null;
let status: ConnectionStatus;
let threadList: ThreadSummary[];
let threadListNextCursor: string | null;
let threadHistoryPage: ThreadSummary[];
let threadDetail: ThreadDetail | null;
let approvals: Approval[];
let configuredCwd = '/Users/test/Projects/demo';
let onCreateThread: (() => ThreadDetail) | null;
let nextAttachmentId = 0;
let attachmentUploadStatus = 201;
let messagePostStatus = 200;
let modelsPayload: { models: Array<{ id: string; model: string; displayName: string; description: string; isDefault: boolean; defaultReasoningEffort: string; supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>; serviceTiers?: Array<{ id: string; name: string; description: string }>; inputModalities?: string[] }> } = { models: [] };
let queuePayload: unknown = null;
let threadDetailHandler: ((url: string) => Promise<ReturnType<typeof response>>) | null = null;
let threadStatusHandler: ((url: string, signal: AbortSignal | null) => Promise<ReturnType<typeof response>>) | null = null;
let attachmentUploadHandler: (() => Promise<ReturnType<typeof response>>) | null = null;
let messagePostHandler: (() => Promise<ReturnType<typeof response>>) | null = null;
let steerHandler: (() => Promise<ReturnType<typeof response>>) | null = null;
let interruptHandler: (() => Promise<ReturnType<typeof response>>) | null = null;
let createThreadHandler: (() => Promise<ReturnType<typeof response>>) | null = null;
let threadDeleteHandler: (() => Promise<ReturnType<typeof response>>) | null = null;
let forkHandler: ((signal: AbortSignal | null) => Promise<ReturnType<typeof response>>) | null = null;
let workspaceDirectoryHandler: ((signal: AbortSignal | null, url: string) => Promise<ReturnType<typeof response>>) | null = null;
let workspaceFileHandler: ((signal: AbortSignal | null, url: string) => Promise<ReturnType<typeof response>>) | null = null;
let projectListHandler: (() => Promise<ReturnType<typeof response>>) | null = null;
let projectCreateHandler: ((name: string) => Promise<ReturnType<typeof response>>) | null = null;
let objectUrlNumber = 0;
let createdObjectUrls: string[] = [];
let revokedObjectUrls: string[] = [];
let confirmPrompts: string[] = [];

class FakeEventSource {
  static latest: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  closed = false;
  constructor(public url: string) { FakeEventSource.latest = this; }
  close() { this.closed = true; }
  emit(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }); }
}

Object.assign(globalThis, { EventSource: FakeEventSource });

function summary(id: string, title = '测试对话'): ThreadSummary {
  return { id, title, preview: '最近一条消息', cwd: configuredCwd, updatedAt: Date.now() };
}

function detail(id: string, messages: ThreadDetail['messages'] = [], pending: Approval[] = approvals): ThreadDetail {
  const thread = summary(id);
  return { ...thread, messages, activeTurnId: null, approvals: pending };
}

function response(payload: unknown, statusCode = 200) {
  return { ok: statusCode >= 200 && statusCode < 300, status: statusCode, json: async () => payload };
}

function historyPointer(type: string, x: number, y: number, pointerType = 'touch', pointerId = 1) {
  const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    pointerId: { value: pointerId }, pointerType: { value: pointerType }, isPrimary: { value: true },
    clientX: { value: x }, clientY: { value: y },
  });
  return event;
}

function deferredResponse() {
  let resolve!: (value: ReturnType<typeof response>) => void;
  const promise = new Promise<ReturnType<typeof response>>((done) => { resolve = done; });
  return { promise, resolve };
}

function installFakeSidebarPollClock() {
  fakeSidebarPollClock = true;
  fakeSidebarPollTimers = new Map();
  Object.defineProperty(dom.window, 'setTimeout', {
    configurable: true,
    value: (handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (fakeSidebarPollClock && delay === 3_000 && typeof handler === 'function') {
        const id = nextFakeSidebarPollTimer++;
        fakeSidebarPollTimers.set(id, () => handler(...args));
        return id;
      }
      return nativeWindowSetTimeout(handler, delay, ...args);
    },
  });
  Object.defineProperty(dom.window, 'clearTimeout', {
    configurable: true,
    value: (id: number) => {
      if (fakeSidebarPollTimers.delete(Number(id))) return;
      return nativeWindowClearTimeout(id);
    },
  });
}

function restoreFakeSidebarPollClock() {
  fakeSidebarPollClock = false;
  fakeSidebarPollTimers.clear();
  Object.defineProperty(dom.window, 'setTimeout', { configurable: true, value: nativeWindowSetTimeout });
  Object.defineProperty(dom.window, 'clearTimeout', { configurable: true, value: nativeWindowClearTimeout });
}

async function fireSidebarPollTimer() {
  const first = fakeSidebarPollTimers.entries().next().value as [number, () => void] | undefined;
  assert.ok(first, 'a sidebar status poll should be scheduled');
  fakeSidebarPollTimers.delete(first[0]);
  await act(async () => { first[1](); await Promise.resolve(); });
}

async function openDirectConversation(messages: ThreadDetail['messages'] = [], strictMode = false) {
  threadList = [summary('direct-thread', '直接发送测试')];
  threadDetail = detail('direct-thread', messages);
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'direct-thread');
  render(strictMode ? <StrictMode><App /></StrictMode> : <App />);
  await screen.findByRole('log', { name: '对话消息' });
}

async function openQueuedConversation(messages: ThreadDetail['messages'] = [], attachments: QueuedMessage['attachments'] = []) {
  const queuedMessage: QueuedMessage = {
    id: 'queued-guide',
    text: '引导同一条消息',
    attachments,
    mode: 'full-access',
    status: 'queued',
    createdAt: Date.now(),
  };
  threadList = [summary('direct-thread', '队列引导测试')];
  threadDetail = { ...detail('direct-thread', messages), activeTurnId: 'turn-running', queuedMessages: [queuedMessage] };
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'direct-thread');
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  return queuedMessage;
}

function guideFirstQueuedMessage() {
  fireEvent.click(screen.getByRole('button', { name: '引导第一条队列消息' }));
}

function submitDirect(text: string) {
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: text } });
  fireEvent.submit(dom.window.document.querySelector('.composer')!);
}

function directBubbles() {
  return [...dom.window.document.querySelectorAll('[role="log"] .user-message')];
}

function makeFile(name: string, size = 4, type = 'text/plain') {
  return new dom.window.File([new Uint8Array(size)], name, { type });
}

function chooseFiles(files: File[]) {
  fireEvent.change(screen.getByLabelText('选择附件'), { target: { files } });
}

function fireClipboardPaste(textarea: HTMLTextAreaElement, options: { items?: File[]; files?: File[]; text?: string; html?: string }) {
  const items = (options.items || []).map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file }));
  const clipboardData = {
    items,
    files: options.files || [],
    getData: (type: string) => type === 'text/plain' ? options.text || '' : type === 'text/html' ? options.html || '' : '',
  } as unknown as DataTransfer;
  const event = new dom.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { configurable: true, value: clipboardData });
  act(() => { textarea.dispatchEvent(event); });
  return event.defaultPrevented;
}

function setupFetch() {
  requests = [];
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const route = url.replace(/^\/(?:u22-)?codex(?=\/)/, '');
      const method = init?.method || 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      requests.push({ url, method, body, rawBody: init?.body, headers: init?.headers, credentials: init?.credentials, signal: init?.signal });
      if (route === '/api/session') return sessionHandler ? sessionHandler() : response({ authenticated, requiresToken: true });
      if (route === '/api/login' && method === 'POST') { authenticated = true; return response({ ok: true }); }
      if (route === '/api/logout' && method === 'POST') { authenticated = false; return response({ ok: true }); }
      if (route === '/api/status') return response(status);
      if (route.startsWith('/api/threads/status?') && method === 'GET') return threadStatusHandler
        ? threadStatusHandler(route, init?.signal || null)
        : response({ statuses: [] });
      if (route === '/api/models') return response(modelsPayload);
      if (route === '/api/projects' && method === 'GET') return projectListHandler ? projectListHandler() : response({
        root: '/Users/test/Projects', defaultPath: configuredCwd, truncated: false,
        projects: [{ name: 'demo', path: configuredCwd }, { name: '第二个项目', path: '/Users/test/Projects/第二个项目' }],
      });
      if (route === '/api/projects' && method === 'POST') return projectCreateHandler ? projectCreateHandler(String(body?.name || '')) : response({
        project: { name: String(body?.name || ''), path: `/Users/test/Projects/${body?.name || ''}` },
      }, 201);
      if (/^\/api\/threads(?:\?|$)/.test(route) && method === 'GET') {
        const cursor = new URL(route, 'http://localhost').searchParams.get('cursor');
        return cursor
          ? response({ threads: threadHistoryPage, nextCursor: null })
          : response({ threads: threadList, nextCursor: threadListNextCursor });
      }
      if (route === '/api/threads' && method === 'POST') {
        if (createThreadHandler) return createThreadHandler();
        const created = onCreateThread?.() || detail('new-thread', []);
        threadDetail = created;
        threadList = [summary(created.id), ...threadList];
        return response(created);
      }
      if (/^\/api\/threads\/[^/]+\/fork$/.test(route) && method === 'POST') return forkHandler ? forkHandler(init?.signal || null) : response(detail('new-thread', [{ id: 'inherited', role: 'assistant', text: '继承的主对话' }]));
      if (/^\/api\/threads\/[^/]+\/files(?:\?|$)/.test(route) && method === 'GET') return workspaceDirectoryHandler ? workspaceDirectoryHandler(init?.signal || null, route) : response({ path: '', truncated: false, entries: [] });
      if (/^\/api\/threads\/[^/]+\/file\?/.test(route) && method === 'GET') return workspaceFileHandler ? workspaceFileHandler(init?.signal || null, route) : response({ path: 'README.md', content: '# 示例', size: 7 });
      if (route === '/api/attachments' && method === 'POST') {
        if (attachmentUploadHandler) return attachmentUploadHandler();
        if (attachmentUploadStatus !== 201) return response({ error: 'upload rejected' }, attachmentUploadStatus);
        nextAttachmentId += 1;
        return response({ id: `attachment-${nextAttachmentId}`, name: 'uploaded-file', size: 12, mimeType: 'application/octet-stream', kind: 'file' }, 201);
      }
      if (route.startsWith('/api/attachments/') && method === 'DELETE') return response({ ok: true });
      if (/^\/api\/threads\/[^/]+$/.test(route) && method === 'DELETE') return threadDeleteHandler ? threadDeleteHandler() : response({ ok: true });
      if (/^\/api\/threads\/[^/]+$/.test(route) && method === 'PATCH') return response({ title: body?.title });
      if (route.startsWith('/api/threads/') && method === 'GET') return threadDetailHandler ? threadDetailHandler(route) : threadDetail ? response(threadDetail) : response({ error: 'not found' }, 404);
      if (route.endsWith('/messages') && method === 'POST') return messagePostHandler ? messagePostHandler() : messagePostStatus === 200 ? response({ turnId: 'turn-1' }) : response({ error: 'message rejected' }, messagePostStatus);
      if (route.endsWith('/queue') && method === 'POST') return response(queuePayload || { queuedMessage: { id: 'queue-1', text: body?.text || '', mode: body?.mode || 'full-access', status: 'queued', createdAt: Date.now() } });
      if (/\/queue\/[^/]+\/steer$/.test(route) && method === 'POST') return steerHandler ? steerHandler() : response({ turnId: body?.expectedTurnId || 'turn-running' });
      if (/\/queue\/[^/]+$/.test(route) && method === 'DELETE') return response({ ok: true });
      if (/\/queue\/[^/]+$/.test(route) && method === 'PATCH') return response({ queuedMessage: { id: route.split('/').at(-1), text: body?.text || '', mode: 'full-access', status: 'queued', createdAt: Date.now() } });
      if (route.endsWith('/interrupt') && method === 'POST') return interruptHandler ? interruptHandler() : response({ ok: true });
      if (route.startsWith('/api/approvals/') && method === 'POST') return response({ ok: true });
      if (route === '/api/connect' && method === 'POST') { status = { ...status, state: 'connected', connected: true }; return response(status); }
      if (route === '/api/disconnect' && method === 'POST') { status = { ...status, state: 'disconnected', connected: false }; return response(status); }
      return response({ error: `unhandled ${method} ${url}` }, 404);
    },
  });
}

let App: typeof import('../src/App').default;
beforeEach(async () => {
  cleanup();
  dom.reconfigure({ url: 'http://localhost/' });
  if (initialClipboardDescriptor) Object.defineProperty(dom.window.navigator, 'clipboard', initialClipboardDescriptor);
  else Reflect.deleteProperty(dom.window.navigator, 'clipboard');
  if (initialExecCommandDescriptor) Object.defineProperty(dom.window.document, 'execCommand', initialExecCommandDescriptor);
  else Reflect.deleteProperty(dom.window.document, 'execCommand');
  narrow = false;
  workspaceOverlay = false;
  touchKeyboard = false;
  documentHidden = false;
  Object.defineProperty(dom.window.navigator, 'maxTouchPoints', { configurable: true, value: 0 });
  layoutMediaListeners.clear();
  workspaceMediaListeners.clear();
  systemDark = false;
  themeMediaListeners.clear();
  authenticated = true;
  sessionHandler = null;
  confirmPrompts = [];
  Object.defineProperty(dom.window, 'confirm', { configurable: true, value: (message: string) => { confirmPrompts.push(message); throw new Error('Native confirmation must not be used'); } });
  configuredCwd = '/Users/test/Projects/demo';
  status = { state: 'connected', connected: true, transport: 'ssh', label: '开发 Mac', cwd: configuredCwd };
  threadList = [];
  threadListNextCursor = null;
  threadHistoryPage = [];
  threadDetail = null;
  approvals = [];
  onCreateThread = null;
  nextAttachmentId = 0;
  attachmentUploadStatus = 201;
  messagePostStatus = 200;
  modelsPayload = { models: [] };
  queuePayload = null;
  threadDetailHandler = null;
  threadStatusHandler = null;
  attachmentUploadHandler = null;
  messagePostHandler = null;
  steerHandler = null;
  interruptHandler = null;
  createThreadHandler = null;
  threadDeleteHandler = null;
  forkHandler = null;
  workspaceDirectoryHandler = null;
  workspaceFileHandler = null;
  projectListHandler = null;
  projectCreateHandler = null;
  objectUrlNumber = 0;
  createdObjectUrls = [];
  revokedObjectUrls = [];
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => { const url = `blob:test-${++objectUrlNumber}`; createdObjectUrls.push(url); return url; } });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: (url: string) => { revokedObjectUrls.push(url); } });
  FakeEventSource.latest = null;
  dom.window.localStorage.clear();
  delete dom.window.document.documentElement.dataset.theme;
  dom.window.document.documentElement.style.colorScheme = '';
  dom.window.document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#ffffff');
  dom.window.eval(themeInitScript);
  setupFetch();
  App = (await import('../src/App')).default;
});

afterEach(() => {
  cleanup();
  restoreFakeSidebarPollClock();
  dom.reconfigure({ url: 'http://localhost/' });
  themeMediaListeners.clear();
  if (initialClipboardDescriptor) Object.defineProperty(dom.window.navigator, 'clipboard', initialClipboardDescriptor);
  else Reflect.deleteProperty(dom.window.navigator, 'clipboard');
  if (initialExecCommandDescriptor) Object.defineProperty(dom.window.document, 'execCommand', initialExecCommandDescriptor);
  else Reflect.deleteProperty(dom.window.document, 'execCommand');
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: undefined });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: undefined });
});

test('login submits the token to the login endpoint without retaining it in local storage', async () => {
  authenticated = false;
  render(<App />);
  const tokenInput = await screen.findByLabelText('访问令牌');
  assert.match(screen.getByText(/令牌仅用于登录本服务/).textContent || '', /不会由应用保存在浏览器中/);
  fireEvent.change(tokenInput, { target: { value: 'private-token-abc' } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));

  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const login = requests.find((request) => request.url === '/api/login');
  assert.equal(login?.body?.token, 'private-token-abc');
  assert.equal(dom.window.localStorage.getItem('token'), null);
  assert.equal(dom.window.localStorage.getItem('private-token-abc'), null);
});

test('API, stream, and attachment requests stay inside a stripped reverse-proxy subpath', async () => {
  dom.reconfigure({ url: 'https://chat.example.test/codex/' });
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });

  await waitFor(() => assert.equal(FakeEventSource.latest?.url, '/codex/api/events'));
  assert.ok(requests.length > 0);
  assert.ok(requests.every((request) => request.url.startsWith('/codex/api/')), `unexpected unprefixed requests: ${requests.map((request) => request.url).join(', ')}`);
  assert.ok(requests.every((request) => request.credentials === 'same-origin'), 'API requests retain same-origin cookie behavior');

  chooseFiles([makeFile('subpath.txt')]);
  await waitFor(() => assert.ok(requests.some((request) => request.url === '/codex/api/attachments' && request.method === 'POST')));
  const upload = requests.find((request) => request.url === '/codex/api/attachments' && request.method === 'POST');
  assert.equal(upload?.credentials, 'same-origin');
  assert.equal(new Headers(upload?.headers).get('x-file-name'), 'subpath.txt');
});

test('portal Mac Chat never prompts for a local token and reconnects through the gateway', async () => {
  dom.reconfigure({ url: 'https://chat.example.test/codex/' });
  authenticated = false;
  render(<App />);
  await screen.findByRole('alert', { name: '' });
  assert.equal(screen.queryByLabelText('访问令牌'), null);
  assert.equal(screen.getByRole('link', { name: '返回门户登录' }).getAttribute('href'), '/portal/login/');

  authenticated = true;
  fireEvent.click(screen.getByRole('button', { name: '重试连接' }));
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  assert.equal(requests.filter((request) => request.url === '/codex/api/session').length, 2);
  assert.ok(!requests.some((request) => request.url.endsWith('/api/login')));
});

test('theme bootstrap runs before React and the preference survives login, new chat, logout, and remount', async () => {
  authenticated = false;
  dom.window.localStorage.setItem('mac-chat-theme', 'dark');
  dom.window.document.documentElement.dataset.theme = 'light';
  dom.window.document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#ffffff');
  dom.window.eval(themeInitScript);
  assert.equal(dom.window.document.documentElement.dataset.theme, 'dark');
  assert.equal(dom.window.document.documentElement.style.colorScheme, 'dark');
  assert.equal(dom.window.document.querySelector('meta[name="theme-color"]')?.getAttribute('content'), '#171918');

  const firstRender = render(<App />);
  const tokenInput = await screen.findByLabelText('访问令牌');
  fireEvent.click(screen.getByRole('button', { name: '切换到浅色主题' }));
  assert.equal(dom.window.document.documentElement.dataset.theme, 'light');
  assert.equal(dom.window.localStorage.getItem('mac-chat-theme'), 'light');

  fireEvent.change(tokenInput, { target: { value: 'private-token-abc' } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(screen.getByRole('button', { name: '切换到深色主题' }));
  assert.equal(dom.window.document.documentElement.dataset.theme, 'dark');
  assert.equal(dom.window.localStorage.getItem('mac-chat-theme'), 'dark');

  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.topbar-new')!);
  assert.equal(dom.window.document.documentElement.dataset.theme, 'dark', 'new chat does not reset appearance');
  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  const dialog = await screen.findByRole('dialog', { name: '连接与设置' });
  assert.equal(dialog.getAttribute('aria-modal'), 'true');
  const darkOption = screen.getByRole('radio', { name: '深色' }) as HTMLInputElement;
  const systemOption = screen.getByRole('radio', { name: '跟随系统' }) as HTMLInputElement;
  assert.equal(darkOption.checked, true);
  assert.equal(systemOption.checked, false);

  const close = screen.getByRole('button', { name: '关闭设置' });
  close.focus();
  assert.ok(dom.window.document.activeElement === close, 'the close control is a focusable first item');
  fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
  assert.ok(dom.window.document.activeElement === screen.getByRole('button', { name: '退出此浏览器' }), 'focus wraps from the first control to the last');
  fireEvent.keyDown(window, { key: 'Tab' });
  assert.ok(dom.window.document.activeElement === close, 'focus wraps from the last control to the first');
  fireEvent.click(screen.getByRole('button', { name: '退出此浏览器' }));
  await screen.findByLabelText('访问令牌');
  assert.equal(dom.window.document.documentElement.dataset.theme, 'dark', 'logout keeps the selected theme');
  assert.equal(dom.window.localStorage.getItem('mac-chat-theme'), 'dark');

  firstRender.unmount();
  render(<App />);
  await screen.findByLabelText('访问令牌');
  assert.equal(dom.window.document.documentElement.dataset.theme, 'dark', 'a fresh app mount restores the saved theme');
  assert.ok(screen.getByRole('button', { name: '切换到浅色主题' }), 'the login screen retains its quick toggle');
});

test('the display name updates the page, survives remount, and is scoped to the web entry', async () => {
  const portalUrl = 'https://chat.example.test/u22-codex/';
  const name = '团队 Codex 工作台';
  dom.reconfigure({ url: portalUrl });

  const first = render(<App />);
  await screen.findByRole('button', { name: 'Mac Chat' });
  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  const settings = screen.getByRole('dialog', { name: '连接与设置' });
  fireEvent.change(within(settings).getByLabelText('显示名称'), { target: { value: ` ${name} ` } });
  assert.ok(within(settings).getByText(name, { exact: true }));
  assert.equal(document.title, name);
  fireEvent.click(within(settings).getByRole('button', { name: '关闭设置' }));
  assert.ok(screen.getByRole('button', { name }));
  first.unmount();

  dom.reconfigure({ url: 'https://chat.example.test/codex/' });
  const otherEntry = render(<App />);
  await screen.findByRole('button', { name: 'Mac Chat' });
  otherEntry.unmount();

  dom.reconfigure({ url: portalUrl });
  const restored = render(<App />);
  await screen.findByRole('button', { name });
  assert.equal(document.title, name);
  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  const input = screen.getByLabelText<HTMLInputElement>('显示名称');
  assert.equal(input.value, name);
  fireEvent.change(input, { target: { value: '' } });
  assert.equal(document.title, 'Mac Chat');
  fireEvent.click(screen.getByRole('button', { name: '关闭设置' }));
  assert.ok(screen.getByRole('button', { name: 'Mac Chat' }));
  restored.unmount();

  render(<App />);
  await screen.findByRole('button', { name: 'Mac Chat' });
});

test('system mode follows live preference changes and manual settings stop listening', async () => {
  setSystemDark(true);
  dom.window.eval(themeInitScript);
  assert.equal(dom.window.document.documentElement.dataset.theme, 'dark', 'bootstrap follows system preference before mount');
  assert.equal(dom.window.document.querySelector('meta[name="theme-color"]')?.getAttribute('content'), '#171918');

  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  assert.equal(themeMediaListeners.size, 1, 'system mode installs one media listener');
  await act(async () => { setSystemDark(false); });
  assert.equal(dom.window.document.documentElement.dataset.theme, 'light');
  assert.equal(dom.window.document.querySelector('meta[name="theme-color"]')?.getAttribute('content'), '#ffffff');
  await act(async () => { setSystemDark(true); });
  assert.equal(dom.window.document.documentElement.dataset.theme, 'dark');

  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  assert.equal((screen.getByRole('radio', { name: '跟随系统' }) as HTMLInputElement).checked, true);
  fireEvent.click(screen.getByRole('radio', { name: '浅色' }));
  assert.equal(dom.window.document.documentElement.dataset.theme, 'light');
  assert.equal(themeMediaListeners.size, 0, 'manual preference removes the system listener');
  await act(async () => { setSystemDark(true); });
  assert.equal(dom.window.document.documentElement.dataset.theme, 'light', 'manual light mode ignores system changes');

  fireEvent.click(screen.getByRole('radio', { name: '深色' }));
  assert.equal(dom.window.document.documentElement.dataset.theme, 'dark');
  assert.equal(dom.window.localStorage.getItem('mac-chat-theme'), 'dark');
  await act(async () => { setSystemDark(false); });
  assert.equal(dom.window.document.documentElement.dataset.theme, 'dark', 'manual dark mode ignores system changes');
  assert.equal(themeMediaListeners.size, 0);
});

test('invalid theme values fall back to system and unavailable storage does not crash bootstrap or chat', async () => {
  dom.window.localStorage.setItem('mac-chat-theme', 'ultraviolet');
  dom.window.localStorage.setItem('mac-chat-permission-mode', 'elevated');
  setSystemDark(true);
  dom.window.eval(themeInitScript);
  assert.equal(dom.window.document.documentElement.dataset.theme, 'dark');
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(screen.getByRole('button', { name: '选择授权模式' }));
  assert.equal(screen.getByRole('menuitemradio', { name: /完全访问/ }).getAttribute('aria-checked'), 'true', 'invalid saved permissions fall back to full access');
  fireEvent.keyDown(window, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  assert.equal((screen.getByRole('radio', { name: '跟随系统' }) as HTMLInputElement).checked, true);

  cleanup();
  setSystemDark(false);
  const nativeStorage = dom.window.localStorage;
  Object.defineProperty(dom.window, 'localStorage', {
    configurable: true,
    value: {
      getItem() { throw new Error('storage disabled'); },
      setItem() { throw new Error('storage disabled'); },
      removeItem() { throw new Error('storage disabled'); },
    },
  });
  try {
    dom.window.document.documentElement.dataset.theme = 'light';
    dom.window.eval(themeInitScript);
    assert.equal(dom.window.document.documentElement.dataset.theme, 'light', 'bootstrap tolerates blocked storage and falls back to the system preference');
    render(<App />);
    await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
    fireEvent.click(screen.getByRole('button', { name: '选择授权模式' }));
    assert.equal(screen.getByRole('menuitemradio', { name: /完全访问/ }).getAttribute('aria-checked'), 'true', 'unavailable storage uses the explicit default');
    fireEvent.click(screen.getByRole('menuitemradio', { name: /按需授权/ }));
    fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '存储不可用仍可发送' } });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/messages'))));
    assert.equal(requests.find((request) => request.url === '/api/threads' && request.method === 'POST')?.body?.mode, 'on-request');
    assert.equal(requests.find((request) => request.url.endsWith('/messages'))?.body?.mode, 'on-request');
    fireEvent.click(screen.getByRole('button', { name: '切换到深色主题' }));
    assert.equal(dom.window.document.documentElement.dataset.theme, 'dark');
    fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.topbar-new')!);
    assert.equal(dom.window.document.documentElement.dataset.theme, 'dark', 'chat remains usable when theme and selection persistence fail');
  } finally {
    cleanup();
    Object.defineProperty(dom.window, 'localStorage', { configurable: true, value: nativeStorage });
  }
});

test('ordinary sends immediately render a conversation bubble and attachment while the direct request is pending', async () => {
  const send = deferredResponse();
  messagePostHandler = () => send.promise;
  attachmentUploadHandler = async () => response({ id: 'instant-file', name: 'instant.png', size: 4, mimeType: 'image/png', kind: 'image' }, 201);
  await openDirectConversation();
  chooseFiles([makeFile('instant.png', 4, 'image/png')]);
  await screen.findByText('4 B');
  submitDirect('立即显示这条消息');
  assert.equal(directBubbles().length, 1);
  assert.equal(dom.window.document.querySelector('.queue-bar'), null, 'a direct send does not create an empty queue bar while its POST is pending');
  assert.match(directBubbles()[0].textContent || '', /立即显示这条消息.*instant.png.*发送中/s);
  assert.equal(requests.filter((item) => item.url.endsWith('/messages')).length, 1);
  assert.equal(requests.filter((item) => item.url.endsWith('/queue')).length, 0);
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, true);
  await act(async () => { send.resolve(response({ turnId: 'turn-new' })); });
  assert.equal(directBubbles().length, 1, 'the acknowledged message remains visible without SSE');
  assert.equal(dom.window.document.querySelector('.queue-bar'), null, 'the direct-send acknowledgement does not reveal an empty queue');
  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', thread: { ...detail('direct-thread', [{ id: 'native-image-user', role: 'user', text: '立即显示这条消息', attachments: [{ id: 'instant-file', name: 'instant.png', size: 4, mimeType: 'image/png', kind: 'image' }] }]), activeTurnId: 'turn-new' } });
  });
  assert.equal(directBubbles().length, 1, 'late native confirmation replaces the pending bubble rather than duplicating it');
  assert.equal(dom.window.document.querySelectorAll('.pending-message').length, 0);
  assert.equal(dom.window.document.querySelector('.queue-bar'), null, 'an active turn with no queued messages keeps the empty queue hidden');
  assert.ok(screen.getByRole('button', { name: '停止任务' }), 'the active-turn stop action remains available');
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '下一条加入队列' } });
  assert.ok(screen.getByRole('button', { name: '加入队列' }), 'the active-turn queue action remains available');
});

test('main conversation width changes by dragging or keyboard and persists after remount', async () => {
  await openDirectConversation([{ id: 'reply', role: 'assistant', text: '一条消息' }]);
  const grip = () => screen.getByRole('separator', { name: '调整聊天气泡宽度' });
  const value = () => Number(grip().getAttribute('aria-valuenow'));
  const original = value();
  fireEvent(grip(), historyPointer('pointerdown', 1000, 250, 'mouse'));
  fireEvent(grip(), historyPointer('pointermove', 940, 250, 'mouse'));
  assert.equal(value(), original - 120);
  fireEvent(grip(), historyPointer('pointercancel', 940, 250, 'mouse'));
  assert.equal(value(), original);

  fireEvent(grip(), historyPointer('pointerdown', 1000, 250, 'mouse'));
  fireEvent(grip(), historyPointer('pointerup', 940, 250, 'mouse'));
  assert.equal(value(), original - 120);
  fireEvent.keyDown(grip(), { key: 'ArrowRight' });
  assert.equal(value(), original - 96);
  assert.equal(grip().closest<HTMLElement>('.conversation-frame')?.style.getPropertyValue('--main-message-width'), `${original - 96}px`);

  cleanup();
  await openDirectConversation();
  assert.equal(value(), original - 96);
  fireEvent.doubleClick(grip());
  assert.equal(value(), original);
});

test('main conversation shows all saved messages up to ten and keeps the latest ten while live snapshots advance', async () => {
  for (const count of [4, 10]) {
    const messages = Array.from({ length: count }, (_, index) => ({ id: `history-${index}`, role: 'user' as const, text: `历史消息 ${index}` }));
    await openDirectConversation(messages);
    const visible = [...dom.window.document.querySelectorAll('.message-column > .user-message')].map((item) => item.textContent);
    assert.deepEqual(visible, messages.map((message) => message.text), `${count} saved messages should render without omission`);
    assert.equal(screen.queryByRole('button', { name: '加载更多' }), null, `${count} saved messages should not show an older-history button`);
    assert.equal(threadDetail?.messages, messages, 'rendering never replaces the source messages array');
    cleanup();
  }

  const originalMessages = Array.from({ length: 12 }, (_, index) => ({ id: `history-${index}`, role: 'user' as const, text: `历史消息 ${index}` }));
  const approval: Approval = { id: 'approval-long-thread', threadId: 'direct-thread', kind: 'command', title: '等待审批', description: '不受历史消息展示数量影响', command: 'npm test' };
  const original = detail('direct-thread', originalMessages, [approval]);
  threadDetail = { ...original, error: '保留的会话错误' };
  threadList = [summary('direct-thread', '长会话')];
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'direct-thread');
  const post = deferredResponse();
  messagePostHandler = () => post.promise;
  render(<App />);
  const log = await screen.findByRole('log', { name: '对话消息' });
  const initialVisible = [...log.querySelectorAll('.user-message')].map((item) => item.textContent);
  assert.deepEqual(initialVisible, originalMessages.slice(-10).map((message) => message.text), 'only the last ten saved messages render in chronological order');
  assert.equal(threadDetail?.messages, originalMessages);
  assert.ok(screen.getByRole('heading', { name: '等待审批' }), 'approval remains outside the saved-history slice');
  assert.ok(screen.getByRole('alert').textContent?.includes('保留的会话错误'), 'thread error remains outside the saved-history slice');

  submitDirect('尚未确认的提交');
  await waitFor(() => assert.ok(log.querySelector('.pending-message')));
  assert.ok(log.querySelector('.pending-message'), 'optimistic submission remains visible beside the saved-history slice');

  const appendedMessages = [...originalMessages, { id: 'assistant-live', role: 'assistant' as const, text: '实时回答片段', status: 'running' as const }];
  const appendedSnapshot: ThreadDetail = { ...detail('direct-thread', appendedMessages, [approval]), error: '保留的会话错误', activeTurnId: 'turn-live' };
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', threadId: 'direct-thread', thread: appendedSnapshot }); });
  assert.deepEqual([...log.querySelectorAll('.user-message:not(.pending-message)')].map((item) => item.textContent), originalMessages.slice(-9).map((message) => message.text), 'an appended latest message rolls the oldest saved message out of view');
  assert.ok(screen.getByText('实时回答片段'), 'the appended streaming message is visible');
  assert.ok(screen.getByText('Codex 正在工作…'), 'active-turn status remains visible outside the saved-history slice');
  assert.ok(log.querySelector('.pending-message'), 'the optimistic submission remains visible after a live snapshot');

  const deltaMessages = [...appendedMessages.slice(0, -1), { ...appendedMessages.at(-1)!, text: '实时回答片段已更新' }];
  const deltaSnapshot: ThreadDetail = { ...appendedSnapshot, messages: deltaMessages };
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', threadId: 'direct-thread', thread: deltaSnapshot }); });
  assert.ok(screen.getByText('实时回答片段已更新'), 'a latest-message text delta remains visible');
  assert.equal(screen.queryByText('实时回答片段'), null, 'the latest delta replaces its prior rendered text');
  assert.deepEqual(originalMessages.map((message) => message.text), Array.from({ length: 12 }, (_, index) => `历史消息 ${index}`), 'the original history array is not truncated or mutated');
  assert.equal(appendedMessages.at(-1)?.text, '实时回答片段', 'later snapshots do not mutate earlier canonical arrays');
  assert.equal(deltaMessages.length, 13, 'the canonical source snapshot retains the full history');
  await act(async () => { post.resolve(response({ turnId: 'turn-live' })); await Promise.resolve(); });
  assert.ok(log.querySelector('.pending-message'), 'the unconfirmed submission remains visible after its HTTP acknowledgment');
});

test('older conversation history reveals ten at a time and keeps revealed messages through live append and thread switches', async () => {
  const messages = Array.from({ length: 25 }, (_, index) => ({ id: `history-${index}`, role: 'user' as const, text: `历史消息 ${index}` }));
  const otherMessages = Array.from({ length: 12 }, (_, index) => ({ id: `other-history-${index}`, role: 'user' as const, text: `另一个会话 ${index}` }));
  const directDetail = detail('direct-thread', messages);
  const otherDetail = detail('other-thread', otherMessages);
  threadList = [summary('direct-thread', '直接发送测试'), summary('other-thread', '另一个会话')];
  threadDetail = directDetail;
  threadDetailHandler = async (url) => response(url.startsWith('/api/threads/other-thread?') ? otherDetail : directDetail);
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'direct-thread');
  render(<App />);
  const log = await screen.findByRole('log', { name: '对话消息' });
  const visibleTexts = (target: HTMLElement) => [...target.querySelectorAll('.user-message:not(.pending-message)')].map((item) => item.textContent);
  const olderButton = screen.getByRole('button', { name: '加载更多' }) as HTMLButtonElement;
  assert.equal(olderButton.type, 'button', 'history expansion uses a non-submit button');
  assert.deepEqual(visibleTexts(log), messages.slice(-10).map((message) => message.text), 'the default view remains the latest ten');
  fireEvent.click(olderButton);
  assert.deepEqual(visibleTexts(log), messages.slice(-20).map((message) => message.text), 'the first click reveals exactly ten preceding messages');
  assert.ok(screen.getByRole('button', { name: '加载更多' }), 'the remainder keeps the button available');

  const liveMessages = [...messages, { id: 'history-live', role: 'assistant' as const, text: '实时追加消息', status: 'running' as const }];
  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', threadId: 'direct-thread', thread: { ...directDetail, messages: liveMessages, activeTurnId: 'turn-live' } });
  });
  assert.deepEqual(visibleTexts(log), messages.slice(5).map((message) => message.text), 'the revealed history remains visible after live append');
  assert.ok(screen.getByText('实时追加消息'), 'live streaming remains visible alongside expanded history');
  fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
  assert.deepEqual(visibleTexts(log), messages.map((message) => message.text), 'the second click reveals the five-message remainder');
  assert.ok(screen.getByText('实时追加消息'), 'the appended message remains in chronological history');
  assert.equal(screen.queryByRole('button', { name: '加载更多' }), null, 'the button disappears after all delivered older messages are shown');

  fireEvent.click(screen.getByRole('button', { name: '另一个会话' }));
  await waitFor(() => assert.deepEqual(visibleTexts(screen.getByRole('log', { name: '对话消息' })), otherMessages.slice(-10).map((message) => message.text), 'another thread starts with its own latest-ten window'));
  assert.ok(screen.getByRole('button', { name: '加载更多' }), 'the other thread has its own older-history control');
  fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
  assert.deepEqual(visibleTexts(screen.getByRole('log', { name: '对话消息' })), otherMessages.map((message) => message.text), 'the other thread reveals its two-message remainder');
  assert.equal(screen.queryByRole('button', { name: '加载更多' }), null, 'the other thread hides the control when no older delivered messages remain');
  assert.match(responsiveStyles, /\.secondary-button\.load-older-messages \{[^}]*min-height: 44px/s, 'the centered history control keeps an adequate tap target');
});

test('history shows ten conversation messages per page regardless of the number of grouped tool entries', async () => {
  const turns = Array.from({ length: 12 }, (_, index) => {
    const turnId = `history-turn-${index}`;
    return [
      { id: `${turnId}-user`, turnId, role: 'user' as const, text: `历史提问 ${index}` },
      { id: `${turnId}-summary`, turnId, role: 'tool' as const, activityCount: 12, text: '' },
      { id: `${turnId}-assistant`, turnId, role: 'assistant' as const, text: `历史回复 ${index}` },
    ];
  });
  await openDirectConversation(turns.flat());
  const log = screen.getByRole('log', { name: '对话消息' });
  const visible = () => [...log.querySelectorAll('.message-column > .user-message, .message-column > .assistant-message .markdown-body')].map((node) => node.textContent);
  const dialogue = (start: number) => turns.slice(start).flatMap((turn) => turn.filter((message) => message.role !== 'tool').map((message) => message.text));
  assert.deepEqual(visible(), dialogue(7));
  assert.equal(log.querySelectorAll('.tool-card').length, 5);
  assert.equal(log.querySelectorAll('.tool-activity-summary').length, 5);
  assert.equal(log.querySelectorAll('details.tool-card').length, 0);
  assert.ok(log.textContent?.includes('12 项'));
  fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
  assert.deepEqual(visible(), dialogue(2));
  fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
  assert.deepEqual(visible(), dialogue(0));
  assert.equal(screen.queryByRole('button', { name: '加载更多' }), null);
});

test('loading older messages preserves the visible message anchor even when the control disappears', async () => {
  const messages = Array.from({ length: 12 }, (_, index) => ({ id: `anchor-history-${index}`, role: 'user' as const, text: `锚点消息 ${index}` }));
  await openDirectConversation(messages);
  const conversation = dom.window.document.querySelector<HTMLElement>('.conversation')!;
  Object.defineProperties(conversation, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 500 },
    scrollTop: { configurable: true, writable: true, value: 399 },
  });
  conversation.style.scrollBehavior = 'smooth';
  conversation.getBoundingClientRect = () => ({ top: 100, right: 500, bottom: 600, left: 0, width: 500, height: 500, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;
  fireEvent.scroll(conversation);
  const log = screen.getByRole('log', { name: '对话消息' });
  const anchor = log.querySelector<HTMLElement>('.user-message:not(.pending-message)')!;
  let anchorReads = 0;
  anchor.getBoundingClientRect = () => {
    anchorReads += 1;
    const top = anchorReads <= 2 ? 160 : 305;
    return { top, right: 400, bottom: top + 40, left: 0, width: 400, height: 40, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  };
  fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
  assert.equal(anchor.isConnected, true, 'the original reading anchor remains mounted after prepend');
  assert.equal(conversation.scrollTop, 544, 'the scroll position adjusts instantly by the anchor movement');
  assert.equal(conversation.style.scrollBehavior, 'smooth', 'temporary instant restoration does not change the conversation scroll style');
  assert.equal(screen.queryByRole('button', { name: '加载更多' }), null, 'the final prepend also accounts for the disappearing button');
});

test('interrupt immediately renders its pending state, blocks duplicates, and recovers completion without SSE', async () => {
  const stop = deferredResponse();
  interruptHandler = () => stop.promise;
  await openQueuedConversation([]);
  const button = screen.getByRole('button', { name: '停止任务' });
  fireEvent.click(button);
  fireEvent.click(button);
  assert.ok(screen.getByText('正在请求停止任务…'));
  assert.equal(requests.filter((item) => item.url.endsWith('/interrupt')).length, 1);
  threadDetailHandler = async () => response({ ...threadDetail!, activeTurnId: null, queuedMessages: [{ ...threadDetail!.queuedMessages![0]!, status: 'failed', retryable: true, error: '任务已中断' }] });
  await act(async () => { stop.resolve(response({ ok: true })); });
  await waitFor(() => assert.ok(screen.getByText('任务已结束。')));
  assert.equal(screen.queryByRole('button', { name: '停止任务' }), null);
  assert.ok(requests.some((item) => item.method === 'GET' && item.url.includes('refresh=1')));
  assert.equal(requests.filter((item) => item.method === 'POST' && item.url.endsWith('/messages')).length, 0);
});

test('interrupt rejection is rendered in the conversation and a late failure cannot leak into another chat', async () => {
  interruptHandler = async () => response({ error: '当前任务已发生变化' }, 409);
  await openQueuedConversation([]);
  fireEvent.click(screen.getByRole('button', { name: '停止任务' }));
  await waitFor(() => assert.match(screen.getByRole('log', { name: '对话消息' }).textContent || '', /当前任务已发生变化/));
  await act(async () => { await Promise.resolve(); });
  assert.equal((screen.getByRole('button', { name: '停止任务' }) as HTMLButtonElement).disabled, false);
  const stop = deferredResponse();
  interruptHandler = () => stop.promise;
  fireEvent.click(screen.getByRole('button', { name: '停止任务' }));
  assert.equal(requests.filter((item) => item.url.endsWith('/interrupt')).length, 2);
  fireEvent.click(screen.getAllByRole('button', { name: '新建对话' })[0]!);
  await act(async () => { stop.resolve(response({ error: '迟到的停止错误' }, 409)); });
  assert.equal(screen.queryByText('迟到的停止错误'), null);
  assert.equal(screen.queryByRole('alert'), null);
});

test('a steer acknowledged by the stream stays rendered when its HTTP response is lost', async () => {
  const steer = deferredResponse();
  steerHandler = () => steer.promise;
  const queued = await openQueuedConversation([]);
  guideFirstQueuedMessage();
  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', thread: { ...threadDetail!, queuedMessages: [], messages: [{ id: 'native-steer', role: 'user', text: queued.text, status: 'completed' }] } });
    steer.resolve(response({ error: 'response lost' }, 502));
  });
  assert.equal(directBubbles().length, 1);
  assert.match(directBubbles()[0]!.textContent || '', /引导同一条消息/);
  assert.equal(screen.queryByText('引导结果待确认'), null);
  assert.equal(screen.queryByRole('alert'), null);
});

test('guiding immediately shows the first queued text and attachment, even with matching history and a scrolled-up PC view', async () => {
  const guide = deferredResponse();
  const attachment = { id: 'guide-file', name: 'guide.png', size: 4, mimeType: 'image/png', kind: 'image' as const };
  steerHandler = () => guide.promise;
  const history: ThreadDetail['messages'] = [{ id: 'old-same-text', role: 'user', text: '引导同一条消息', status: 'completed' }];
  await openQueuedConversation(history, [attachment]);
  const conversation = dom.window.document.querySelector<HTMLElement>('.conversation')!;
  Object.defineProperties(conversation, {
    scrollHeight: { configurable: true, value: 1800 },
    clientHeight: { configurable: true, value: 500 },
    scrollTop: { configurable: true, writable: true, value: 0 },
  });
  fireEvent.scroll(conversation);
  assert.ok(screen.getByRole('button', { name: '跳到最新消息' }));

  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.queue-summary')!);
  fireEvent.click(screen.getByRole('button', { name: '引导队列消息 引导同一条消息' }));
  assert.equal(directBubbles().length, 2, 'the optimistic bubble appears beside the identical historical message before POST resolves');
  assert.match(directBubbles()[1]!.textContent || '', /引导同一条消息.*guide\.png.*发送中/s);
  assert.equal(requests.filter((item) => /\/queue\/queued-guide\/steer$/.test(item.url)).length, 1);
  assert.equal(dom.window.document.querySelector('.queue-count')?.textContent, '1', 'the queue stays visible until acknowledgement');

  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', thread: { ...threadDetail!, messages: history, queuedMessages: [{ ...threadDetail!.queuedMessages![0]!, status: 'sending' }] } });
  });
  assert.equal(directBubbles().length, 2, 'an old-history snapshot cannot confirm or hide the optimistic message');
  assert.ok(dom.window.document.querySelector('.pending-message'));
  await act(async () => { guide.resolve(response({ turnId: 'turn-running' })); });
});

test('a successful guide without SSE removes the queue and keeps one pending bubble after a bounded read', async () => {
  const history: ThreadDetail['messages'] = [{ id: 'old-same-text', role: 'user', text: '引导同一条消息', status: 'completed' }];
  await openQueuedConversation(history);
  const initialReads = requests.filter((item) => item.method === 'GET' && item.url.startsWith('/api/threads/direct-thread?')).length;
  threadDetailHandler = async () => response({ ...threadDetail!, queuedMessages: [] });
  guideFirstQueuedMessage();
  await waitFor(() => assert.equal(dom.window.document.querySelectorAll('.pending-message').length, 1));
  await waitFor(() => assert.ok(dom.window.document.querySelector('.queue-bar') === null));
  assert.equal(directBubbles().length, 2, 'the old same-text message and the new accepted submission both remain visible');
  assert.equal(requests.filter((item) => item.method === 'GET' && item.url.startsWith('/api/threads/direct-thread?')).length, initialReads + 1, 'one post-ack read reconciles the missing event');
  assert.equal(requests.filter((item) => /\/queue\/queued-guide\/steer$/.test(item.url)).length, 1, 'state recovery never resends the steer');
});

test('early and late steer SSE snapshots replace the pending bubble without duplication', async () => {
  const early = deferredResponse();
  const history: ThreadDetail['messages'] = [{ id: 'old-same-text', role: 'user', text: '引导同一条消息', status: 'completed' }];
  const attachment = { id: 'guide-file', name: 'guide.png', size: 4, mimeType: 'image/png', kind: 'image' as const };
  steerHandler = () => early.promise;
  const queued = await openQueuedConversation(history, [attachment]);
  guideFirstQueuedMessage();
  const canonical = { id: 'steered-user', role: 'user' as const, text: queued.text, attachments: [attachment], status: 'completed' as const };
  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', thread: { ...threadDetail!, queuedMessages: [{ ...threadDetail!.queuedMessages![0]!, status: 'sending' }] } });
    FakeEventSource.latest!.emit({ type: 'thread', thread: { ...threadDetail!, messages: [...history, canonical], queuedMessages: [] } });
  });
  assert.equal(directBubbles().length, 2, 'early canonical SSE replaces rather than duplicates the pending bubble');
  await act(async () => { early.resolve(response({ turnId: 'turn-running' })); });
  assert.equal(directBubbles().length, 2);
  assert.ok(dom.window.document.querySelector('.queue-bar') === null);

  cleanup();
  threadDetail = null;
  threadList = [];
  const lateQueued = await openQueuedConversation(history, [attachment]);
  threadDetailHandler = async () => response({ ...threadDetail!, queuedMessages: [] });
  guideFirstQueuedMessage();
  await waitFor(() => assert.ok(dom.window.document.querySelector('.queue-bar') === null));
  assert.equal(dom.window.document.querySelectorAll('.pending-message').length, 1, 'without SSE, the accepted optimistic bubble stays visible');
  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', thread: { ...threadDetail!, messages: [...history, { ...canonical, text: lateQueued.text }], queuedMessages: [] } });
  });
  assert.equal(directBubbles().length, 2, 'late canonical SSE replaces the pending bubble');
  assert.equal(dom.window.document.querySelectorAll('.pending-message').length, 0);
});

test('a stale post-guide read cannot overwrite a newer confirming SSE snapshot', async () => {
  const read = deferredResponse();
  const history: ThreadDetail['messages'] = [{ id: 'old-same-text', role: 'user', text: '引导同一条消息', status: 'completed' }];
  await openQueuedConversation(history);
  threadDetailHandler = () => read.promise;
  guideFirstQueuedMessage();
  await waitFor(() => assert.ok(requests.some((item) => item.method === 'GET' && item.url.startsWith('/api/threads/direct-thread?'))));
  const canonical = { id: 'steered-user', role: 'user' as const, text: '引导同一条消息', status: 'completed' as const };
  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', thread: { ...threadDetail!, messages: [...history, canonical], queuedMessages: [] } });
    read.resolve(response({ ...threadDetail!, messages: history, queuedMessages: [{ ...threadDetail!.queuedMessages![0]!, status: 'queued' }] }));
  });
  assert.equal(directBubbles().length, 2);
  assert.equal(dom.window.document.querySelectorAll('.pending-message').length, 0, 'the SSE-confirmed canonical bubble remains authoritative');
  assert.ok(dom.window.document.querySelector('.queue-bar') === null, 'the older GET cannot resurrect the old queue item');
  assert.ok(screen.queryByRole('alert') === null);
});

test('rapid repeated guide clicks issue one request and create one optimistic bubble', async () => {
  const guide = deferredResponse();
  steerHandler = () => guide.promise;
  await openQueuedConversation();
  guideFirstQueuedMessage();
  guideFirstQueuedMessage();
  assert.equal(directBubbles().length, 1);
  assert.equal(requests.filter((item) => /\/queue\/queued-guide\/steer$/.test(item.url)).length, 1);
  await act(async () => { guide.resolve(response({ turnId: 'turn-running' })); });
});

test('an explicit guide rejection keeps its queue item and removes the optimistic bubble', async () => {
  steerHandler = async () => response({ error: 'active turn changed' }, 409);
  const history: ThreadDetail['messages'] = [{ id: 'old-same-text', role: 'user', text: '引导同一条消息', status: 'completed' }];
  await openQueuedConversation(history);
  guideFirstQueuedMessage();
  await waitFor(() => assert.match(screen.getByRole('alert').textContent || '', /active turn changed/));
  assert.equal(directBubbles().length, 1, 'a definite rejection is not presented as a submitted message');
  assert.equal(dom.window.document.querySelector('.queue-count')?.textContent, '1', 'the queue item is not lost');
  assert.equal(requests.filter((item) => /\/queue\/queued-guide\/steer$/.test(item.url)).length, 1);
});

test('an uncertain guide failure stays visibly pending and does not retry', async () => {
  steerHandler = async () => { throw new Error('connection dropped'); };
  await openQueuedConversation();
  guideFirstQueuedMessage();
  await waitFor(() => assert.ok(screen.getByText('引导结果待确认')));
  assert.match(screen.getByRole('alert').textContent || '', /不会自动重试/);
  assert.equal(dom.window.document.querySelector('.queue-count')?.textContent, '1');
  assert.equal(requests.filter((item) => /\/queue\/queued-guide\/steer$/.test(item.url)).length, 1);
  assert.ok(screen.queryByRole('menuitem', { name: /重试/ }) === null);
});

test('late guide responses after switching chats or logging out do not pollute the new view', async () => {
  const switched = deferredResponse();
  steerHandler = () => switched.promise;
  await openQueuedConversation();
  guideFirstQueuedMessage();
  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.topbar-new')!);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  await act(async () => { switched.resolve(response({ turnId: 'turn-running' })); });
  assert.ok(screen.queryByRole('alert') === null, 'the old thread response does not surface an error in the new chat');
  assert.ok(screen.getByRole('heading', { name: /今天想在 Mac 上/ }));
  assert.equal(directBubbles().length, 0);

  const loggedOut = deferredResponse();
  steerHandler = () => loggedOut.promise;
  threadDetail = { ...detail('direct-thread', []), activeTurnId: 'turn-running', queuedMessages: [{ id: 'queued-guide', text: '引导同一条消息', mode: 'full-access', status: 'queued', createdAt: Date.now() }] };
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'direct-thread');
  cleanup();
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  guideFirstQueuedMessage();
  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  fireEvent.click(await screen.findByRole('button', { name: '退出此浏览器' }));
  await screen.findByLabelText('访问令牌');
  await act(async () => { loggedOut.resolve(response({ turnId: 'turn-running' })); });
  assert.ok(screen.queryByRole('log', { name: '对话消息' }) === null, 'the stale guide response cannot restore signed-in conversation state');
  assert.ok(screen.queryByRole('alert') === null);
});

test('an active turn with an empty queue hides the queue bar without hiding active-turn controls', async () => {
  threadDetail = { ...detail('thread-1', []), activeTurnId: 'turn-running', queuedMessages: [] };
  threadList = [summary('thread-1')];
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'thread-1');
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });

  assert.equal(dom.window.document.querySelector('.queue-bar'), null);
  assert.ok(screen.getByRole('button', { name: '停止任务' }));
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '保持可排队' } });
  assert.ok(screen.getByRole('button', { name: '加入队列' }));
});

test('attachment-only queued, sending, and failed messages keep the queue visible until the active turn drains it', async () => {
  const attachment = { id: 'queue-file', name: 'queued.png', size: 4, mimeType: 'image/png', kind: 'image' as const };
  threadDetail = {
    ...detail('thread-1', []),
    activeTurnId: 'turn-running',
    queuedMessages: [
      { id: 'q-queued', text: '', attachments: [attachment], mode: 'full-access', status: 'queued', createdAt: Date.now() },
      { id: 'q-sending', text: '', attachments: [attachment], mode: 'full-access', status: 'sending', createdAt: Date.now() },
      { id: 'q-failed', text: '', attachments: [attachment], mode: 'full-access', status: 'failed', error: '发送失败', createdAt: Date.now() },
    ],
  };
  threadList = [summary('thread-1')];
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'thread-1');
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });

  const queueBar = dom.window.document.querySelector('.queue-bar');
  assert.ok(queueBar, 'nonempty attachment-only queues remain visible regardless of item status or text');
  assert.equal(queueBar.querySelector('.queue-count')?.textContent, '3');
  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.queue-summary')!);
  assert.equal(dom.window.document.querySelectorAll('.queue-item').length, 3);
  assert.equal(dom.window.document.querySelectorAll('.queue-item p').length, 3);
  assert.equal(screen.getAllByText('（仅附件）').length, 3, 'all attachment-only items stay in the real queue');

  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', thread: { ...threadDetail!, queuedMessages: [] } });
  });
  await waitFor(() => assert.equal(dom.window.document.querySelector('.queue-bar'), null, 'draining the last items hides the queue even though the turn is active'));
  assert.ok(screen.getByRole('button', { name: '停止任务' }));
});

test('deleting the last queued message hides the queue bar while the turn stays active', async () => {
  const attachment = { id: 'queue-file', name: 'queued.png', size: 4, mimeType: 'image/png', kind: 'image' as const };
  threadDetail = {
    ...detail('thread-1', []),
    activeTurnId: 'turn-running',
    queuedMessages: [{ id: 'q-only', text: '', attachments: [attachment], mode: 'full-access', status: 'queued', createdAt: Date.now() }],
  };
  threadList = [summary('thread-1')];
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'thread-1');
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  assert.ok(dom.window.document.querySelector('.queue-bar'));

  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.queue-summary')!);
  fireEvent.click(screen.getByRole('button', { name: '删除队列消息 附件' }));
  await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/queue/q-only') && request.method === 'DELETE')));
  await waitFor(() => assert.equal(dom.window.document.querySelector('.queue-bar'), null));
  assert.ok(screen.getByRole('button', { name: '停止任务' }));
});

test('a new conversation displays its first bubble before thread creation and preserves it when creation finishes', async () => {
  const create = deferredResponse();
  const send = deferredResponse();
  createThreadHandler = () => create.promise;
  messagePostHandler = () => send.promise;
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  submitDirect('首条消息');
  assert.equal(directBubbles().length, 1);
  assert.equal(screen.queryByRole('heading', { name: /今天想在 Mac 上/ }), null);
  assert.equal(requests.filter((item) => item.url.endsWith('/messages')).length, 0);
  await act(async () => { create.resolve(response(detail('created-thread', []))); });
  await waitFor(() => assert.equal(requests.filter((item) => item.url.endsWith('/messages')).length, 1));
  assert.equal(directBubbles().length, 1);
  assert.match(directBubbles()[0].textContent || '', /首条消息.*发送中/s);
  assert.equal(dom.window.localStorage.getItem('mac-chat-selected-thread'), 'created-thread');
});

test('a delayed thread creation never steals the selection or displays its pending bubble in another conversation', async () => {
  const create = deferredResponse();
  const send = deferredResponse();
  createThreadHandler = () => create.promise;
  messagePostHandler = () => send.promise;
  threadList = [summary('other-thread', '另一个会话')];
  threadDetail = detail('other-thread', []);
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  submitDirect('属于新会话的消息');
  fireEvent.click(screen.getByRole('button', { name: /^另一个会话$/ }));
  await screen.findByRole('log', { name: '对话消息' });
  assert.equal(directBubbles().length, 0);
  await act(async () => { create.resolve(response(detail('created-thread', []))); });
  await waitFor(() => assert.ok(requests.some((item) => item.url === '/api/threads/created-thread/messages')));
  assert.equal(dom.window.localStorage.getItem('mac-chat-selected-thread'), 'other-thread');
  assert.equal(directBubbles().length, 0);
});

test('SSE confirmation before the POST response deduplicates the bubble but never consumes identical historical text', async () => {
  const send = deferredResponse();
  messagePostHandler = () => send.promise;
  const historical: ThreadDetail['messages'] = [{ id: 'old-user', role: 'user', text: '重复文字', status: 'completed' }];
  await openDirectConversation(historical);
  submitDirect('重复文字');
  assert.equal(directBubbles().length, 2);
  const active = { ...detail('direct-thread', [...historical, { id: 'new-user', role: 'user', text: '重复文字', status: 'completed' }]), activeTurnId: 'turn-new' };
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', thread: active }); });
  assert.equal(directBubbles().length, 2, 'native confirmation replaces only the new optimistic bubble');
  await act(async () => { send.resolve(response({ turnId: 'turn-new' })); });
  assert.equal(directBubbles().length, 2);
  submitDirect('确实需要排队');
  await waitFor(() => assert.equal(requests.filter((item) => item.url.endsWith('/queue')).length, 1));
  assert.equal(directBubbles().length, 2, 'a genuine queued message stays in the queue rather than pretending to be submitted');
});

test('a completed turn arriving before its POST response is not resurrected as active or queued', async () => {
  const send = deferredResponse();
  messagePostHandler = () => send.promise;
  await openDirectConversation();
  submitDirect('很快完成的消息');
  const canonical = detail('direct-thread', [{ id: 'new-user', role: 'user', text: '很快完成的消息', status: 'completed' }]);
  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', thread: { ...canonical, activeTurnId: 'turn-new' } });
    FakeEventSource.latest!.emit({ type: 'thread', thread: canonical });
    send.resolve(response({ turnId: 'turn-new' }));
  });
  assert.equal(directBubbles().length, 1);
  assert.equal(screen.queryByRole('button', { name: '停止任务' }), null);
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '下一条' } });
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, false);
  assert.equal(screen.queryByRole('button', { name: '加入队列' }), null);
});

test('a missing SSE is recovered by a bounded read after acknowledgement, with one bubble and idle direct-send controls', async () => {
  const send = deferredResponse();
  messagePostHandler = () => send.promise;
  await openDirectConversation();
  submitDirect('没有事件也要显示');
  threadDetail = detail('direct-thread', [{ id: 'native-user', role: 'user', text: '没有事件也要显示', status: 'completed' }]);
  await act(async () => { send.resolve(response({ turnId: 'turn-new' })); });
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '下一条' } });
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, true);
  await waitFor(() => assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, false), { timeout: 3000 });
  assert.equal(directBubbles().length, 1);
  assert.equal(dom.window.document.querySelectorAll('.pending-message').length, 0);
  assert.equal(screen.queryByRole('button', { name: '加入队列' }), null);
});

test('an idle placeholder event and old assistant history cannot queue or resubmit a second message while state is unknown', async () => {
  const send = deferredResponse();
  const read = deferredResponse();
  messagePostHandler = () => send.promise;
  const history: ThreadDetail['messages'] = [{ id: 'old-answer', role: 'assistant', text: '上轮已完成', status: 'completed' }];
  await openDirectConversation(history);
  submitDirect('正在提交的消息');
  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', thread: detail('direct-thread', [...history, { id: 'server-pending', role: 'user', text: '正在提交的消息', status: 'completed' }]) });
    threadDetailHandler = () => read.promise;
    send.resolve(response({ turnId: 'turn-new' }));
  });
  submitDirect('第二条应保留为草稿');
  assert.equal(requests.filter((item) => item.url.endsWith('/messages')).length, 1);
  assert.equal(requests.filter((item) => item.url.endsWith('/queue')).length, 0);
  assert.equal(directBubbles().length, 1);
  assert.equal((screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement).value, '第二条应保留为草稿');
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, true);
});

test('a stale read cannot overwrite a newer active SSE or unlock duplicate submission', async () => {
  const send = deferredResponse();
  const read = deferredResponse();
  messagePostHandler = () => send.promise;
  await openDirectConversation();
  submitDirect('防止状态回退');
  threadDetailHandler = () => read.promise;
  await act(async () => { send.resolve(response({ turnId: 'turn-new' })); });
  const readsBefore = requests.filter((item) => item.url.startsWith('/api/threads/direct-thread?')).length;
  fireEvent.click(screen.getByRole('button', { name: '重新同步' }));
  await waitFor(() => assert.equal(requests.filter((item) => item.url.startsWith('/api/threads/direct-thread?')).length, readsBefore + 1));
  const canonical = detail('direct-thread', [{ id: 'native-user', role: 'user', text: '防止状态回退', status: 'completed' }]);
  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', thread: { ...canonical, activeTurnId: 'turn-new' } });
    read.resolve(response(canonical));
  });
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '下一条' } });
  assert.ok(screen.getByRole('button', { name: '加入队列' }));
  assert.equal(directBubbles().length, 1);
});

test('logout discards optimistic messages and ignores late POST responses and closed-stream events after signing in again', async () => {
  const send = deferredResponse();
  messagePostHandler = () => send.promise;
  await openDirectConversation();
  submitDirect('退出后不得泄露的消息');
  const oldStream = FakeEventSource.latest!;
  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  fireEvent.click(await screen.findByRole('button', { name: '退出此浏览器' }));
  await screen.findByLabelText('访问令牌');
  threadList = [];
  threadDetail = null;
  fireEvent.change(screen.getByLabelText('访问令牌'), { target: { value: 'test-login' } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  await act(async () => {
    send.resolve(response({ turnId: 'old-turn' }));
    oldStream.emit({ type: 'thread', thread: { ...detail('direct-thread', [{ id: 'late-user', role: 'user', text: '退出后不得泄露的消息' }]), activeTurnId: 'old-turn' } });
  });
  assert.equal(directBubbles().length, 0);
  assert.equal(dom.window.document.body.textContent?.includes('退出后不得泄露的消息'), false);
  assert.equal((screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement).value, '');
});

test('a message authorization failure clears its optimistic bubble and draft before a later login', async () => {
  messagePostStatus = 401;
  await openDirectConversation();
  submitDirect('过期会话消息');
  await screen.findByLabelText('访问令牌');
  threadList = [];
  threadDetail = null;
  fireEvent.change(screen.getByLabelText('访问令牌'), { target: { value: 'new-login' } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  assert.equal(directBubbles().length, 0);
  assert.equal((screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement).value, '');
});

test('portal Mac Chat keeps the chat open and does not replay a rejected write during native session renewal', async () => {
  dom.reconfigure({ url: 'https://chat.example.test/codex/' });
  messagePostHandler = async () => response({ error: 'mac_chat_session_expired' }, 409);
  await openDirectConversation();
  submitDirect('会话续接测试');
  await screen.findByText(/刚才的操作没有自动重发/);
  assert.ok(screen.getByRole('textbox', { name: '给 Codex 发消息' }));
  assert.equal(screen.queryByLabelText('访问令牌'), null);
  assert.equal(requests.filter(({ method, url }) => method === 'POST' && url.endsWith('/messages')).length, 1);
});

test('composer permission selector defaults to full access, persists the choice, and sends it with new-thread and message requests', async () => {
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(screen.getByRole('button', { name: '选择授权模式' }));
  const fullAccess = screen.getByRole('menuitemradio', { name: /完全访问/ });
  const onRequest = screen.getByRole('menuitemradio', { name: /按需授权/ });
  assert.equal(fullAccess.getAttribute('aria-checked'), 'true');
  assert.match(screen.getByText(/可执行命令、修改 Mac 文件并联网/).textContent || '', /不再逐项请求确认/);

  fireEvent.click(onRequest);
  assert.equal(screen.getByRole('button', { name: '选择授权模式' }).getAttribute('title'), '按需授权');
  assert.equal(dom.window.localStorage.getItem('mac-chat-permission-mode'), 'on-request');
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '使用按需权限' } });
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/messages'))));
  assert.equal(requests.find((request) => request.url === '/api/threads' && request.method === 'POST')?.body?.mode, 'on-request');
  assert.equal(requests.find((request) => request.url.endsWith('/messages'))?.body?.mode, 'on-request');
});

test('read-only snapshots keep drafts local, block writes, and retry the same thread after writer release', async () => {
  const queuedMessage = { id: 'queue-readonly', text: '不要修改', mode: 'full-access' as const, status: 'queued' as const, createdAt: Date.now() };
  const readOnly = { ...detail('direct-thread', [], []), readOnly: true, queuedMessages: [queuedMessage] };
  threadList = [summary('direct-thread', '另一客户端占用')];
  threadDetail = readOnly;
  threadDetailHandler = async () => response(readOnly);
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'direct-thread');
  dom.window.localStorage.setItem('mac-chat-permission-mode', 'on-request');
  const previousModel = { model: 'existing-model', effort: 'low' };
  dom.window.localStorage.setItem('mac-chat-model-preference', JSON.stringify(previousModel));

  await openDirectConversation();
  assert.ok(screen.getByText('此对话暂为只读'));
  const input = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '先留住这段本地草稿' } });
  assert.equal(input.value, '先留住这段本地草稿');
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, true);
  assert.equal((screen.getByRole('button', { name: '选择授权模式' }) as HTMLButtonElement).disabled, true);
  assert.equal((screen.getByRole('button', { name: /模型与推理强度：/ }) as HTMLButtonElement).disabled, true);
  assert.equal((screen.getByRole('button', { name: '添加附件' }) as HTMLButtonElement).disabled, true);

  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.queue-summary')!);
  assert.equal((screen.getByRole('button', { name: '删除队列消息 不要修改' }) as HTMLButtonElement).disabled, true);
  assert.equal((screen.getByRole('button', { name: '引导队列消息 不要修改' }) as HTMLButtonElement).disabled, true);
  fireEvent.submit(dom.window.document.querySelector('.composer')!);
  chooseFiles([makeFile('read-only.txt')]);
  assert.equal(requests.some((request) => request.url.endsWith('/messages') || request.url === '/api/attachments' || request.url.endsWith('/queue')), false);
  assert.equal(dom.window.localStorage.getItem('mac-chat-permission-mode'), 'on-request');
  assert.deepEqual(JSON.parse(dom.window.localStorage.getItem('mac-chat-model-preference') || 'null'), previousModel);

  const recheck = deferredResponse();
  threadDetailHandler = () => recheck.promise;
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
  assert.ok(screen.getByText('正在打开对话…'));
  assert.equal(screen.queryByText('此对话暂为只读'), null);
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, true);
  await act(async () => { recheck.resolve(response(detail('direct-thread', [], []))); });
  await waitFor(() => assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, false));
  assert.equal(input.value, '先留住这段本地草稿', 'the composer draft survives a successful same-thread resume');
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/messages') && request.method === 'POST')));
  assert.ok(requests.filter((request) => request.url === '/api/threads/direct-thread?mode=on-request').length >= 2, 'retry rereads the selected thread');
});

test('model popup shows search, model options, and the reasoning slider together; raw tokens reach storage and requests', async () => {
  modelsPayload = { models: [{ id: 'fixture-model', model: 'fixture-model', displayName: 'Fixture Model', description: 'Test model', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast responses for simple tasks with lower latency' }, { reasoningEffort: 'high', description: 'Deep reasoning for challenging requests' }, { reasoningEffort: 'experimental-effort', description: 'A future effort unknown to this client' }, { reasoningEffort: 'constructor', description: 'An unknown token matching a built-in object key' }] }] };
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const modelTrigger = screen.getByRole('button', { name: /模型与推理强度：/ });
  fireEvent.click(modelTrigger);
  const initialSlider = await screen.findByRole('slider', { name: '推理强度' }) as HTMLInputElement;
  assert.ok(screen.getByRole('textbox', { name: '搜索模型' }), 'model search remains in the popup');
  assert.ok(screen.getByRole('listbox', { name: '可用模型' }), 'model options remain in the popup');
  assert.ok(initialSlider, 'the effort slider is visible as soon as the popup opens');
  assert.notEqual(dom.window.document.activeElement, initialSlider, 'opening the popup does not steal focus from the desktop search field');
  fireEvent.click(await screen.findByRole('option', { name: /Fixture Model/ }));
  assert.equal(modelTrigger.getAttribute('aria-expanded'), 'false');
  assert.equal(dom.window.localStorage.getItem('mac-chat-model-preference'), JSON.stringify({ model: 'fixture-model', effort: 'low' }), 'an unsupported model default falls back to its first supported effort');

  fireEvent.click(modelTrigger);
  assert.equal(dom.window.document.querySelectorAll('.effort-selector select').length, 0, 'reasoning selector is drawn from accessible DOM controls, not native select');
  const effortSlider = screen.getByRole('slider', { name: '推理强度' }) as HTMLInputElement;
  assert.equal(effortSlider.min, '0');
  assert.equal(effortSlider.max, '3');
  assert.equal(effortSlider.step, '1');
  assert.equal(effortSlider.value, '0');
  assert.equal(effortSlider.getAttribute('aria-valuetext'), 'Low');
  assert.equal(screen.getByText('Low', { selector: '.effort-slider-label strong' }).textContent, 'Low');
  assert.equal(screen.queryByText('Deep reasoning for challenging requests'), null, 'reasoning descriptions stay out of the option labels');
  fireEvent.pointerUp(effortSlider);
  assert.equal(dom.window.document.activeElement, effortSlider, 'pointer use leaves keyboard focus on the slider');
  fireEvent.change(effortSlider, { target: { value: '1' } });
  assert.equal(dom.window.localStorage.getItem('mac-chat-model-preference'), JSON.stringify({ model: 'fixture-model', effort: 'high' }));
  assert.equal(screen.getByRole('slider', { name: '推理强度' }).getAttribute('aria-valuetext'), 'High');
  assert.ok(screen.getByRole('dialog', { name: '选择模型与推理强度' }), 'changing the slider leaves its popup open');
  assert.equal(dom.window.document.activeElement, screen.getByRole('slider', { name: '推理强度' }), 'changing a step does not steal focus');
  fireEvent.change(screen.getByRole('slider', { name: '推理强度' }), { target: { value: '2' } });
  assert.equal(screen.getByRole('slider', { name: '推理强度' }).getAttribute('aria-valuetext'), 'experimental-effort', 'unknown supported tokens stay readable verbatim');
  assert.equal(dom.window.localStorage.getItem('mac-chat-model-preference'), JSON.stringify({ model: 'fixture-model', effort: 'experimental-effort' }));
  fireEvent.change(effortSlider, { target: { value: '3' } });
  assert.equal(effortSlider.getAttribute('aria-valuetext'), 'constructor', 'unknown tokens never resolve to inherited object properties');
  assert.equal(dom.window.localStorage.getItem('mac-chat-model-preference'), JSON.stringify({ model: 'fixture-model', effort: 'constructor' }));
  fireEvent.change(screen.getByRole('slider', { name: '推理强度' }), { target: { value: '1' } });
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '使用自选模型' } });
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/messages'))));
  assert.deepEqual(requests.find((request) => request.url.endsWith('/messages'))?.body && { model: requests.find((request) => request.url.endsWith('/messages'))?.body?.model, effort: requests.find((request) => request.url.endsWith('/messages'))?.body?.effort }, { model: 'fixture-model', effort: 'high' });
});

test('Fast is metadata-gated, explicit Standard sends default, and new-chat Fast is captured on its first turn', async () => {
  modelsPayload = { models: [
    { id: 'priority-model', model: 'priority-model', displayName: 'Priority Model', description: '', isDefault: true, defaultReasoningEffort: '', supportedReasoningEfforts: [], serviceTiers: [{ id: 'priority', name: 'Fast', description: '' }] },
    { id: 'plain-model', model: 'plain-model', displayName: 'Plain Model', description: '', isDefault: false, defaultReasoningEffort: '', supportedReasoningEfforts: [], serviceTiers: [{ id: 'ultra-fast', name: 'Ultra fast', description: '' }] },
  ] };
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const modelTrigger = screen.getByRole('button', { name: /模型与推理强度：/ });
  fireEvent.click(modelTrigger);
  const fast = screen.getByRole('button', { name: 'Fast' });
  assert.equal(fast.hasAttribute('disabled'), false, 'Fast is available only from the advertised priority tier');
  assert.equal(screen.getByRole('button', { name: 'Standard' }).getAttribute('aria-pressed'), 'false', 'no initial selection means inherit');
  fireEvent.click(fast);
  assert.equal(screen.getByRole('button', { name: 'Fast' }).getAttribute('aria-pressed'), 'true');
  assert.match(modelTrigger.getAttribute('aria-label') || '', /Fast/);
  fireEvent.click(screen.getByRole('option', { name: /Plain Model/ }));
  fireEvent.click(modelTrigger);
  assert.equal(screen.getByRole('button', { name: 'Fast' }).hasAttribute('disabled'), true, 'ultra-fast metadata is not interpreted as Fast');
  assert.match(screen.getByText(/Fast 对当前模型不可用/).textContent || '', /继承/);
  fireEvent.click(screen.getByRole('button', { name: 'Standard' }));
  assert.equal(screen.getByRole('button', { name: 'Standard' }).getAttribute('aria-pressed'), 'true');
  assert.equal(dom.window.localStorage.getItem('mac-chat-model-preference'), JSON.stringify({ model: 'plain-model', effort: '', serviceTierForTurn: 'default' }));

  fireEvent.click(screen.getByRole('option', { name: /Priority Model/ }));
  fireEvent.click(modelTrigger);
  fireEvent.click(screen.getByRole('button', { name: 'Fast' }));
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '使用 Fast 启动新任务' } });
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/messages') && request.method === 'POST')));
  assert.equal(requests.find((request) => request.url === '/api/threads' && request.method === 'POST')?.body?.serviceTierForTurn, undefined, 'thread/start wrapper does not receive a per-turn override');
  assert.equal(requests.find((request) => request.url.endsWith('/messages'))?.body?.serviceTierForTurn, 'priority');
  const created = requests.find((request) => request.url === '/api/threads' && request.method === 'POST');
  assert.equal(created?.body?.model, 'priority-model');
  assert.equal(dom.window.localStorage.getItem('mac-chat-service-tier:new-thread'), 'priority', 'the chosen tier carries into the newly created conversation after its first turn');
});

test('reasoning slider supports keyboard steps, one-layer Escape, focus return, and outside dismissal', async () => {
  modelsPayload = { models: [{ id: 'fixture-model', model: 'fixture-model', displayName: 'Fixture Model', description: 'Test model', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'fast' }, { reasoningEffort: 'medium', description: 'balanced' }, { reasoningEffort: 'high', description: 'deep' }, { reasoningEffort: 'xhigh', description: 'maximum' }] }] };
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const modelTrigger = screen.getByRole('button', { name: /模型与推理强度：/ });
  fireEvent.click(modelTrigger);
  const slider = screen.getByRole('slider', { name: '推理强度' }) as HTMLInputElement;
  assert.notEqual(dom.window.document.activeElement, slider, 'opening the popup keeps the normal search focus');
  slider.focus();
  fireEvent.keyDown(slider, { key: 'Home' });
  assert.equal(slider.value, '0');
  assert.equal(dom.window.localStorage.getItem('mac-chat-model-preference'), JSON.stringify({ model: 'fixture-model', effort: 'low' }));
  fireEvent.keyDown(slider, { key: 'End' });
  assert.equal(slider.value, '3');
  fireEvent.keyDown(slider, { key: 'ArrowLeft' });
  assert.equal(slider.value, '2', 'one keydown changes exactly one discrete step');
  assert.equal(dom.window.localStorage.getItem('mac-chat-model-preference'), JSON.stringify({ model: 'fixture-model', effort: 'high' }));
  assert.equal(dom.window.document.activeElement, slider, 'keyboard changes do not move focus');

  fireEvent.keyDown(slider, { key: 'Escape' });
  assert.equal(screen.queryByRole('dialog', { name: '选择模型与推理强度' }), null, 'a single Escape dismisses the whole popup');
  assert.equal(screen.queryByRole('slider', { name: '推理强度' }), null);
  assert.equal(dom.window.document.activeElement, modelTrigger, 'Escape returns focus to the model trigger');

  fireEvent.click(modelTrigger);
  assert.ok(screen.getByRole('slider', { name: '推理强度' }));
  fireEvent.pointerDown(dom.window.document.body);
  assert.equal(screen.queryByRole('slider', { name: '推理强度' }), null, 'outside pointer closes the popup and its slider');
  assert.equal(screen.queryByRole('dialog', { name: '选择模型与推理强度' }), null, 'outside pointer closes the popup');
  assert.equal(dom.window.document.activeElement, modelTrigger, 'outside dismissal returns focus to the model trigger');
});

test('reasoning slider adapts to other models and handles single-step and empty effort sets safely', async () => {
  modelsPayload = { models: [
    { id: 'three-step', model: 'three-step', displayName: 'Three Step Model', description: 'three', isDefault: true, defaultReasoningEffort: 'unsupported-default', supportedReasoningEfforts: [{ reasoningEffort: 'small', description: '' }, { reasoningEffort: 'large', description: '' }, { reasoningEffort: 'future', description: '' }] },
    { id: 'single-step', model: 'single-step', displayName: 'Single Step Model', description: 'one', isDefault: false, defaultReasoningEffort: 'only', supportedReasoningEfforts: [{ reasoningEffort: 'only', description: '' }] },
    { id: 'no-steps', model: 'no-steps', displayName: 'No Step Model', description: 'zero', isDefault: false, defaultReasoningEffort: 'none', supportedReasoningEfforts: [] },
  ] };
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const modelTrigger = screen.getByRole('button', { name: /模型与推理强度：/ });
  fireEvent.click(modelTrigger);
  fireEvent.click(await screen.findByRole('option', { name: /Three Step Model/ }));
  fireEvent.click(modelTrigger);
  let slider = screen.getByRole('slider', { name: '推理强度' }) as HTMLInputElement;
  assert.equal(slider.max, '2');
  fireEvent.change(slider, { target: { value: '2' } });
  assert.equal(dom.window.localStorage.getItem('mac-chat-model-preference'), JSON.stringify({ model: 'three-step', effort: 'future' }));
  fireEvent.click(screen.getByRole('button', { name: '重置推理强度' }));
  assert.equal(dom.window.localStorage.getItem('mac-chat-model-preference'), JSON.stringify({ model: 'three-step', effort: 'small' }), 'unsupported defaults fall back to the first supported raw token');
  assert.equal(dom.window.document.activeElement, slider, 'reset keeps keyboard focus on the slider for continued adjustment');
  fireEvent.click(screen.getByRole('option', { name: /Single Step Model/ }));
  fireEvent.click(modelTrigger);
  slider = screen.getByRole('slider', { name: '推理强度' }) as HTMLInputElement;
  assert.equal(slider.min, '0');
  assert.equal(slider.max, '0');
  assert.equal(slider.value, '0');
  assert.equal(slider.disabled, true, 'single-effort models are represented safely without a degenerate interactive slider');
  fireEvent.click(screen.getByRole('button', { name: '重置推理强度' }));
  assert.equal(dom.window.localStorage.getItem('mac-chat-model-preference'), JSON.stringify({ model: 'single-step', effort: 'only' }));
  fireEvent.click(screen.getByRole('option', { name: /No Step Model/ }));
  fireEvent.click(modelTrigger);
  assert.ok(screen.getByText('此模型不提供推理强度选项。'), 'models with zero supported steps explain that no slider is available');
  assert.equal(screen.queryByRole('slider', { name: '推理强度' }), null);
  assert.equal((screen.getByRole('button', { name: '重置推理强度' }) as HTMLButtonElement).disabled, true, 'reset stays unavailable when a model has no supported steps');
});

test('non-retryable failed queue items say result pending, cannot edit or retry, and can be deleted', async () => {
  threadList = [summary('thread-1')];
  threadDetail = { ...detail('thread-1', []), activeTurnId: 'turn-running', queuedMessages: [{ id: 'q-ambiguous', text: '可能已执行', mode: 'full-access', status: 'failed', retryable: false, error: '传输中断', createdAt: Date.now() }] };
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'thread-1');
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.queue-summary')!);
  assert.ok(screen.getByText('结果待确认'));
  assert.equal(screen.queryByRole('button', { name: /更多队列操作 可能已执行/ }), null, 'ambiguous failures do not expose editing or retry controls');
  assert.equal(screen.queryByRole('menuitem', { name: /重试/ }), null);
  fireEvent.click(screen.getByRole('button', { name: '删除队列消息 可能已执行' }));
  await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/queue/q-ambiguous') && request.method === 'DELETE')));
  assert.equal(requests.some((request) => request.url.endsWith('/queue/q-ambiguous/retry')), false);
});

test('composer menus dismiss on Escape and outside pointer, restoring trigger focus for Escape', async () => {
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });

  const permissionTrigger = screen.getByRole('button', { name: '选择授权模式' });
  fireEvent.click(permissionTrigger);
  assert.ok(screen.getByRole('menuitemradio', { name: /完全访问/ }));
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(screen.queryByRole('menuitemradio', { name: /完全访问/ }), null);
  assert.equal(dom.window.document.activeElement, permissionTrigger);

  fireEvent.click(permissionTrigger);
  fireEvent.pointerDown(dom.window.document.body);
  assert.equal(screen.queryByRole('menuitemradio', { name: /完全访问/ }), null, 'outside pointer closes the permission menu');

  const modelTrigger = screen.getByRole('button', { name: /模型与推理强度：/ });
  fireEvent.click(modelTrigger);
  assert.ok(screen.getByRole('dialog', { name: '选择模型与推理强度' }));
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(screen.queryByRole('dialog', { name: '选择模型与推理强度' }), null);
  assert.equal(dom.window.document.activeElement, modelTrigger);

  fireEvent.click(modelTrigger);
  assert.ok(screen.getByRole('dialog', { name: '选择模型与推理强度' }));
  fireEvent.pointerDown(dom.window.document.body);
  assert.equal(screen.queryByRole('dialog', { name: '选择模型与推理强度' }), null, 'outside pointer closes the model dialog');
});

test('touch model picker avoids focusing search while desktop still focuses it', async () => {
  touchKeyboard = true;
  const touchRender = render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(screen.getByRole('button', { name: /模型与推理强度：/ }));
  const touchSearch = await screen.findByRole('textbox', { name: '搜索模型' });
  await act(async () => { await new Promise((resolve) => dom.window.setTimeout(resolve, 5)); });
  assert.notEqual(dom.window.document.activeElement, touchSearch, 'touch-only model selection does not open the software keyboard');
  touchRender.unmount();

  touchKeyboard = false;
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(screen.getByRole('button', { name: /模型与推理强度：/ }));
  const desktopSearch = await screen.findByRole('textbox', { name: '搜索模型' });
  await waitFor(() => assert.equal(dom.window.document.activeElement, desktopSearch, 'desktop keeps automatic search focus'));
});

test('composer attachments preview supported images, upload same-origin bytes, and send attachment-only messages', async () => {
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const image = makeFile('旅行 照片.png', 5, 'image/png');
  chooseFiles([image]);

  const preview = await screen.findByRole('img', { name: '旅行 照片.png 预览' });
  assert.equal(preview.getAttribute('src'), createdObjectUrls[0]);
  await screen.findByText('5 B');
  const upload = requests.find((request) => request.url === '/api/attachments' && request.method === 'POST');
  const uploadHeaders = new Headers(upload?.headers);
  assert.equal(upload?.credentials, 'same-origin');
  assert.equal(uploadHeaders.get('content-type'), 'application/octet-stream');
  assert.equal(uploadHeaders.get('x-file-name'), encodeURIComponent('旅行 照片.png'));
  assert.equal(uploadHeaders.get('x-file-type'), 'image/png');
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, false, 'ready attachments enable send without text');

  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/messages'))));
  const sent = requests.find((request) => request.url.endsWith('/messages'));
  assert.equal(sent?.body?.text, '');
  assert.deepEqual(sent?.body?.attachmentIds, ['attachment-1']);
  assert.equal(screen.queryByRole('img', { name: '旅行 照片.png 预览' }), null, 'a successful send clears the local preview');
  assert.ok(revokedObjectUrls.includes(createdObjectUrls[0]), 'a successful send revokes its object URL');

  chooseFiles([makeFile('移除预览.webp', 3, 'image/webp')]);
  await screen.findByRole('img', { name: '移除预览.webp 预览' });
  fireEvent.click(screen.getByRole('button', { name: '移除附件 移除预览.webp' }));
  assert.ok(revokedObjectUrls.includes(createdObjectUrls[1]), 'removing a draft attachment revokes its preview URL');
});

test('composer paste uploads image items, previews them, and sends attachment-only messages', async () => {
  await openDirectConversation();
  const textarea = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  const image = makeFile('粘贴.png', 7, 'image/png');
  assert.equal(fireClipboardPaste(textarea, { items: [image] }), true);

  const preview = await screen.findByRole('img', { name: '粘贴.png 预览' });
  assert.equal(preview.getAttribute('src'), createdObjectUrls[0]);
  await waitFor(() => assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, false));
  const upload = requests.find((request) => request.url === '/api/attachments' && request.method === 'POST');
  assert.equal(upload?.rawBody, image, 'the original clipboard File is uploaded without string conversion');
  assert.equal(new Headers(upload?.headers).get('x-file-name'), encodeURIComponent('粘贴.png'));
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/messages'))));
  assert.deepEqual(requests.find((request) => request.url.endsWith('/messages'))?.body?.attachmentIds, ['attachment-1']);
});

test('composer paste deduplicates items and files representations and falls back to files with a MIME filename', async () => {
  await openDirectConversation();
  const textarea = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  const sameImage = makeFile('same.webp', 6, 'image/webp');
  fireClipboardPaste(textarea, { items: [sameImage], files: [sameImage] });
  await screen.findByRole('img', { name: 'same.webp 预览' });
  await waitFor(() => assert.equal(requests.filter((request) => request.url === '/api/attachments').length, 1));

  const unnamed = new File([new Uint8Array([1, 2, 3])], '', { type: 'image/jpeg' });
  fireClipboardPaste(textarea, { files: [unnamed] });
  await screen.findByRole('img', { name: 'pasted-image.jpg 预览' });
  await waitFor(() => assert.equal(requests.filter((request) => request.url === '/api/attachments').length, 2));
  const fallbackUpload = requests.filter((request) => request.url === '/api/attachments')[1];
  assert.equal(new Headers(fallbackUpload.headers).get('x-file-name'), 'pasted-image.jpg');
  assert.equal((fallbackUpload.rawBody as Blob).size, 3);
  assert.equal(new Headers(fallbackUpload.headers).get('x-file-type'), 'image/jpeg');
});

test('text-only paste stays native while mixed image paste inserts only plain text at the selection and restores the caret', async () => {
  await openDirectConversation();
  const textarea = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: 'before after' } });
  textarea.setSelectionRange(7, 12);
  assert.equal(fireClipboardPaste(textarea, { text: 'plain text', html: '<b>must not appear</b>' }), false);
  assert.equal(textarea.value, 'before after');
  assert.equal(requests.some((request) => request.url === '/api/attachments'), false);

  textarea.setSelectionRange(7, 12);
  const prevented = fireClipboardPaste(textarea, { items: [makeFile('mixed.png', 4, 'image/png')], text: 'plain', html: '<img src="https://example.invalid/pixel">' });
  assert.equal(prevented, true);
  assert.equal(textarea.value, 'before plain');
  assert.equal(textarea.selectionStart, 12);
  assert.equal(textarea.selectionEnd, 12);
  await screen.findByRole('img', { name: 'mixed.png 预览' });

  textarea.setSelectionRange(7, 12);
  fireClipboardPaste(textarea, { items: [makeFile('same-text.png', 4, 'image/png')], text: 'plain' });
  assert.equal(textarea.value, 'before plain');
  assert.equal(textarea.selectionStart, 12, 'replacing selected text with identical clipboard text still collapses the caret at its end');
  assert.equal(textarea.selectionEnd, 12);
  await screen.findByRole('img', { name: 'same-text.png 预览' });
});

test('clipboard images reuse attachment count and size limits', async () => {
  await openDirectConversation();
  const textarea = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  fireClipboardPaste(textarea, { items: Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, index) => makeFile(`paste-${index}.png`, 4, 'image/png')) });
  await waitFor(() => assert.equal(dom.window.document.querySelectorAll('.attachment-chip').length, MAX_ATTACHMENTS_PER_MESSAGE));
  assert.match(screen.getByRole('alert').textContent || '', /最多添加 5 个附件/);

  while (dom.window.document.querySelector('.attachment-remove')) fireEvent.click(dom.window.document.querySelector('.attachment-remove')!);
  fireClipboardPaste(textarea, { files: [makeFile('oversized.png', MAX_ATTACHMENT_BYTES + 1, 'image/png')] });
  assert.match(screen.getByRole('alert').textContent || '', /超过单个附件/);
  assert.equal(dom.window.document.querySelectorAll('.attachment-chip').length, 0);
});

test('clipboard images cannot start uploads in read-only, disconnected, or busy composers', async () => {
  const readonly = { ...detail('direct-thread', [], []), readOnly: true };
  threadList = [summary('direct-thread')];
  threadDetail = readonly;
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'direct-thread');
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  const readonlyTextarea = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  fireClipboardPaste(readonlyTextarea, { items: [makeFile('readonly.png', 4, 'image/png')] });
  assert.equal(requests.some((request) => request.url === '/api/attachments'), false);

  act(() => cleanup());
  status = { ...status, state: 'disconnected', connected: false };
  threadList = [];
  threadDetail = null;
  dom.window.localStorage.removeItem('mac-chat-selected-thread');
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const disconnectedTextarea = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  fireClipboardPaste(disconnectedTextarea, { items: [makeFile('offline.png', 4, 'image/png')] });
  assert.equal(requests.some((request) => request.url === '/api/attachments'), false);

  act(() => cleanup());
  status = { ...status, state: 'connected', connected: true };
  const pending = deferredResponse();
  messagePostHandler = () => pending.promise;
  await openDirectConversation();
  const busyTextarea = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  fireEvent.change(busyTextarea, { target: { value: 'hold composer busy' } });
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, true));
  fireClipboardPaste(busyTextarea, { items: [makeFile('busy.png', 4, 'image/png')] });
  assert.equal(requests.some((request) => request.url === '/api/attachments'), false);
  await act(async () => pending.resolve(response({ turnId: 'turn-finished' })));
});

test('attachment-only user messages remain visible in restored conversation history', async () => {
  threadList = [summary('thread-files', '历史附件')];
  threadDetail = {
    ...detail('thread-files', [{ id: 'message-file', role: 'user', text: '', attachments: [{ id: 'file-1', name: '需求说明.pdf', size: 1024, mimeType: 'application/pdf', kind: 'file' }] }]),
    title: '历史附件',
  };
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'thread-files');
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  assert.ok(screen.getByLabelText('消息附件').textContent?.includes('需求说明.pdf'));
  assert.ok(screen.getByLabelText('消息附件').textContent?.includes('1.0 KB'));
});

test('an upload authorization failure clears private previews and returns to login', async () => {
  attachmentUploadStatus = 401;
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  chooseFiles([makeFile('private.png', 4, 'image/png')]);
  await screen.findByLabelText('访问令牌');
  assert.equal(screen.queryByRole('img', { name: 'private.png 预览' }), null);
  assert.ok(revokedObjectUrls.includes(createdObjectUrls[0]), 'unauthorized upload cleanup releases its object URL');
});

test('attachment selection enforces per-file, aggregate, and attachment-count limits and supports removal', async () => {
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  chooseFiles(Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, index) => makeFile(`doc-${index}.txt`)));
  await waitFor(() => assert.equal(dom.window.document.querySelectorAll('.attachment-chip').length, MAX_ATTACHMENTS_PER_MESSAGE));
  await waitFor(() => assert.equal([...dom.window.document.querySelectorAll('.attachment-chip')].every((chip) => chip.textContent?.includes('4 B')), true));
  assert.match(screen.getByRole('alert').textContent || '', /最多添加 5 个附件/);
  const firstRemove = screen.getByRole('button', { name: '移除附件 doc-0.txt' });
  fireEvent.click(firstRemove);
  assert.equal(dom.window.document.querySelectorAll('.attachment-chip').length, MAX_ATTACHMENTS_PER_MESSAGE - 1);
  while (dom.window.document.querySelector('.attachment-remove')) fireEvent.click(dom.window.document.querySelector('.attachment-remove')!);
  await waitFor(() => assert.equal(dom.window.document.querySelectorAll('.attachment-chip').length, 0));

  chooseFiles([makeFile('too-large.txt', MAX_ATTACHMENT_BYTES + 1)]);
  assert.match(screen.getByRole('alert').textContent || '', /超过单个附件/);
  chooseFiles([makeFile('aggregate-a.bin', 9 * 1024 * 1024), makeFile('aggregate-b.bin', 9 * 1024 * 1024), makeFile('aggregate-c.bin', 9 * 1024 * 1024)]);
  assert.match(screen.getByRole('alert').textContent || '', /总大小不能超过/);
  await waitFor(() => assert.equal([...dom.window.document.querySelectorAll('.attachment-chip')].every((chip) => chip.textContent?.includes('9.0 MB')), true));
});

test('five selected attachments stay queued beyond the server upload concurrency cap', async () => {
  const pending: Array<(value: ReturnType<typeof response>) => void> = [];
  attachmentUploadHandler = () => new Promise((resolve) => { pending.push(resolve); });
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  chooseFiles(Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE }, (_, index) => makeFile(`queue-${index}.txt`)));
  await waitFor(() => assert.equal(pending.length, 3));
  assert.equal(requests.filter((request) => request.url === '/api/attachments').length, 3, 'only three raw upload requests are active at once');
  for (let index = 0; index < 2; index += 1) {
    await act(async () => { pending[index](response({ id: `queue-id-${index}`, name: `queue-${index}.txt`, size: 4, mimeType: 'text/plain', kind: 'file' }, 201)); await Promise.resolve(); await Promise.resolve(); });
  }
  await waitFor(() => assert.equal(requests.filter((request) => request.url === '/api/attachments').length, 5));
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, true, 'queued uploads keep sending disabled');
  for (const [index, finish] of pending.entries()) {
    if (index < 2) continue;
    await act(async () => { finish(response({ id: `queue-id-${index}`, name: `queue-${index}.txt`, size: 4, mimeType: 'text/plain', kind: 'file' }, 201)); await Promise.resolve(); await Promise.resolve(); });
  }
  await waitFor(() => assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, false));
});

test('failed uploads can be retried once, and message failures preserve text and attachments', async () => {
  threadList = [summary('thread-1', '附件测试会话')];
  threadDetail = detail('thread-1', []);
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'thread-1');
  attachmentUploadStatus = 503;
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  chooseFiles([makeFile('report.txt')]);
  const retry = await screen.findByRole('button', { name: '重试上传 report.txt' });
  attachmentUploadStatus = 201;
  const uploadCount = () => requests.filter((request) => request.url === '/api/attachments' && request.method === 'POST').length;
  const beforeRetry = uploadCount();
  fireEvent.click(retry);
  fireEvent.click(retry);
  await screen.findByText('4 B');
  assert.equal(uploadCount(), beforeRetry + 1, 'rapid duplicate retry clicks only start one upload attempt');

  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '保留这段文字' } });
  messagePostStatus = 500;
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await screen.findByRole('alert');
  assert.match(dom.window.document.querySelector('.attachment-chip')?.textContent || '', /4 B/, 'a generic failed turn keeps its ready upload so it can be retried without reuploading');
  assert.equal((screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement).value, '保留这段文字');

  messagePostStatus = 200;
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => assert.equal(dom.window.document.querySelectorAll('.attachment-chip').length, 0));
  const sends = requests.filter((request) => request.url.endsWith('/messages'));
  assert.equal(sends.at(-1)?.body?.text, '保留这段文字');
  assert.deepEqual(sends.at(-1)?.body?.attachmentIds, ['attachment-1']);
});

test('attachment drafts remain isolated by conversation and an upload completed after removal is deleted', async () => {
  threadList = [summary('thread-a', '会话 A'), summary('thread-b', '会话 B')];
  threadDetail = { ...detail('thread-a', []), title: '会话 A' };
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'thread-a');
  const finishUploads: Array<(value: ReturnType<typeof response>) => void> = [];
  attachmentUploadHandler = () => new Promise((resolve) => { finishUploads.push(resolve); });
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  chooseFiles([makeFile('a.txt')]);
  fireEvent.click(screen.getByRole('button', { name: /^会话 B$/ }));
  await waitFor(() => assert.equal(screen.queryByText('a.txt'), null));
  chooseFiles([makeFile('b.txt')]);
  assert.ok(dom.window.document.querySelector('.attachment-chip .attachment-name')?.textContent === 'b.txt');
  fireEvent.click(screen.getByRole('button', { name: /^会话 A$/ }));
  assert.ok(dom.window.document.querySelector('.attachment-chip .attachment-name')?.textContent === 'a.txt', 'each session retains only its own attachment draft');
  fireEvent.click(screen.getByRole('button', { name: '移除附件 a.txt' }));
  await act(async () => {
    finishUploads[0](response({ id: 'orphaned-upload', name: 'a.txt', size: 4, mimeType: 'text/plain', kind: 'file' }, 201));
    await Promise.resolve();
    await Promise.resolve();
  });
  await waitFor(() => assert.ok(requests.some((request) => request.url === '/api/attachments/orphaned-upload' && request.method === 'DELETE')));
});

test('disconnect and reupload generation prevent an older upload response replacing a retry', async () => {
  let finishFirst!: (value: ReturnType<typeof response>) => void;
  let uploadAttempt = 0;
  attachmentUploadHandler = () => {
    uploadAttempt += 1;
    if (uploadAttempt === 1) return new Promise((resolve) => { finishFirst = resolve; });
    return Promise.resolve(response({ id: 'fresh-id', name: 'retry.txt', size: 4, mimeType: 'text/plain', kind: 'file' }, 201));
  };
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  chooseFiles([makeFile('retry.txt')]);
  await act(async () => { FakeEventSource.latest!.emit({ type: 'status', status: { ...status, state: 'disconnected', connected: false } }); });
  const retry = await screen.findByRole('button', { name: '重试上传 retry.txt' });
  await act(async () => { FakeEventSource.latest!.emit({ type: 'status', status: { ...status, state: 'connected', connected: true } }); });
  fireEvent.click(retry);
  await screen.findByText('4 B');
  await act(async () => {
    finishFirst(response({ id: 'stale-id', name: 'retry.txt', size: 4, mimeType: 'text/plain', kind: 'file' }, 201));
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, false, 'stale completion cannot invalidate the fresh retry');
  assert.ok(requests.some((request) => request.url === '/api/attachments/stale-id' && request.method === 'DELETE'));
});

test('attachment mutation is disabled while sending is pending and stale message references can be reuploaded', async () => {
  threadList = [summary('thread-1', '发送锁会话')];
  threadDetail = detail('thread-1', []);
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'thread-1');
  let finishMessage!: (value: ReturnType<typeof response>) => void;
  messagePostHandler = () => new Promise((resolve) => { finishMessage = resolve; });
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  chooseFiles([makeFile('locked.txt')]);
  await screen.findByText('4 B');
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  const remove = screen.getByRole('button', { name: '移除附件 locked.txt' }) as HTMLButtonElement;
  assert.equal(remove.disabled, true);
  fireEvent.click(remove);
  assert.ok(screen.getByText('locked.txt'), 'the selected upload stays with its in-flight request');
  await act(async () => { finishMessage(response({ error: 'stale attachment' }, 410)); await Promise.resolve(); });
  await screen.findByRole('button', { name: '重试上传 locked.txt' });
  messagePostHandler = null;
  fireEvent.click(screen.getByRole('button', { name: '重试上传 locked.txt' }));
  await screen.findByText('4 B');
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, false);
});

test('restored history uses the stored permission mode for resume and the next turn', async () => {
  threadList = [summary('thread-1')];
  threadDetail = detail('thread-1', []);
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'thread-1');
  dom.window.localStorage.setItem('mac-chat-permission-mode', 'on-request');
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  fireEvent.click(screen.getByRole('button', { name: '选择授权模式' }));
  assert.equal(screen.getByRole('menuitemradio', { name: /按需授权/ }).getAttribute('aria-checked'), 'true');
  fireEvent.keyDown(window, { key: 'Escape' });
  assert.ok(requests.some((request) => request.url === '/api/threads/thread-1?mode=on-request' && request.method === 'GET'), 'history resume explicitly carries the saved mode');

  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '恢复后继续' } });
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/messages'))));
  assert.equal(requests.some((request) => request.url === '/api/threads' && request.method === 'POST'), false, 'history continuation does not create a new thread');
  assert.equal(requests.find((request) => request.url.endsWith('/messages'))?.body?.mode, 'on-request');
});

test('fine-pointer Enter sends in compact layout while preserving Shift+Enter and IME composition', async () => {
  narrow = true;
  render(<App />);
  const input = await screen.findByRole('textbox', { name: '给 Codex 发消息' });
  fireEvent.change(input, { target: { value: '先不要丢失这段草稿' } });
  const shiftedEnter = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
  fireEvent(input, shiftedEnter);
  assert.equal(shiftedEnter.defaultPrevented, false, 'Shift+Enter remains a textarea newline');
  assert.equal(requests.filter((request) => request.url.endsWith('/messages')).length, 0);
  fireEvent.compositionStart(input);
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
  assert.equal(requests.filter((request) => request.url.endsWith('/messages')).length, 0, 'the explicit composition state prevents Enter from sending');
  fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229, isComposing: true });
  assert.equal(requests.filter((request) => request.url.endsWith('/messages')).length, 0);

  Object.defineProperty(dom.window.navigator, 'maxTouchPoints', { configurable: true, value: 5 });
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
  await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/messages'))));
  const sent = requests.find((request) => request.url.endsWith('/messages'));
  assert.equal(sent?.body?.text, '先不要丢失这段草稿');
  await waitFor(() => assert.equal((screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement).value, ''));
  assert.ok(requests.some((request) => request.url === '/api/threads' && request.method === 'POST'));
});

test('empty composer ArrowUp recalls the latest non-failed user text without attachment metadata', async () => {
  const history: ThreadDetail['messages'] = [
    { id: 'sent-user', role: 'user', text: '  上一次发送\n保留原样  ', status: 'completed', attachments: [{ id: 'file-1', name: 'notes.txt', size: 4, mimeType: 'text/plain', kind: 'file' }] },
    { id: 'sent-assistant', role: 'assistant', text: '已处理', status: 'completed' },
    { id: 'failed-user', role: 'user', text: '失败内容不应覆盖', status: 'failed' },
  ];
  await openDirectConversation(history);
  const input = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  const recall = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true });
  fireEvent(input, recall);
  assert.equal(recall.defaultPrevented, true);
  assert.equal(input.value, '  上一次发送\n保留原样  ');
  assert.equal(requests.filter((request) => request.url.endsWith('/messages')).length, 0, 'recall only edits the draft; it never sends');

  fireEvent.change(input, { target: { value: '第一行\n第二行' } });
  const moveCaret = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true });
  fireEvent(input, moveCaret);
  assert.equal(moveCaret.defaultPrevented, false, 'ArrowUp in a non-empty multiline draft keeps native caret movement');
  assert.equal(input.value, '第一行\n第二行');

  fireEvent.change(input, { target: { value: '' } });
  const modified = new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true });
  fireEvent(input, modified);
  assert.equal(modified.defaultPrevented, false, 'modified ArrowUp is not intercepted');
  fireEvent.compositionStart(input);
  const composing = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true });
  fireEvent(input, composing);
  assert.equal(composing.defaultPrevented, false, 'IME ArrowUp is not intercepted');
  assert.equal(input.value, '');
});

test('touch-only displays keep Enter as newline, while a touch laptop follows its primary pointer', async () => {
  touchKeyboard = true;
  render(<App />);
  const input = await screen.findByRole('textbox', { name: '给 Codex 发消息' });
  fireEvent.change(input, { target: { value: '触屏输入保留换行' } });
  const touchEnter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true });
  fireEvent(input, touchEnter);
  assert.equal(touchEnter.defaultPrevented, false, 'touch-only input keeps Enter as a newline even on a wide layout');
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(requests.filter((request) => request.url.endsWith('/messages')).length, 0);
  assert.equal(requests.filter((request) => request.url === '/api/threads' && request.method === 'POST').length, 0, 'touch-only Enter does not create a thread');

  touchKeyboard = false;
  Object.defineProperty(dom.window.navigator, 'maxTouchPoints', { configurable: true, value: 5 });
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
  await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/messages'))));
  assert.equal(requests.find((request) => request.url.endsWith('/messages'))?.body?.text, '触屏输入保留换行', 'a touch-capable laptop with a fine primary pointer sends Enter');
});

test('mobile Enter remains a newline and the history drawer closes accessibly with Escape', async () => {
  narrow = true;
  touchKeyboard = true;
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const input = screen.getByRole('textbox', { name: '给 Codex 发消息' });
  fireEvent.change(input, { target: { value: '第一行' } });
  const mobileEnter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true });
  fireEvent(input, mobileEnter);
  assert.equal(mobileEnter.defaultPrevented, false, 'mobile Enter remains available for a newline');
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(requests.filter((request) => request.url.endsWith('/messages')).length, 0);
  assert.equal(requests.filter((request) => request.url === '/api/threads' && request.method === 'POST').length, 0, 'mobile Enter does not create a thread');

  const open = screen.getByRole('button', { name: '打开对话历史' });
  fireEvent.click(open);
  const drawer = screen.getByRole('dialog', { name: '对话历史' });
  assert.equal(drawer.getAttribute('aria-modal'), 'true');
  assert.equal(open.getAttribute('aria-expanded'), 'true');
  fireEvent.keyDown(window, { key: 'Escape' });
  await waitFor(() => assert.equal(open.getAttribute('aria-expanded'), 'false'));
  assert.equal(drawer.getAttribute('aria-hidden'), 'true');
});

test('phone header settings and history controls remain reachable alongside theme settings', async () => {
  narrow = true;
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });

  const title = dom.window.document.querySelector('.topbar-title-text');
  assert.equal(title?.textContent, '工作');
  assert.equal(dom.window.document.querySelector('.topbar-title')?.textContent, '工作CODEX', 'the shared header title uses the new-chat fallback on phone');
  const settingsTrigger = dom.window.document.querySelector<HTMLButtonElement>('.topbar-phone-settings')!;
  assert.equal(settingsTrigger.getAttribute('aria-label'), '更多对话选项');
  fireEvent.click(settingsTrigger);
  await screen.findByRole('dialog', { name: '连接与设置' });
  fireEvent.click(screen.getByRole('radio', { name: '深色' }));
  assert.equal(dom.window.document.documentElement.dataset.theme, 'dark', 'theme remains reachable through the real settings dialog');
  fireEvent.click(screen.getByRole('button', { name: '关闭设置' }));
  await waitFor(() => assert.equal(dom.window.document.activeElement, settingsTrigger));

  const historyTrigger = screen.getByRole('button', { name: '打开对话历史' });
  fireEvent.click(historyTrigger);
  assert.ok(screen.getByRole('dialog', { name: '对话历史' }), 'the round phone menu button opens the accessible drawer');
  assert.equal(historyTrigger.getAttribute('aria-expanded'), 'true');
  fireEvent.keyDown(window, { key: 'Escape' });
  await waitFor(() => assert.equal(historyTrigger.getAttribute('aria-expanded'), 'false'));
  assert.ok(dom.window.document.querySelector('.topbar-new .phone-new-icon'), 'the phone compose action uses the pencil glyph');
});

test('header title follows the active thread summary, loaded snapshot, live snapshot, and new-chat fallback', async () => {
  threadList = [summary('title-a', '会话 A'), summary('title-b', '会话 B')];
  threadDetail = { ...detail('title-a'), title: '会话 A' };
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });

  const title = dom.window.document.querySelector('.topbar-title-text')!;
  assert.equal(title.textContent, '工作', 'desktop starts with the same fallback as phone');
  assert.equal(dom.window.document.querySelector('.topbar-title')?.textContent, '工作CODEX');
  assert.equal(dom.window.document.querySelector('.topbar-title-desktop'), null, 'the desktop brand is not repeated in the header');

  const delayedDetail = deferredResponse();
  threadDetailHandler = () => delayedDetail.promise;
  fireEvent.click(await screen.findByRole('button', { name: /^会话 B$/ }));
  await waitFor(() => assert.equal(title.textContent, '会话 B', 'while loading, use only the newly selected thread summary'));
  delayedDetail.resolve(response({ ...detail('title-b'), title: '会话 B 加载后' }));
  await waitFor(() => assert.equal(title.textContent, '会话 B 加载后'));

  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', threadId: 'title-b', thread: { ...detail('title-b'), title: '会话 B 实时标题' } });
  });
  assert.equal(title.textContent, '会话 B 实时标题', 'the current SSE snapshot updates the header title');

  threadDetailHandler = null;
  fireEvent.click(screen.getByRole('button', { name: /^会话 A$/ }));
  await waitFor(() => assert.equal(title.textContent, '会话 A', 'switching away does not retain the previous active title'));

  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.topbar-new')!);
  assert.equal(title.textContent, '工作', 'new chat restores the fallback title');
});

test('returning to the tab refreshes history, retries a truncated detail, and ignores older SSE frames', async () => {
  const id = 'resume-tab';
  const old = {
    ...detail(id, [{ id: 'previous', role: 'assistant', text: '页面原有的回复' }]),
    revision: { epoch: 'backend', sequence: 1 },
  };
  const latest = {
    ...detail(id, [{ id: 'latest', role: 'assistant', text: '从历史补回的最新回复' }]),
    revision: { epoch: 'backend', sequence: 3 },
  };
  threadList = [summary(id, '当前会话')];
  threadDetail = old;
  dom.window.localStorage.setItem('mac-chat-selected-thread', id);
  render(<App />);
  await screen.findByText('页面原有的回复');
  documentHidden = true;
  await act(async () => { dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange')); });
  threadList = [summary('new-elsewhere', '在另一端新建的会话'), ...threadList];
  let reads = 0;
  threadDetailHandler = async () => ++reads === 1
    ? { ...response(undefined), json: async () => { throw new TypeError('response body closed'); } }
    : response(latest);
  documentHidden = false;
  await act(async () => { dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange')); });
  assert.ok(screen.getByText('页面原有的回复'), 'keep the current conversation visible during the refresh');
  await screen.findByRole('button', { name: /^在另一端新建的会话$/ });
  await screen.findByText('从历史补回的最新回复');
  assert.equal(reads, 2);

  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', threadId: id, thread: {
      ...old, revision: { epoch: 'backend', sequence: 2 },
    } });
  });
  assert.ok(screen.getByText('从历史补回的最新回复'));
  assert.equal(screen.queryByText('页面原有的回复'), null);
});

test('resync fail-closes stale approvals, reruns one coalesced read, and ignores the older in-flight snapshot', async () => {
  const stale = detail('resync-thread', [], [{ id: 'approval-old', threadId: 'resync-thread', kind: 'command', title: '旧审批', description: 'must not be actionable' }]);
  threadList = [summary('resync-thread', '待重同步')];
  threadDetail = stale;
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'resync-thread');
  const syncReads: Array<ReturnType<typeof deferredResponse>> = [];
  render(<App />);
  await screen.findByRole('heading', { name: '旧审批' });
  threadDetailHandler = () => {
    const read = deferredResponse();
    syncReads.push(read);
    return read.promise;
  };

  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'resync', scope: 'all', droppedEvents: 4 });
  });
  assert.ok(screen.getByText('正在打开对话…'), 'show loading during the resync debounce, before the detail request');
  assert.equal(screen.queryByText('此对话暂为只读'), null);
  assert.equal(screen.queryByText('暂时无法载入这条对话。'), null);
  await waitFor(() => assert.equal(syncReads.length, 1));
  assert.ok(screen.queryByRole('heading', { name: '旧审批' }) === null, 'stale approval content is hidden while the read is uncertain');
  assert.ok((screen.getByRole('button', { name: '选择授权模式' }) as HTMLButtonElement).disabled);
  assert.equal(requests.filter((request) => request.method === 'POST' && request.url.startsWith('/api/approvals/')).length, 0);

  await act(async () => { FakeEventSource.latest!.emit({ type: 'resync', scope: 'all', droppedEvents: 2 }); });
  const fresh = { ...detail('resync-thread', [{ id: 'fresh', role: 'assistant' as const, text: 'fresh result', status: 'completed' as const }], []) };
  await act(async () => { syncReads[0]!.resolve(response(stale)); await Promise.resolve(); });
  await waitFor(() => assert.equal(syncReads.length, 2), { timeout: 1000 });
  assert.ok(screen.queryByRole('heading', { name: '旧审批' }) === null, 'the second gap does not allow the first response to unlock stale state');
  await act(async () => { syncReads[1]!.resolve(response(fresh)); });
  await waitFor(() => assert.ok(screen.getByText('fresh result')));
  assert.equal((screen.getByRole('button', { name: '选择授权模式' }) as HTMLButtonElement).disabled, false);
  assert.equal(requests.filter((request) => request.method === 'POST' && request.url.endsWith('/messages')).length, 0, 'resync never resends a task');
});

test('a late unauthenticated resync session check cannot sign out a newer login', async () => {
  const id = 'late-session-resync';
  threadList = [summary(id, '旧会话')];
  threadDetail = detail(id, [{ id: 'old', role: 'assistant', text: '旧登录内容', status: 'completed' }]);
  dom.window.localStorage.setItem('mac-chat-selected-thread', id);
  render(<App />);
  await screen.findByText('旧登录内容');

  const pendingSession = deferredResponse();
  sessionHandler = () => pendingSession.promise;
  const before = requests.filter((request) => request.url === '/api/session').length;
  await act(async () => { FakeEventSource.latest!.emit({ type: 'resync', scope: 'all', droppedEvents: 1 }); });
  await waitFor(() => assert.ok(requests.filter((request) => request.url === '/api/session').length > before));

  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  fireEvent.click(await screen.findByRole('button', { name: '退出此浏览器' }));
  await screen.findByLabelText('访问令牌');
  threadList = [];
  threadDetail = null;
  sessionHandler = null;
  fireEvent.change(screen.getByLabelText('访问令牌'), { target: { value: 'new-login' } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });

  await act(async () => { pendingSession.resolve(response({ authenticated: false })); });
  assert.ok(screen.getByRole('textbox', { name: '给 Codex 发消息' }), 'the newer login remains active');
  assert.equal(screen.queryByLabelText('访问令牌'), null);
  assert.equal(dom.window.document.body.textContent?.includes('旧登录内容'), false);
});

test('a late deleted-thread 404 from an old resync cannot remove the same thread after login changes', async () => {
  const id = 'late-delete-resync';
  threadList = [summary(id, '同一会话')];
  threadDetail = detail(id, [{ id: 'old', role: 'assistant', text: '旧快照', status: 'completed' }]);
  dom.window.localStorage.setItem('mac-chat-selected-thread', id);
  render(<App />);
  await screen.findByText('旧快照');

  const pendingRead = deferredResponse();
  threadDetailHandler = () => pendingRead.promise;
  await act(async () => { FakeEventSource.latest!.emit({ type: 'resync', scope: 'all', droppedEvents: 1 }); await new Promise((resolve) => setTimeout(resolve, 175)); });
  await waitFor(() => assert.ok(requests.some((request) => request.url.startsWith(`/api/threads/${id}?`))));

  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  fireEvent.click(await screen.findByRole('button', { name: '退出此浏览器' }));
  await screen.findByLabelText('访问令牌');
  authenticated = false;
  threadList = [summary(id, '新登录会话')];
  threadDetail = detail(id, [{ id: 'fresh', role: 'assistant', text: '新登录快照', status: 'completed' }]);
  threadDetailHandler = null;
  fireEvent.change(screen.getByLabelText('访问令牌'), { target: { value: 'new-login' } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(screen.getByRole('button', { name: /^新登录会话$/ }));
  await screen.findByText('新登录快照');

  await act(async () => { pendingRead.resolve(response({ error: '该对话已被删除。' }, 404)); });
  assert.ok(dom.window.document.querySelector(`[data-thread-id="${id}"]`), 'the old tombstone cannot remove a current-session history row');
  assert.ok(screen.getByText('新登录快照'));
  assert.equal(screen.queryByText('旧快照'), null);
});

test('desktop history collapses to an accessible rail with history, new-chat, settings, and theme controls', async () => {
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const sidebar = dom.window.document.querySelector<HTMLElement>('.sidebar')!;
  const sidebarTop = sidebar.querySelector<HTMLElement>('.sidebar-top')!;
  assert.equal(sidebarTop.children[0].classList.contains('brand-button'), true, 'the brand stays at the left of the desktop header');
  assert.equal(sidebarTop.children[1].classList.contains('sidebar-collapse'), true, 'the collapse control follows the brand and is pushed to the right');
  fireEvent.click(screen.getByRole('button', { name: '收起侧边栏' }));
  assert.ok(sidebar.classList.contains('is-desktop-collapsed'));
  assert.ok(sidebar.querySelector<HTMLButtonElement>('.new-chat-button[aria-label="新建对话"]'));
  assert.ok(sidebar.querySelector<HTMLButtonElement>('.settings-button[aria-label="连接与设置"]'));
  assert.ok(sidebar.querySelector<HTMLButtonElement>('.sidebar-theme'));

  const settingsTrigger = sidebar.querySelector<HTMLButtonElement>('.settings-button')!;
  settingsTrigger.focus();
  fireEvent.click(settingsTrigger);
  await screen.findByRole('dialog', { name: '连接与设置' });
  fireEvent.click(screen.getByRole('button', { name: '关闭设置' }));
  await waitFor(() => assert.equal(dom.window.document.activeElement, settingsTrigger));

  const historyToggle = screen.getByRole('button', { name: '展开对话历史侧栏' });
  fireEvent.click(historyToggle);
  assert.ok(!sidebar.classList.contains('is-desktop-collapsed'), 'the topbar history control restores the full sidebar');
  assert.equal(historyToggle.getAttribute('aria-expanded'), 'true');
});

test('a collapsed desktop sidebar reopens as a compact drawer and returns collapsed without a stale backdrop', async () => {
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const appShell = dom.window.document.querySelector<HTMLElement>('.app-shell')!;
  const sidebar = dom.window.document.querySelector<HTMLElement>('.sidebar')!;
  fireEvent.click(screen.getByRole('button', { name: '收起侧边栏' }));
  assert.ok(sidebar.classList.contains('is-desktop-collapsed'));
  assert.ok(appShell.classList.contains('has-collapsed-sidebar'));

  await setNarrowLayout(true);
  const menu = screen.getByRole('button', { name: '打开对话历史' });
  assert.equal(sidebar.classList.contains('is-desktop-collapsed'), false, 'compact layout does not expose desktop rail styling');
  assert.equal(dom.window.document.querySelector('.drawer-backdrop.is-open'), null);
  fireEvent.click(menu);
  assert.ok(sidebar.classList.contains('mobile-drawer'));
  assert.ok(dom.window.document.querySelector('.drawer-backdrop.is-open'));

  await setNarrowLayout(false);
  assert.ok(sidebar.classList.contains('is-desktop-collapsed'), 'the desktop collapsed preference survives the compact drawer');
  assert.equal(sidebar.classList.contains('mobile-drawer'), false);
  assert.equal(dom.window.document.querySelector('.drawer-backdrop.is-open'), null, 'returning to desktop leaves no drawer overlay');
  assert.equal(menu.getAttribute('aria-expanded'), 'false');
});

test('live breakpoint changes clear drawer state and focus traps without leaving hidden focus targets', async () => {
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const sidebar = dom.window.document.querySelector<HTMLElement>('.sidebar')!;
  const settingsTrigger = screen.getByRole('button', { name: '连接与设置' });
  settingsTrigger.focus();

  await setNarrowLayout(true);
  const menu = screen.getByRole('button', { name: '打开对话历史' });
  assert.equal(sidebar.getAttribute('aria-hidden'), 'true');
  assert.ok(sidebar.hasAttribute('inert'));
  assert.equal(dom.window.document.activeElement, menu, 'focus leaves the sidebar as it becomes inert');
  assert.equal(dom.window.document.querySelector('.drawer-backdrop.is-open'), null);

  fireEvent.click(menu);
  const drawer = screen.getByRole('dialog', { name: '对话历史' });
  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  await screen.findByRole('dialog', { name: '连接与设置' });
  assert.equal(drawer.getAttribute('aria-hidden'), 'true', 'the background drawer is hidden while settings are modal');
  assert.ok(drawer.hasAttribute('inert'));
  fireEvent.keyDown(window, { key: 'Escape' });
  await waitFor(() => assert.equal(screen.queryByRole('dialog', { name: '连接与设置' }), null));
  assert.equal(drawer.getAttribute('aria-modal'), 'true', 'the drawer remains open after the settings dialog closes');

  await setNarrowLayout(false);
  assert.equal(sidebar.getAttribute('aria-hidden'), 'false');
  assert.equal(sidebar.hasAttribute('inert'), false);
  assert.equal(sidebar.classList.contains('mobile-drawer'), false);
  assert.equal(dom.window.document.querySelector('.drawer-backdrop.is-open'), null);
  assert.equal(menu.getAttribute('aria-expanded'), 'true', 'desktop expanded state is independent of the former drawer');
  fireEvent.keyDown(window, { key: 'Escape' });
  assert.equal(menu.getAttribute('aria-expanded'), 'true', 'no stale drawer Escape handler toggles the desktop sidebar');

  const threadSearch = sidebar.querySelector<HTMLInputElement>('input[type="search"]')!;
  threadSearch.focus();
  await setNarrowLayout(true);
  assert.equal(dom.window.document.activeElement, menu, 'a focused history control is not left inside the inert closed drawer');
});

test('desktop layout CSS contracts keep content readable, bounded, and scrollable', () => {
  assert.match(responsiveStyles, /@media \(max-width: 959px\)/);
  assert.match(responsiveStyles, /@media \(min-width: 960px\)/);
  const desktopStyles = extractCssBlock(responsiveStyles, '@media (min-width: 960px)');
  assert.match(desktopStyles, /\.assistant-message[^\{]*\{[^}]*font-size: 16px/s);
  assert.match(desktopStyles, /\.sidebar\.is-desktop-collapsed \.sidebar-top[^\{]*\{[^}]*justify-content: center/s);
  assert.match(desktopStyles, /\.sidebar\.is-desktop-collapsed \.sidebar-collapse[^\{]*\{[^}]*margin: 0 auto/s);
  assert.match(desktopStyles, /\.markdown-body table[^\{]*\{[^}]*font-size: 13px/s);
  assert.match(desktopStyles, /\.code-shell pre[^\{]*\{[^}]*font-size: 12px/s);
  assert.match(responsiveStyles, /@media \(pointer: coarse\) and \(hover: none\)[^\{]*\{[^}]*\.desktop-keyboard-hint[^\{]*\{[^}]*display: none/s);
  assert.match(responsiveStyles, /@media \(pointer: coarse\)[^\{]*\{[^}]*\.attachment-add \{ min-height: 44px; \}[^}]*\.attachment-retry, \.attachment-remove \{ min-width: 44px; min-height: 44px; \}/s);
  assert.match(responsiveStyles, /\.permission-trigger \{ position: relative; top: 2px;/, 'the permission label is nudged down without adding layout height');
  assert.match(responsiveStyles, /@media \(pointer: coarse\) \{\s*\.attachment-add, \.permission-trigger, \.model-trigger, \.dictation-button, \.composer-stop, \.composer-actions > \.send-button \{ min-width: 44px; min-height: 44px; \}/, 'the permission trigger keeps its coarse-pointer touch target');
  assert.match(responsiveStyles, /@media \(max-width: 959px\)[\s\S]*?\.model-menu \{ position: fixed; right: 12px; bottom: 72px; left: auto; width: min\(340px, calc\(100vw - 24px\)\)/s);
  assert.match(responsiveStyles, /@media \(pointer: coarse\)[\s\S]*?\.composer-stop, \.composer-actions > \.send-button \{ min-width: 44px; min-height: 44px; \}/s);
  const phoneStyles = responsiveStyles.slice(responsiveStyles.indexOf('/* Phone chat surface'));
  assert.match(phoneStyles, /@media \(max-width: 575px\)[\s\S]*?\.composer-bottom \{ display: grid; min-height: 44px; grid-template-columns: auto minmax\(0, 1fr\) auto;/s, 'the phone composer controls share one compact tools row');
  assert.match(phoneStyles, /\.composer-leading \{ grid-column: 1; grid-row: 1;/);
  assert.match(phoneStyles, /\.composer-trailing \{ display: grid;[^}]*grid-column: 2; grid-row: 1;/s);
  assert.match(phoneStyles, /\.composer-actions \{ grid-column: 3; grid-row: 1;/);
  assert.match(phoneStyles, /\.permission-trigger span \{ position: absolute;[^}]*clip: rect\(0, 0, 0, 0\)/s, 'mobile authorization stays present as an accessible icon-only control');
  assert.match(phoneStyles, /\.composer-actions > \.send-button, \.composer-stop \{ width: 44px; min-width: 44px; min-height: 44px; height: 44px;/);
  assert.match(phoneStyles, /\.attachment-add > svg, \.dictation-button > svg \{ width: 24px; height: 24px; \}/, 'larger add and microphone glyphs are scoped to phone CSS');
  assert.match(phoneStyles, /\.model-trigger \{ width: 100%; max-width: none; min-width: 0;/, 'the model label can shrink instead of displacing active-task controls');
  assert.match(phoneStyles, /\.model-menu \{ right: 12px; bottom: calc\(84px \+ env\(safe-area-inset-bottom\)\);[^}]*max-height: min\(520px, calc\(100dvh - 116px - env\(safe-area-inset-top\)\)\)/s, 'the phone model menu remains scrollable inside short viewports');
  assert.match(phoneStyles, /\.composer-area \{ z-index: 4; \}/, 'the fixed model menu can layer above the phone header while staying below drawers and dialogs');
  assert.match(phoneStyles, /\.queue-bar \{ width: 100%; \}/, 'the queue avoids a second horizontal inset inside the padded composer area');
  assert.match(phoneStyles, /\.queue-summary \{ min-width: 0; white-space: nowrap; \}/, 'the queue title stays on one line at narrow phone widths');
  assert.match(phoneStyles, /@media \(max-width: 575px\) and \(max-height: 480px\) \{\s*\.composer textarea \{ max-height: 64px; \}\s*\.queue-list \{ max-height: 64px; \}\s*\}/, 'short phone viewports cap the draft and scroll the queue internally so composer actions remain visible');
  assert.match(phoneStyles, /\.conversation \{ min-height: 0;[^}]*background: #fff;/);
  assert.match(phoneStyles, /\.conversation-context \{ display: none; \}/);
  assert.match(phoneStyles, /\.user-message p \{ max-width: 84%;[^}]*border-radius: 24px;[^}]*font-size: 17px;/);
  assert.match(phoneStyles, /:root\[data-theme="dark"\] \.user-message p \{ background: #3b3b3b;/);
  assert.match(phoneStyles, /:root\[data-theme="dark"\] \.composer \{ border-color: #333; background: #212121; \}/);
  assert.match(responsiveStyles, /\.topbar-phone-settings, \.phone-new-icon \{ display: none; \}/, 'phone-only header controls start hidden outside the phone media query');
  assert.match(responsiveStyles, /\.topbar-title-text \{[^}]*min-width: 0;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/, 'long active thread names are truncated inside the header title');
  assert.match(responsiveStyles, /\.topbar-title \{[^}]*max-width: calc\(100% - 150px\)/, 'desktop title leaves room for the left and right header actions');
  assert.match(phoneStyles, /\.topbar-actions \.topbar-theme \{ display: none; \}/);
  assert.match(responsiveStyles, /\.queue-bar-header \.queue-more-menu \{ top: auto; bottom: calc\(100% \+ 3px\); \}/);
  assert.match(responsiveStyles, /\.queue-item-menu \{ position: static;/);
  assert.match(responsiveStyles, /:root\[data-theme="dark"\] \.composer-popup \{[^}]*background: var\(--theme-surface\)/);
  assert.match(responsiveStyles, /:root\[data-theme="dark"\] \.queue-bar \{[^}]*background: #2c2c2c/);
  assert.match(responsiveStyles, /\.tool-summary-copy[^\{]*\{[^}]*min-width: 0;[^}]*overflow-wrap: anywhere/s);
  assert.match(responsiveStyles, /\.approval-heading div[^\{]*\{[^}]*min-width: 0;[^}]*overflow-wrap: anywhere/s);
  assert.match(responsiveStyles, /\.approval-card h3[^\{]*\{[^}]*overflow-wrap: anywhere/s);
  assert.match(responsiveStyles, /\.approval-card > p:not\(\.approval-footnote\)[^\{]*\{[^}]*overflow-wrap: anywhere/s);
  assert.match(responsiveStyles, /\.message-column[^\{]*\{[^}]*860px/s);
  assert.match(responsiveStyles, /\.composer[^\{]*\{[^}]*860px/s);
  assert.match(responsiveStyles, /\.table-scroll[^\{]*\{[^}]*overflow-x: auto/s);
  assert.match(responsiveStyles, /\.markdown-body[^\{]*\{[^}]*overflow-wrap: anywhere/s);
  assert.match(responsiveStyles, /\.code-shell pre[^\{]*\{[^}]*overflow: auto/s);
  assert.match(responsiveStyles, /\.conversation[^\{]*\{[^}]*overflow: auto/s);
  assert.match(responsiveStyles, /\.thread-list[^\{]*\{[^}]*flex: 1 1 0%;[^}]*min-width: 0; min-height: 0; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain/s);
  assert.match(responsiveStyles, /\.sidebar[^\{]*\{[^}]*min-width: 0/s);
  assert.match(desktopStyles, /\.sidebar[^\{]*\{[^}]*flex-basis: 264px; width: 264px/s);
  assert.match(desktopStyles, /\.sidebar\.is-desktop-collapsed[^\{]*\{[^}]*width: 64px; min-width: 0/s);
  assert.match(responsiveStyles, /\.thread-item[^\{]*\{[^}]*min-width: 0/s);
  assert.match(responsiveStyles, /\.thread-title-main[^\{]*\{[^}]*overflow: hidden; text-overflow: ellipsis; white-space: nowrap/s);
  assert.match(responsiveStyles, /\.thread-title small[^\{]*\{[^}]*overflow: hidden;[^}]*text-overflow: ellipsis; white-space: nowrap/s);
  assert.match(responsiveStyles, /\.thread-item time[^\{]*\{[^}]*flex: 0 0 auto/s);
  assert.match(responsiveStyles, /\.app-shell[^\{]*\{[^}]*height: 100vh; height: 100dvh/s);
  assert.match(responsiveStyles, /\.settings-dialog[^\{]*\{[^}]*max-height: min\(88vh, 750px\); max-height: min\(88dvh, 750px\)/s);
  assert.match(responsiveStyles, /\.signed-out-shell[^\{]*\{[^}]*overflow-y: auto/s);
  assert.match(responsiveStyles, /\.dialog-backdrop[^\{]*\{[^}]*z-index: 40/s);
});

test('phone and coarse-pointer controls keep readable text and 44px targets without widening the layout', () => {
  const touchStyles = extractCssBlock(responsiveStyles, '@media (max-width: 575px), (pointer: coarse)');
  assert.match(responsiveStyles, /\.composer textarea \{[^}]*font-size: 15px;/, 'the desktop composer retains its compact base size');
  assert.match(touchStyles, /\.composer textarea, \.model-search input, \.queue-edit textarea \{ font-size: 16px; \}/);
  assert.match(touchStyles, /\.composer-popup button,[\s\S]*?\.composer-popup \.effort-reset \{ min-height: 44px !important; \}/);
  assert.match(touchStyles, /\.queue-icon-button \{ min-height: 44px !important; \}/);
  assert.match(touchStyles, /\.queue-icon-button:not\(\.queue-guide-button\) \{ min-width: 44px !important; \}/);
  assert.match(touchStyles, /\.queue-summary, \.queue-more-menu button \{ min-height: 44px; \}/);
  assert.match(touchStyles, /\.queue-edit button \{ min-width: 44px; min-height: 44px; \}/);
  assert.match(touchStyles, /\.queue-item-meta > span \{ min-width: 0; overflow-wrap: anywhere; \}/);
  assert.match(responsiveStyles, /\.queue-bar \{[^}]*width: min\(calc\(100% - 26px\), 834px\)/);
  assert.match(responsiveStyles, /@media \(max-width: 959px\)[\s\S]*?\.composer-popup \{ max-width: calc\(100vw - 20px\); \}/);
  assert.match(responsiveStyles, /\.model-menu \{[^}]*width: min\(340px, calc\(100vw - 24px\)\)/, 'the model popup stays viewport bounded');
  assert.match(responsiveStyles, /\.effort-slider::-webkit-slider-thumb/);
  assert.match(responsiveStyles, /\.effort-slider::-moz-range-thumb/);
  assert.match(responsiveStyles, /:root\[data-theme="dark"\] \.effort-slider-track::before \{ background: #1687ef; \}/, 'dark mode retains the blue selected track');
  assert.match(responsiveStyles, /@media \(pointer: coarse\)[\s\S]*?\.effort-slider-wrap \{ height: 44px; \}/, 'coarse pointers keep a full-height slider hit area');
  assert.match(responsiveStyles, /\.effort-slider-track \{[^}]*top: 50%;[^}]*transform: translateY\(-50%\)/, 'the slider track stays vertically aligned with its thumb');
  assert.match(responsiveStyles, /\.effort-slider-dots \{[^}]*top: 50%;[^}]*transform: translateY\(-50%\)/, 'the slider step markers stay vertically aligned with its track');
  assert.match(responsiveStyles, /@media \(pointer: coarse\)[\s\S]*?\.effort-slider-label \{[^}]*grid-template-columns: 44px minmax\(0, 1fr\) 44px;/, 'coarse pointers reserve independent 44px columns for slider label controls');
});

test('long mixed-language history rows keep complete content and the main chat surface in the DOM', async () => {
  const longPath = `/Users/test/Projects/${'非常に長いプロジェクト名-and-nested-directory/'.repeat(10)}application`;
  const longTitle = `${'A long English discussion title and 中文会话标题 '.repeat(8)}`;
  const longPreview = `${'Recent message preview '.repeat(8)}`;
  threadList = Array.from({ length: 36 }, (_, index) => ({
    ...summary(`long-thread-${index}`, `${index}: ${longTitle}`),
    updatedAt: 1_700_000_000_000 - index,
    preview: index % 2 ? `${longPreview}${index}` : '',
    cwd: longPath,
  }));

  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });

  const sidebar = dom.window.document.querySelector<HTMLElement>('.sidebar')!;
  const list = sidebar.querySelector<HTMLElement>('.thread-list')!;
  const items = [...list.querySelectorAll<HTMLButtonElement>('.thread-item')];
  assert.equal(items.length, 36, 'the fetched session list remains rendered');
  assert.match(items[0].querySelector('.thread-title-main')?.textContent || '', /English discussion title and 中文会话标题/);
  assert.equal(items[0].querySelector('small')?.textContent, longPath, 'a long working directory remains present as the fallback preview');
  assert.equal(items[1].querySelector('small')?.textContent, `${longPreview}1`, 'a long message preview remains present');
  assert.ok(dom.window.document.querySelector('.chat-panel .conversation'), 'the conversation area remains alongside the history');
  assert.ok(dom.window.document.querySelector('.chat-panel .composer'), 'the composer remains alongside the history');
});

test('sidebar order advances only on terminal turns and survives list refresh and history paging', async () => {
  const oldThread = { ...detail('old-thread', []), title: '旧话题', preview: '初始预览', updatedAt: 1_000, sortAt: 1_000 };
  const newer = { ...summary('newer-thread', '较新话题'), updatedAt: 2_000, sortAt: 2_000 };
  const tieA = { ...summary('tie-a', '同时间 A'), updatedAt: 1_500, sortAt: 1_500 };
  const tieB = { ...summary('tie-b', '同时间 B'), updatedAt: 1_500, sortAt: 1_500 };
  threadList = [newer, tieA, tieB, oldThread];
  threadListNextCursor = 'older-page';
  threadHistoryPage = [{ ...summary('history-old', '更早历史'), updatedAt: 1_200 }];
  let oldThreadSnapshot: ThreadDetail = oldThread;
  threadDetailHandler = async () => response(oldThreadSnapshot);

  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const rowIds = () => [...dom.window.document.querySelectorAll<HTMLElement>('.thread-row')].map((row) => row.dataset.threadId);
  const oldRow = () => dom.window.document.querySelector<HTMLElement>('[data-thread-id="old-thread"]')!;
  const oldButton = () => oldRow().querySelector<HTMLButtonElement>('.thread-item')!;
  assert.deepEqual(rowIds(), ['newer-thread', 'tie-a', 'tie-b', 'old-thread']);

  fireEvent.click(oldButton());
  await screen.findByRole('log', { name: '对话消息' });

  const submitted = {
    ...oldThread, updatedAt: 8_000, preview: '正在提交',
    messages: [{ id: 'user-turn', role: 'user' as const, text: '保留用户消息', status: 'completed' as const }],
  };
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', threadId: 'old-thread', thread: submitted }); });
  assert.deepEqual(rowIds(), ['newer-thread', 'tie-a', 'tie-b', 'old-thread'], 'the pre-start submission timestamp does not move the row');
  assert.equal(oldRow().querySelector('.thread-running-dot'), null, 'a pending snapshot alone is not shown as running');

  const running: ThreadDetail = {
    ...submitted, activeTurnId: 'turn-live', updatedAt: 9_000, preview: '正在流式输出',
    messages: [...submitted.messages, { id: 'assistant-live', role: 'assistant', text: 'partial payload', status: 'running' }],
  };
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', threadId: 'old-thread', thread: running }); });
  assert.deepEqual(rowIds(), ['newer-thread', 'tie-a', 'tie-b', 'old-thread'], 'start and streaming updates retain the old anchor');
  assert.ok(oldRow().querySelector('.thread-running-dot'), 'the running marker remains visible');
  assert.ok(screen.getByText('partial payload'), 'streamed message payload remains in the selected conversation');

  const completed: ThreadDetail = {
    ...running, activeTurnId: null, updatedAt: 10_000, sortAt: 4_000,
    preview: '已完成预览', lastTurnStatus: 'completed',
    messages: [...submitted.messages, { id: 'assistant-live', role: 'assistant', text: 'final payload', status: 'completed' }],
  };
  oldThreadSnapshot = completed;
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', threadId: 'old-thread', thread: completed }); });
  assert.deepEqual(rowIds(), ['old-thread', 'newer-thread', 'tie-a', 'tie-b'], 'the terminal turn moves the old row to the top');
  assert.equal(oldRow().querySelector('.thread-running-dot'), null);
  assert.ok(oldRow().querySelector('.thread-completion-dot'), 'the successful completion marker remains visible');
  assert.ok(screen.getByText('final payload'), 'completion retains the final assistant payload');

  threadList = [tieB, tieA, { ...newer, sortAt: undefined }, { ...oldThread, updatedAt: 9_000, sortAt: undefined }];
  const priorListReads = requests.filter((request) => request.url === '/api/threads' && request.method === 'GET').length;
  await act(async () => { FakeEventSource.latest!.emit({ type: 'resync', droppedEvents: 1, droppedErrors: 0, recentErrors: [] }); });
  await waitFor(() => assert.equal(requests.filter((request) => request.url === '/api/threads' && request.method === 'GET').length, priorListReads + 1));
  assert.deepEqual(rowIds(), ['old-thread', 'newer-thread', 'tie-a', 'tie-b'], 'an uncached list refresh cannot replace known anchors or reorder equal anchors');
  assert.ok(oldRow().querySelector('.thread-completion-dot'), 'refresh preserves the completion marker');
  assert.ok(screen.getByText('final payload'), 'refresh keeps the selected conversation payload');

  fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
  await waitFor(() => assert.ok(requests.some((request) => request.url === '/api/threads?cursor=older-page')));
  assert.deepEqual(rowIds(), ['old-thread', 'newer-thread', 'tie-a', 'tie-b', 'history-old'], 'history paging adds old rows without disturbing existing ties');
});

test('thread status markers follow the latest SSE state, survive selection, and ignore stale history responses', async () => {
  const backgroundId = 'background-completion';
  const title = `${'Long mixed 中文 title '.repeat(8)}`;
  threadList = [summary(backgroundId, title), summary('unknown-history', '尚未确认的历史')];
  const staleRead = deferredResponse();
  const completed = { ...detail(backgroundId, [{ id: 'assistant-done', role: 'assistant' as const, text: 'done', status: 'completed' as const }]), title, lastTurnStatus: 'completed' as const };
  let backgroundReads = 0;
  threadDetailHandler = (url) => url.split('?')[0]?.endsWith(`/${backgroundId}`)
    ? ++backgroundReads === 1 ? staleRead.promise : Promise.resolve(response(completed))
    : Promise.resolve(response(detail('unknown-history')));
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });

  const row = () => dom.window.document.querySelector<HTMLButtonElement>(`[data-thread-id="${backgroundId}"] .thread-item`)!;
  const unknownRow = () => dom.window.document.querySelector<HTMLButtonElement>('[data-thread-id="unknown-history"] .thread-item')!;
  assert.equal(row().querySelector('.thread-completion-dot'), null, 'unloaded history is not inferred as completed');

  fireEvent.click(row());
  await waitFor(() => assert.ok(requests.some((request) => request.url.startsWith(`/api/threads/${backgroundId}?`))));
  fireEvent.click(unknownRow());
  await waitFor(() => assert.equal(unknownRow().getAttribute('aria-current'), 'page'));
  const active = { ...detail(backgroundId), title, activeTurnId: 'turn-running' };
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', threadId: backgroundId, thread: active }); });
  assert.ok(row().querySelector('.thread-running-dot'), 'a background active-turn snapshot shows the running marker');
  assert.equal(row().querySelector('.thread-completion-dot'), null, 'running and completed markers are mutually exclusive');
  assert.match(row().getAttribute('aria-label') || '', /本轮进行中/);
  assert.match(row().title, /本轮进行中/);
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', threadId: backgroundId, thread: completed }); });
  assert.equal(row().getAttribute('aria-current'), null, 'the completed session is not selected when its SSE arrives');
  assert.equal(row().querySelector('.thread-running-dot'), null, 'completion removes the running marker');
  assert.ok(row().querySelector('.thread-completion-dot'), 'the background session shows a dot as soon as its completed SSE snapshot arrives');
  assert.match(row().getAttribute('aria-label') || '', /本轮已完成/);
  assert.match(row().title, /本轮已完成/);

  staleRead.resolve(response({ ...detail(backgroundId), activeTurnId: null }));
  assert.ok(row().querySelector('.thread-completion-dot'), 'an expired pre-completion detail response cannot roll the marker back');

  fireEvent.click(row());
  await waitFor(() => assert.equal(row().getAttribute('aria-current'), 'page'));
  fireEvent.click(unknownRow());
  await waitFor(() => assert.equal(unknownRow().getAttribute('aria-current'), 'page'));
  assert.ok(row().querySelector('.thread-completion-dot'), 'viewing another session does not clear completion');

  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', threadId: backgroundId, thread: { ...completed, activeTurnId: 'next-turn', lastTurnStatus: undefined } }); });
  assert.equal(row().querySelector('.thread-completion-dot'), null, 'starting the next turn clears the prior completion');
  assert.ok(row().querySelector('.thread-running-dot'), 'a later active turn restores only the running marker');
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', threadId: backgroundId, thread: { ...completed, messages: [{ id: 'assistant-only', role: 'assistant', text: 'message content alone is not turn status', status: 'completed' }], lastTurnStatus: undefined } }); });
  assert.equal(row().querySelector('.thread-running-dot'), null, 'a non-active snapshot removes the running marker');
  assert.equal(row().querySelector('.thread-completion-dot'), null, 'completed message content alone is not success evidence');
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', threadId: backgroundId, thread: active }); });
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', threadId: backgroundId, thread: { ...completed, error: '任务已中断', lastTurnStatus: undefined } }); });
  assert.equal(row().querySelector('.thread-running-dot'), null, 'a failed or interrupted snapshot removes the running marker');
  assert.equal(row().querySelector('.thread-completion-dot'), null, 'a failed or interrupted snapshot is not marked completed');
  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', threadId: backgroundId, thread: active });
    FakeEventSource.latest!.emit({ type: 'status', status: { ...status, state: 'disconnected', connected: false } });
  });
  assert.equal(row().querySelector('.thread-running-dot'), null, 'a disconnected detail is not presented as actively running');
  assert.equal(row().querySelector('.thread-completion-dot'), null, 'disconnect does not infer completion');
  assert.equal(unknownRow().querySelector('.thread-completion-dot'), null, 'unknown history stays unmarked');
  assert.equal(unknownRow().querySelector('.thread-running-dot'), null, 'unknown history stays unmarked as running');
  assert.match(row().querySelector('.thread-title-main')?.textContent || '', /Long mixed 中文 title/);
  assert.match(responsiveStyles, /\.thread-completion-dot\s*\{[^}]*width: 6px; height: 6px;[^}]*background: var\(--green\)/s);
  assert.match(responsiveStyles, /:root\[data-theme="dark"\][^\{]*\{[^}]*--green: #70c596/s);
  assert.match(responsiveStyles, /\.thread-running-dot\s*\{[^}]*background: var\(--yellow\); animation: thread-running-pulse 2\.4s ease-in-out infinite/s);
  assert.match(responsiveStyles, /@keyframes thread-running-pulse\s*\{\s*50%\s*\{\s*opacity: \.45;\s*\}\s*\}/);
  assert.match(responsiveStyles, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.thread-running-dot\s*\{ animation: none; \}/);
  assert.match(responsiveStyles, /:root\s*\{[^}]*--yellow: #c18a16/s);
  assert.match(responsiveStyles, /:root\[data-theme="dark"\]\s*\{[^}]*--yellow: #e5b94e/s);
});

test('sidebar drops null history rows and accepts valid status beside malformed rows', async () => {
  installFakeSidebarPollClock();
  const id = 'valid-after-null';
  threadList = [null as unknown as ThreadSummary, summary(id, '有效会话')];
  threadStatusHandler = async () => response({ statuses: [null, { id, activity: 'running' }, {}] });

  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  await waitFor(() => assert.ok(dom.window.document.querySelector(`[data-thread-id="${id}"] .thread-running-dot`)));
  assert.equal(dom.window.document.querySelectorAll('.thread-row').length, 1, 'a null history row is ignored rather than rendered');
});

test('an empty successful thread detail reports an API error instead of dereferencing its missing id', async () => {
  const id = 'empty-detail';
  threadList = [summary(id, '空详情会话')];
  threadDetailHandler = async () => response(undefined);

  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>(`[data-thread-id="${id}"] .thread-item`)!);
  await waitFor(() => assert.match(screen.getByRole('alert').textContent || '', /服务端返回了空响应/));
  assert.ok(dom.window.document.querySelector(`[data-thread-id="${id}"]`), 'the history row remains usable after the malformed response');
});

test('an incomplete successful thread detail is rejected before it reaches application state', async () => {
  const id = 'incomplete-detail';
  threadList = [summary(id, '不完整详情会话')];
  threadDetailHandler = async () => response({ id });

  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>(`[data-thread-id="${id}"] .thread-item`)!);
  await waitFor(() => assert.match(screen.getByRole('alert').textContent || '', /对话详情格式无效/));
  assert.ok(screen.getByText('暂时无法载入这条对话。'));
  assert.equal(screen.queryByText('此对话暂为只读'), null);
  assert.ok(dom.window.document.querySelector(`[data-thread-id="${id}"]`), 'the existing history summary is retained');
});

test('sidebar status polling updates background dots without detail reads and only reorders on a fresh finish anchor', async () => {
  installFakeSidebarPollClock();
  const older = { ...summary('poll-older', '较早会话'), updatedAt: 1_000, sortAt: 1_000, lastTurnStatus: 'completed' as const };
  const newer = { ...summary('poll-newer', '较新会话'), updatedAt: 2_000, sortAt: 2_000 };
  threadList = [newer, older];
  const initialStatus = deferredResponse();
  let statusPhase: 'running' | 'finished' = 'running';
  let calls = 0;
  let activeRequests = 0;
  let maximumActiveRequests = 0;
  threadStatusHandler = async (url) => {
    calls += 1;
    activeRequests += 1;
    maximumActiveRequests = Math.max(maximumActiveRequests, activeRequests);
    try {
      if (calls === 1) return await initialStatus.promise;
      const ids = new URL(url, 'http://localhost').searchParams.getAll('id');
      return response({ statuses: ids.map((id) => id === 'poll-older'
        ? statusPhase === 'running'
          ? { id, activity: 'running' as const, sortAt: 9_000 }
          : { id, activity: 'idle' as const, lastTurnStatus: 'completed' as const, sortAt: 3_000 }
        : { id, activity: 'unknown' as const }) });
    } finally { activeRequests -= 1; }
  };

  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  await waitFor(() => assert.equal(calls, 1));
  assert.equal(fakeSidebarPollTimers.size, 0, 'the next poll is not scheduled until the current response completes');
  assert.equal(maximumActiveRequests, 1, 'only one status request can be in flight');
  assert.equal(requests.some((request) => request.method === 'GET' && /\/api\/threads\/poll-(?:older|newer)\?/.test(request.url)), false, 'status refresh never fetches fake/empty thread detail');

  initialStatus.resolve(response({ statuses: [
    { id: 'poll-older', activity: 'unknown', lastTurnStatus: 'completed', sortAt: 8_000 },
    { id: 'poll-newer', activity: 'unknown', sortAt: 2_000 },
  ] }));
  await waitFor(() => assert.equal(fakeSidebarPollTimers.size, 1));
  assert.equal(dom.window.document.querySelector('[data-thread-id="poll-older"] .thread-completion-dot'), null, 'unknown is not treated as green even if a stale summary says completed');

  const rowIds = () => [...dom.window.document.querySelectorAll<HTMLElement>('.thread-row')].map((row) => row.dataset.threadId);
  assert.deepEqual(rowIds(), ['poll-newer', 'poll-older']);
  await fireSidebarPollTimer();
  await waitFor(() => assert.ok(dom.window.document.querySelector('[data-thread-id="poll-older"] .thread-running-dot')));
  assert.deepEqual(rowIds(), ['poll-newer', 'poll-older'], 'a running response cannot advance sortAt even if it carries a newer value');

  statusPhase = 'finished';
  await fireSidebarPollTimer();
  await waitFor(() => assert.ok(dom.window.document.querySelector('[data-thread-id="poll-older"] .thread-completion-dot')));
  assert.deepEqual(rowIds(), ['poll-older', 'poll-newer'], 'an explicit completed status finish anchor reorders the row');
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', threadId: 'poll-older', thread: { ...detail('poll-older'), updatedAt: 4_000, sortAt: 1_000, lastTurnStatus: 'completed' } }); });
  assert.deepEqual(rowIds(), ['poll-older', 'poll-newer'], 'a later older detail anchor cannot undo the status finish ordering');
  assert.equal(maximumActiveRequests, 1, 'self-scheduling never overlaps status requests');
});

test('sidebar polling aborts while hidden, ignores late data, and read-only selected status never unlocks actions', async () => {
  installFakeSidebarPollClock();
  dom.reconfigure({ url: 'http://localhost/codex/' });
  const id = 'readonly-background';
  threadList = [summary(id, '只读后台会话')];
  const hiddenResponse = deferredResponse();
  const lateStatusResponse = deferredResponse();
  let calls = 0;
  const statusSignals: AbortSignal[] = [];
  threadStatusHandler = async (url, signal) => {
    calls += 1;
    if (calls === 1) { if (signal) statusSignals.push(signal); return hiddenResponse.promise; }
    if (calls === 4) return lateStatusResponse.promise;
    const ids = new URL(url, 'http://localhost').searchParams.getAll('id');
    return response({ statuses: ids.map((threadId) => ({ id: threadId, activity: 'running' as const })) });
  };
  threadDetailHandler = async (url) => {
    const threadId = url.split('?')[0]?.split('/').at(-1) || id;
    return response({ ...detail(threadId), activeTurnId: null, error: '旧快照错误', readOnly: true });
  };

  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  await waitFor(() => assert.equal(calls, 1));
  documentHidden = true;
  await act(async () => { dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange')); });
  assert.equal(statusSignals[0]?.aborted, true, 'hiding the document aborts its in-flight poll');
  hiddenResponse.resolve(response({ statuses: [{ id, activity: 'running' }] }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(dom.window.document.querySelector(`[data-thread-id="${id}"] .thread-running-dot`), null, 'late hidden response cannot update a row');

  documentHidden = false;
  await act(async () => { dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange')); });
  await waitFor(() => assert.ok(dom.window.document.querySelector(`[data-thread-id="${id}"] .thread-running-dot`)));
  const row = dom.window.document.querySelector<HTMLButtonElement>(`[data-thread-id="${id}"] .thread-item`)!;
  assert.equal(requests.some((request) => request.method === 'GET' && request.url.startsWith(`/codex/api/threads/${id}?`)), false, 'unselected refresh uses only the status endpoint');

  fireEvent.click(row);
  await screen.findByRole('log', { name: '对话消息' });
  await waitFor(() => assert.ok(requests.some((request) => request.method === 'GET' && request.url.startsWith(`/codex/api/threads/${id}?`))));
  assert.equal(dom.window.document.querySelector(`[data-thread-id="${id}"] .thread-running-dot`), null, 'accepted detail supersedes the older status record until refreshed');
  await fireSidebarPollTimer();
  await waitFor(() => assert.ok(dom.window.document.querySelector(`[data-thread-id="${id}"] .thread-running-dot`)));
  await fireSidebarPollTimer();
  await waitFor(() => assert.equal(calls, 4));
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', threadId: id, thread: { ...detail(id), readOnly: true, lastTurnStatus: 'completed' } }); });
  assert.ok(dom.window.document.querySelector(`[data-thread-id="${id}"] .thread-completion-dot`), 'a fresh thread update supersedes the previous activity summary');
  lateStatusResponse.resolve(response({ statuses: [{ id, activity: 'running' }] }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(dom.window.document.querySelector(`[data-thread-id="${id}"] .thread-running-dot`), null, 'a pre-update poll cannot overwrite accepted detail or SSE status');
  assert.ok(dom.window.document.querySelector(`[data-thread-id="${id}"] .thread-completion-dot`));
  const composer = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  assert.equal(composer.disabled, false, 'read-only conversations still allow editing a local draft');
  fireEvent.change(composer, { target: { value: 'local draft only' } });
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, true, 'a sidebar status never authorizes sending');
  assert.equal(requests.some((request) => request.method === 'POST' && request.url.endsWith(`/api/threads/${id}/messages`)), false);
});

test('sidebar status polling rotates bounded batches and stops on disconnect and logout', async () => {
  installFakeSidebarPollClock();
  threadList = Array.from({ length: 10 }, (_, index) => ({ ...summary(`rotate-${index}`), updatedAt: 10_000 - index }));
  const queriedBatches: string[][] = [];
  threadStatusHandler = async (url) => {
    const ids = new URL(url, 'http://localhost').searchParams.getAll('id');
    queriedBatches.push(ids);
    return response({ statuses: ids.map((id) => ({ id, activity: 'unknown' as const })) });
  };
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  await waitFor(() => assert.equal(queriedBatches.length, 1));
  assert.equal(queriedBatches[0]?.length, 8, 'each read-only request is capped at eight IDs');
  await fireSidebarPollTimer();
  await waitFor(() => assert.equal(queriedBatches.length, 2));
  assert.equal(queriedBatches[1]?.length, 8);
  assert.equal(new Set(queriedBatches.flat()).size, 10, 'rotating batches cover all loaded rows');
  assert.equal(requests.some((request) => request.method === 'GET' && /\/api\/threads\/rotate-\d+\?/.test(request.url)), false);

  await act(async () => { FakeEventSource.latest!.emit({ type: 'status', status: { ...status, state: 'disconnected', connected: false } }); });
  assert.equal(fakeSidebarPollTimers.size, 0, 'disconnect cleanup cancels the scheduled poll');
  assert.equal(dom.window.document.querySelector('.thread-running-dot'), null);
  const pollsAtDisconnect = queriedBatches.length;
  await act(async () => { FakeEventSource.latest!.emit({ type: 'status', status }); });
  await waitFor(() => assert.ok(queriedBatches.length > pollsAtDisconnect));

  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  fireEvent.click(await screen.findByRole('button', { name: '退出此浏览器' }));
  await waitFor(() => assert.equal(screen.queryByRole('button', { name: /连接与设置/ }), null));
  await waitFor(() => assert.equal(fakeSidebarPollTimers.size, 0), { timeout: 1_000 });
  const pollsAtLogout = queriedBatches.length;
  await act(async () => { await new Promise((resolve) => nativeWindowSetTimeout(resolve, 10)); });
  assert.equal(queriedBatches.length, pollsAtLogout, 'signed-out state stops polling');
});

test('mobile history opens delete only for an intentional touch right swipe and keeps scrolling, cancel, and mouse input safe', async () => {
  narrow = true;
  threadList = [summary('swipe-a', '会话 A'), summary('swipe-b', '会话 B')];
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(screen.getByRole('button', { name: '打开对话历史' }));
  await screen.findByRole('dialog', { name: '对话历史' });
  const rowA = dom.window.document.querySelector<HTMLButtonElement>('[data-thread-id="swipe-a"] .thread-item')!;
  const rowB = dom.window.document.querySelector<HTMLButtonElement>('[data-thread-id="swipe-b"] .thread-item')!;

  await act(async () => {
    rowA.dispatchEvent(historyPointer('pointerdown', 30, 20));
    rowA.dispatchEvent(historyPointer('pointermove', 90, 22));
    rowA.dispatchEvent(historyPointer('pointerup', 90, 22));
  });
  await waitFor(() => assert.ok(dom.window.document.querySelector('[data-thread-id="swipe-a"].is-open')));
  assert.equal(dom.window.document.querySelectorAll('.thread-row.is-open').length, 1);
  fireEvent.click(rowA);
  await act(async () => { await Promise.resolve(); });
  assert.equal(requests.filter((request) => request.url.includes('/api/threads/swipe-a?')).length, 0, 'the synthesized release click does not select the row');

  await act(async () => {
    rowB.dispatchEvent(historyPointer('pointerdown', 100, 20, 'touch', 2));
    rowB.dispatchEvent(historyPointer('pointermove', 40, 21, 'touch', 2));
    rowB.dispatchEvent(historyPointer('pointerup', 40, 21, 'touch', 2));
  });
  await waitFor(() => assert.equal(dom.window.document.querySelectorAll('.thread-row.is-open').length, 0, 'leftward motion must not expose delete'));

  await act(async () => {
    rowB.dispatchEvent(historyPointer('pointerdown', 30, 20, 'touch', 3));
    rowB.dispatchEvent(historyPointer('pointermove', 31, 70, 'touch', 3));
    rowB.dispatchEvent(historyPointer('pointerup', 31, 70, 'touch', 3));
  });
  fireEvent.click(rowB);
  assert.equal(requests.filter((request) => request.url.includes('/api/threads/swipe-b?')).length, 0, 'vertical movement is left for scrolling and cannot select on release');

  await act(async () => {
    rowA.dispatchEvent(historyPointer('pointerdown', 20, 20, 'touch', 4));
    rowA.dispatchEvent(historyPointer('pointermove', 40, 20, 'touch', 4));
    rowA.dispatchEvent(historyPointer('pointercancel', 40, 20, 'touch', 4));
  });
  assert.equal(dom.window.document.querySelectorAll('.thread-row.is-open').length, 0, 'pointer cancellation resets the partial drag');

  await act(async () => {
    rowB.dispatchEvent(historyPointer('pointerdown', 30, 20, 'mouse', 5));
    rowB.dispatchEvent(historyPointer('pointermove', 100, 20, 'mouse', 5));
    rowB.dispatchEvent(historyPointer('pointerup', 100, 20, 'mouse', 5));
  });
  assert.equal(dom.window.document.querySelectorAll('.thread-row.is-open').length, 0, 'mouse drags never reveal the mobile action');

  await setNarrowLayout(false);
  await act(async () => {
    rowA.dispatchEvent(historyPointer('pointerdown', 20, 20, 'touch', 6));
    rowA.dispatchEvent(historyPointer('pointermove', 100, 20, 'touch', 6));
    rowA.dispatchEvent(historyPointer('pointerup', 100, 20, 'touch', 6));
  });
  assert.equal(dom.window.document.querySelectorAll('.thread-row.is-open').length, 0, 'wide desktop layout is unchanged');
});

test('mobile history allows only one open row and closes it with outside tap, Escape, or keyboard action', async () => {
  narrow = true;
  threadList = [summary('open-a', '打开 A'), summary('open-b', '打开 B')];
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(screen.getByRole('button', { name: '打开对话历史' }));
  await screen.findByRole('dialog', { name: '对话历史' });
  const rows = [...dom.window.document.querySelectorAll<HTMLButtonElement>('.thread-item')];
  await act(async () => {
    rows[0]!.dispatchEvent(historyPointer('pointerdown', 10, 10));
    rows[0]!.dispatchEvent(historyPointer('pointermove', 70, 10));
    rows[0]!.dispatchEvent(historyPointer('pointerup', 70, 10));
  });
  await waitFor(() => assert.ok(dom.window.document.querySelector('[data-thread-id="open-a"].is-open')));
  await act(async () => {
    rows[1]!.dispatchEvent(historyPointer('pointerdown', 10, 10, 'touch', 2));
    rows[1]!.dispatchEvent(historyPointer('pointermove', 70, 10, 'touch', 2));
    rows[1]!.dispatchEvent(historyPointer('pointerup', 70, 10, 'touch', 2));
  });
  await waitFor(() => assert.equal(dom.window.document.querySelectorAll('.thread-row.is-open').length, 1));
  assert.ok(dom.window.document.querySelector('[data-thread-id="open-b"].is-open'));
  fireEvent.pointerDown(dom.window.document.body);
  await waitFor(() => assert.equal(dom.window.document.querySelectorAll('.thread-row.is-open').length, 0));

  fireEvent.keyDown(rows[0]!, { key: 'Delete' });
  const deleteA = await screen.findByRole('button', { name: '删除会话 打开 A' });
  assert.equal(deleteA.tabIndex, 0);
  assert.equal(dom.window.document.activeElement, deleteA, 'keyboard reveal moves focus to the named action');
  fireEvent.keyDown(deleteA, { key: 'Escape' });
  await waitFor(() => assert.equal(dom.window.document.querySelectorAll('.thread-row.is-open').length, 0));
  assert.equal(deleteA.tabIndex, -1, 'closed action is removed from keyboard navigation');
  fireEvent.keyDown(rows[0]!, { key: 'ArrowRight' });
  fireEvent.click(screen.getByRole('button', { name: '重命名会话 打开 A' }));
  const name = screen.getByRole('textbox', { name: '会话名称' });
  assert.equal(document.activeElement, name);
  fireEvent.keyDown(name, { key: 'Escape' });
  assert.ok(screen.getByRole('dialog', { name: '对话历史' }));
  assert.equal(requests.filter((request) => request.method === 'PATCH').length, 0);
});

test('desktop history delete is a separate accessible button and cancel neither deletes nor selects', async () => {
  const id = 'desktop-cancel';
  threadList = [summary(id, '桌面会话')];
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });

  const row = dom.window.document.querySelector<HTMLElement>(`[data-thread-id="${id}"]`)!;
  const item = row.querySelector<HTMLButtonElement>('.thread-item')!;
  const deleteButton = row.querySelector<HTMLButtonElement>('.thread-desktop-delete')!;
  assert.ok(deleteButton.parentElement === row && item.parentElement === row, 'delete and select are sibling buttons, never nested');
  assert.equal(deleteButton.tabIndex, 0, 'the desktop delete button is keyboard reachable');
  assert.ok(deleteButton.getAttribute('aria-label')?.includes('桌面会话'));
  assert.ok(deleteButton.title.includes('桌面会话'));

  fireEvent.click(deleteButton);
  const dialog = await screen.findByRole('alertdialog', { name: '永久删除对话？' });
  assert.equal(confirmPrompts.length, 0);
  assert.match(dialog.textContent || '', /桌面会话/);
  assert.equal(dom.window.document.activeElement, within(dialog).getByRole('button', { name: '取消' }));
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  await waitFor(() => assert.ok(screen.queryByRole('alertdialog') === null));
  assert.equal(dom.window.document.activeElement, deleteButton);
  assert.equal(requests.filter((request) => request.method === 'DELETE').length, 0, 'cancel never reaches DELETE');
  assert.equal(requests.some((request) => request.url === `/api/threads/${id}` && request.method === 'GET'), false, 'clicking delete does not select or load the thread');
  assert.equal(dom.window.localStorage.getItem('mac-chat-selected-thread'), null, 'cancel does not change selection');
});

test('desktop delete confirms the exact id, disables while pending, and removes the row once', async () => {
  const id = 'desktop % & 中文';
  threadList = [summary(id, '桌面删除会话')];
  const pendingDelete = deferredResponse();
  threadDeleteHandler = () => pendingDelete.promise;
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });

  const findRow = () => [...dom.window.document.querySelectorAll<HTMLElement>('.thread-row')].find((element) => element.dataset.threadId === id) || null;
  const deleteButton = findRow()!.querySelector<HTMLButtonElement>('.thread-desktop-delete')!;
  fireEvent.click(deleteButton);
  const dialog = await screen.findByRole('alertdialog');
  assert.equal(requests.filter((request) => request.method === 'DELETE').length, 0);
  const confirm = within(dialog).getByRole('button', { name: '删除对话' });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  const deleteUrl = `/api/threads/${encodeURIComponent(id)}`;
  await waitFor(() => assert.equal(requests.filter((request) => request.url === deleteUrl && request.method === 'DELETE').length, 1));
  assert.equal(deleteButton.disabled, true, 'the in-flight desktop action is disabled');
  assert.ok(deleteButton.querySelector('.spin'), 'pending deletion shows the spinner');
  fireEvent.click(deleteButton);
  assert.equal(requests.filter((request) => request.url === deleteUrl && request.method === 'DELETE').length, 1, 'a pending delete cannot be started twice');

  await act(async () => { pendingDelete.resolve(response({ ok: true })); await Promise.resolve(); });
  await waitFor(() => assert.ok(findRow() === null));
  assert.deepEqual(requests.filter((request) => request.method === 'DELETE').map((request) => request.url), [deleteUrl]);
});

test('a renamed conversation updates the sidebar and current header without reselecting it', async () => {
  await openDirectConversation();
  const row = document.querySelector<HTMLElement>('[data-thread-id="direct-thread"]')!;
  const title = '研发 · 回归检查';
  const previousTitle = row.querySelector('.thread-title-main')?.textContent;
  fireEvent.click(within(row).getByRole('button', { name: /重命名会话/ }));
  const field = within(row).getByRole<HTMLInputElement>('textbox', { name: '会话名称' });
  assert.equal(field.value, previousTitle);
  assert.equal(document.activeElement, field);
  fireEvent.change(field, { target: { value: '   ' } });
  assert.equal(within(row).getByRole<HTMLButtonElement>('button', { name: '保存会话名称' }).disabled, true);
  fireEvent.keyDown(field, { key: 'Escape' });
  assert.equal(requests.filter((request) => request.method === 'PATCH').length, 0);

  fireEvent.keyDown(row.querySelector('.thread-item')!, { key: 'F2' });
  fireEvent.change(within(row).getByRole('textbox', { name: '会话名称' }), { target: { value: ` ${title} ` } });
  fireEvent.click(within(row).getByRole('button', { name: '保存会话名称' }));
  await waitFor(() => assert.equal(row.querySelector('.thread-title-main')?.textContent, title));
  assert.equal(document.querySelector('.topbar-title-text')?.textContent, title);
  assert.equal(document.activeElement, row.querySelector('.thread-item'));
  assert.deepEqual(requests.filter((request) => request.method === 'PATCH').map(({ url, body }) => ({ url, body })), [
    { url: '/api/threads/direct-thread', body: { title } },
  ]);
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread-title', threadId: 'direct-thread', title: '来自另一窗口' }); });
  assert.equal(document.querySelector('.topbar-title-text')?.textContent, '来自另一窗口');
});

test('desktop hover and focus swap the time for controls without affecting mobile swipe layout', () => {
  const desktopStyles = extractCssBlock(responsiveStyles, '@media (min-width: 960px)');
  const hoverStyles = extractCssBlock(responsiveStyles, '@media (min-width: 960px) and (hover: hover)');
  const mobileStyles = responsiveStyles.slice(responsiveStyles.lastIndexOf('@media (max-width: 959px)'));
  assert.match(hoverStyles, /\.thread-row:hover \.thread-desktop-delete \{[^}]*opacity: 1; pointer-events: auto;/);
  assert.match(hoverStyles, /\.thread-row:hover \.thread-item time \{ opacity: 0; \}/);
  assert.match(desktopStyles, /\.thread-row:focus-within \.thread-desktop-delete \{[^}]*opacity: 1; pointer-events: auto;/);
  assert.match(desktopStyles, /\.thread-row:focus-within \.thread-item time \{ opacity: 0; \}/);
  assert.match(desktopStyles, /\.thread-row\.is-deleting \.thread-item time \{ opacity: 0; \}/, 'the pending spinner keeps the time hidden after hover ends');
  assert.match(responsiveStyles, /\.thread-desktop-delete \{[^}]*position: absolute;[^}]*width: 28px; height: 28px;[^}]*opacity: 0; pointer-events: none;/);
  assert.match(mobileStyles, /\.thread-desktop-rename, \.thread-desktop-delete \{ display: none; \}/, 'below 960px rename and delete use the mobile swipe action');
});

test('Web delete confirmation traps focus and every dismissal is non-destructive', async () => {
  threadList = [summary('web-confirm', '<script>not markup</script> 很长的会话标题')];
  render(<StrictMode><App /></StrictMode>);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const trigger = dom.window.document.querySelector<HTMLButtonElement>('.thread-desktop-delete')!;
  for (const dismiss of ['escape', 'backdrop', 'close'] as const) {
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('alertdialog', { name: '永久删除对话？' });
    assert.equal(dialog.getAttribute('aria-modal'), 'true');
    assert.ok(dialog.textContent?.includes('<script>not markup</script>'));
    assert.ok(dialog.querySelector('script') === null);
    assert.ok(dom.window.document.getElementById(dialog.getAttribute('aria-describedby')!)?.textContent?.includes('无法撤销'));
    assert.ok(dom.window.document.querySelector('.app-shell')?.hasAttribute('inert'));
    const buttons = within(dialog).getAllByRole('button');
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    assert.ok(dom.window.document.activeElement === cancel);
    buttons.at(-1)!.focus();
    fireEvent.keyDown(buttons.at(-1)!, { key: 'Tab' });
    assert.ok(dom.window.document.activeElement === buttons[0]);
    fireEvent.keyDown(buttons[0]!, { key: 'Tab', shiftKey: true });
    assert.ok(dom.window.document.activeElement === buttons.at(-1));
    if (dismiss === 'escape') fireEvent.keyDown(buttons.at(-1)!, { key: 'Escape' });
    else if (dismiss === 'backdrop') fireEvent.mouseDown(dialog.parentElement!);
    else fireEvent.click(within(dialog).getByRole('button', { name: '关闭删除确认' }));
    await waitFor(() => assert.ok(screen.queryByRole('alertdialog') === null));
    assert.ok(dom.window.document.activeElement === trigger);
    assert.ok(!dom.window.document.querySelector('.app-shell')?.hasAttribute('inert'));
  }
  assert.equal(confirmPrompts.length, 0);
  assert.equal(requests.filter(r => r.method === 'DELETE').length, 0);
});

test('mobile delete dialog owns Escape, preserves the drawer, and restores focus after layout changes', async () => {
  narrow = true;
  threadList = [summary('mobile-confirm', '手机确认')];
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(screen.getByRole('button', { name: '打开对话历史' }));
  const row = dom.window.document.querySelector<HTMLButtonElement>('.thread-item')!;
  fireEvent.keyDown(row, { key: 'Delete' });
  const trigger = await screen.findByRole('button', { name: '删除会话 手机确认' });
  fireEvent.click(trigger);
  const dialog = await screen.findByRole('alertdialog');
  assert.ok(screen.queryByRole('dialog', { name: '对话历史' }) === null, 'background drawer is not exposed as another modal');
  fireEvent.keyDown(within(dialog).getByRole('button', { name: '取消' }), { key: 'Escape' });
  await waitFor(() => assert.ok(screen.queryByRole('alertdialog') === null));
  assert.ok(screen.getByRole('dialog', { name: '对话历史' }));
  assert.ok(dom.window.document.querySelector('.thread-row.is-open'));
  assert.ok(dom.window.document.activeElement === trigger, 'resuming the drawer must not steal focus');

  fireEvent.click(trigger);
  await screen.findByRole('alertdialog');
  await setNarrowLayout(false);
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '取消' }));
  await waitFor(() => assert.ok(screen.queryByRole('alertdialog') === null));
  const focused = dom.window.document.activeElement;
  assert.ok(focused !== trigger && focused?.tagName === 'BUTTON');
  assert.ok(!focused?.closest('[inert], [aria-hidden="true"]'), 'layout fallback focuses an available control');
  assert.equal(requests.filter(r => r.method === 'DELETE').length, 0);
});

test('remote deletion and session expiration invalidate an open confirmation without submitting it', async () => {
  threadList = [summary('remote-confirm', '被其他客户端删除'), summary('auth-confirm', '会话过期')];
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('[data-thread-id="remote-confirm"] .thread-desktop-delete')!);
  const staleConfirm = within(await screen.findByRole('alertdialog')).getByRole('button', { name: '删除对话' });
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread-deleted', threadId: 'remote-confirm' }); });
  await waitFor(() => assert.ok(screen.queryByRole('alertdialog') === null));
  fireEvent.click(staleConfirm);
  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('[data-thread-id="auth-confirm"] .thread-desktop-delete')!);
  const expiredConfirm = within(await screen.findByRole('alertdialog')).getByRole('button', { name: '删除对话' });
  authenticated = false;
  await act(async () => { FakeEventSource.latest!.onerror?.(); await Promise.resolve(); });
  await screen.findByLabelText('访问令牌');
  assert.ok(screen.queryByRole('alertdialog') === null);
  fireEvent.click(expiredConfirm);
  fireEvent.change(screen.getByLabelText('访问令牌'), { target: { value: 'fixture-token' } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  assert.ok(screen.queryByRole('alertdialog') === null, 'a new login never revives the old destructive intent');
  assert.equal(requests.filter(r => r.method === 'DELETE').length, 0);
});

test('a confirmed delete 401 clears the Web dialog and pending row before login', async () => {
  threadList = [summary('delete-401', '授权过期')];
  threadDeleteHandler = async () => response({ error: 'unauthorized' }, 401);
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.thread-desktop-delete')!);
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '删除对话' }));
  await screen.findByLabelText('访问令牌');
  assert.ok(screen.queryByRole('alertdialog') === null);
  assert.equal(dom.window.document.querySelectorAll('.thread-row.is-deleting').length, 0);
  assert.equal(requests.filter(r => r.method === 'DELETE').length, 1);
});

test('delete confirmation names permanent child removal; cancel and failure preserve the row, while retry uses the encoded id', async () => {
  narrow = true;
  const id = 'thread % & 中文';
  threadList = [summary(id, '重要会话')];
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(screen.getByRole('button', { name: '打开对话历史' }));
  await screen.findByRole('dialog', { name: '对话历史' });
  const row = [...dom.window.document.querySelectorAll<HTMLElement>('.thread-row')].find((element) => element.dataset.threadId === id)?.querySelector<HTMLButtonElement>('.thread-item')!;
  await act(async () => {
    row.dispatchEvent(historyPointer('pointerdown', 10, 10));
    row.dispatchEvent(historyPointer('pointermove', 70, 10));
    row.dispatchEvent(historyPointer('pointerup', 70, 10));
  });
  const action = await screen.findByRole('button', { name: '删除会话 重要会话' });
  const findRow = () => [...dom.window.document.querySelectorAll<HTMLElement>('.thread-row')].find((element) => element.dataset.threadId === id) || null;
  fireEvent.click(action);
  const dialog = await screen.findByRole('alertdialog');
  assert.equal(confirmPrompts.length, 0);
  assert.match(dialog.textContent || '', /重要会话/);
  assert.match(dialog.textContent || '', /永久删除/);
  assert.match(dialog.textContent || '', /所有子对话/);
  assert.match(dialog.textContent || '', /无法撤销/);
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  assert.equal(requests.filter((request) => request.method === 'DELETE' && request.url.includes('/api/threads/')).length, 0, 'cancel never reaches the API');

  threadDeleteHandler = async () => response({ error: '会话仍在运行' }, 409);
  fireEvent.click(action);
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '删除对话' }));
  const failureAlert = await screen.findByRole('alert');
  assert.match(failureAlert.textContent || '', /会话仍在运行/);
  assert.ok(findRow(), 'failure leaves the row available for an explicit retry');

  threadDeleteHandler = async () => response(undefined, 204);
  fireEvent.click(action);
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '删除对话' }));
  // Do not pass a live React DOM node to strict assert's diff formatter while
  // awaiting removal: inspecting its attached Fiber graph can block the test.
  await waitFor(() => assert.ok(findRow() === null));
  assert.deepEqual(requests.filter((request) => request.method === 'DELETE' && request.url.includes('/api/threads/')).map((request) => request.url), [
    `/api/threads/${encodeURIComponent(id)}`, `/api/threads/${encodeURIComponent(id)}`,
  ]);
});

test('pending delete prevents duplicates and deleting A after switching to B preserves B draft', async () => {
  narrow = true;
  const idA = 'delete-a';
  threadList = [summary(idA, '会话 A'), summary('delete-b', '会话 B')];
  threadDetail = { ...detail(idA, []), title: '会话 A' };
  dom.window.localStorage.setItem('mac-chat-selected-thread', idA);
  const pendingDelete = deferredResponse();
  threadDeleteHandler = () => pendingDelete.promise;
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  fireEvent.click(screen.getByRole('button', { name: '打开对话历史' }));
  await screen.findByRole('dialog', { name: '对话历史' });
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: 'A 的草稿' } });
  const rowA = dom.window.document.querySelector<HTMLButtonElement>(`[data-thread-id="${idA}"] .thread-item`)!;
  await act(async () => {
    rowA.dispatchEvent(historyPointer('pointerdown', 10, 10));
    rowA.dispatchEvent(historyPointer('pointermove', 70, 10));
    rowA.dispatchEvent(historyPointer('pointerup', 70, 10));
  });
  const actionA = await screen.findByRole('button', { name: '删除会话 会话 A' });
  fireEvent.click(actionA);
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '删除对话' }));
  await waitFor(() => assert.equal(requests.filter((request) => request.method === 'DELETE' && request.url.includes('/api/threads/delete-a')).length, 1));
  assert.equal((actionA as HTMLButtonElement).disabled, true, 'the in-flight row cannot start another deletion');
  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('[data-thread-id="delete-b"] .thread-item')!);
  await waitFor(() => assert.equal((screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement).value, ''));
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: 'B 的草稿' } });
  await act(async () => { pendingDelete.resolve(response({ ok: true })); await Promise.resolve(); });
  await waitFor(() => assert.ok(dom.window.document.querySelector(`[data-thread-id="${idA}"]`) === null));
  assert.equal((screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement).value, 'B 的草稿');
  assert.equal(dom.window.localStorage.getItem('mac-chat-selected-thread'), 'delete-b');
  assert.equal(requests.filter((request) => request.method === 'DELETE' && request.url.includes('/api/threads/delete-a')).length, 1);
});

test('thread-deleted SSE removes a thread even when deletion came from another client', async () => {
  narrow = true;
  threadList = [summary('remote-delete', '其他客户端删除')];
  threadDetail = detail('remote-delete', []);
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'remote-delete');
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  await waitFor(() => assert.ok(FakeEventSource.latest));
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread-deleted', threadId: 'remote-delete' }); });
  await waitFor(() => assert.ok(dom.window.document.querySelector('[data-thread-id="remote-delete"]') === null));
  assert.equal(dom.window.localStorage.getItem('mac-chat-selected-thread'), null);
  assert.ok(dom.window.document.querySelector('.chat-panel .conversation'), 'the removed selection falls back to the new-chat surface');

  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', threadId: 'remote-delete', thread: detail('remote-delete', [{ id: 'stale-message', role: 'assistant', text: '晚到的旧事件', status: 'completed' }]) });
  });
  assert.ok(dom.window.document.querySelector('[data-thread-id="remote-delete"]') === null, 'a late thread update cannot resurrect a deleted row');
  assert.equal(dom.window.localStorage.getItem('mac-chat-selected-thread'), null, 'a late update cannot restore deleted selection');
});

test('a same-thread working-directory change immediately hides the previous file preview', async () => {
  configuredCwd = '/Users/test/Projects/old';
  status = { ...status, transport: 'local', cwd: configuredCwd };
  threadList = [summary('cwd-thread', '工作区会话')];
  threadDetail = { ...detail('cwd-thread'), cwd: configuredCwd };
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'cwd-thread');
  workspaceDirectoryHandler = async () => response({ path: '', truncated: false, entries: [
    { name: 'README.md', path: 'README.md', kind: 'file' },
  ] });
  workspaceFileHandler = async () => response({ path: 'README.md', content: '旧工作目录内容', size: 21 });

  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  fireEvent.click(await screen.findByRole('tab', { name: '文件' }));
  fireEvent.click(await screen.findByRole('button', { name: 'README.md' }));
  await screen.findByLabelText('文件预览 README.md');
  assert.ok(screen.getByText('旧工作目录内容'));

  await act(async () => {
    FakeEventSource.latest!.emit({ type: 'thread', threadId: 'cwd-thread', thread: { ...detail('cwd-thread'), cwd: '/Users/test/Projects/new' } });
  });

  assert.equal(screen.queryByLabelText('文件预览 README.md'), null, 'a file response from the previous cwd is never rendered in the new scope');
  assert.equal(screen.queryByText('旧工作目录内容'), null);
});

test('workspace files load lazily, render source as text, and cancel pending reads when closed', async () => {
  status = { ...status, transport: 'local' };
  threadList = [summary('files-thread', '文件会话')];
  threadDetail = detail('files-thread', []);
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'files-thread');
  workspaceDirectoryHandler = async (_signal, url) => {
    const path = new URL(url, 'http://localhost').searchParams.get('path') || '';
    return path === 'src'
      ? response({ path, truncated: false, entries: [
        { name: 'danger.html', path: 'src/danger.html', kind: 'file' },
        { name: 'pending.txt', path: 'src/pending.txt', kind: 'file' },
      ] })
      : response({ path: '', truncated: false, entries: [{ name: 'src', path: 'src', kind: 'directory' }] });
  };
  let pendingSignal: AbortSignal | null = null;
  const pendingFile = deferredResponse();
  workspaceFileHandler = async (signal, url) => {
    const path = new URL(url, 'http://localhost').searchParams.get('path');
    if (path === 'src/pending.txt') {
      pendingSignal = signal;
      return pendingFile.promise;
    }
    return response({ path: 'src/danger.html', content: '<script>window.compromised = true</script>', size: 43 });
  };

  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  assert.equal(requests.filter((request) => /\/files(?:\?|$)/.test(request.url)).length, 0, 'opening the chat panel alone does not enumerate files');
  fireEvent.click(await screen.findByRole('tab', { name: '文件' }));
  const rootDirectory = await screen.findByRole('button', { name: 'src' });
  const filesPanel = screen.getByRole('tabpanel', { name: '文件' });
  assert.ok(filesPanel.firstElementChild?.contains(rootDirectory));
  assert.equal(filesPanel.lastElementChild, within(filesPanel).getByRole('button', { name: '刷新文件树' }));
  assert.equal(requests.filter((request) => /\/files(?:\?|$)/.test(request.url)).length, 1, 'the root directory loads only after opening the Files tab');
  fireEvent.click(screen.getByRole('button', { name: 'src' }));
  await screen.findByRole('button', { name: 'danger.html' });
  assert.equal(requests.filter((request) => new URL(request.url, 'http://localhost').searchParams.get('path') === 'src' && /\/files/.test(request.url)).length, 1, 'a child directory loads only when expanded');

  fireEvent.click(screen.getByRole('button', { name: 'danger.html' }));
  const preview = await screen.findByLabelText('文件预览 src/danger.html') as HTMLPreElement;
  assert.equal(preview.textContent, '<script>window.compromised = true</script>');
  assert.equal(preview.querySelector('script'), null, 'source content is displayed as text, never interpreted as markup');
  fireEvent.click(screen.getByRole('button', { name: '文件树' }));
  const rootReadsBeforeRefresh = requests.filter((request) => new URL(request.url, 'http://localhost').searchParams.get('path') === null && /\/files/.test(request.url)).length;
  fireEvent.click(screen.getByRole('button', { name: '刷新文件树' }));
  await waitFor(() => assert.equal(requests.filter((request) => new URL(request.url, 'http://localhost').searchParams.get('path') === null && /\/files/.test(request.url)).length, rootReadsBeforeRefresh + 1, 'one manual refresh adds one root-directory request'));
  fireEvent.click(screen.getByRole('button', { name: 'src' }));
  await screen.findByRole('button', { name: 'pending.txt' });
  fireEvent.click(screen.getByRole('button', { name: 'pending.txt' }));
  await screen.findByText('正在读取文件…');
  assert.ok(pendingSignal, 'the pending file request receives an abort signal');

  const workspace = screen.getByRole('complementary', { name: '侧面板' });
  fireEvent.click(within(workspace).getByRole('button', { name: '关闭侧面板' }));
  assert.equal((pendingSignal as AbortSignal | null)?.aborted, true, 'closing the panel cancels its pending file request');
  await act(async () => { pendingFile.resolve(response({ path: 'src/pending.txt', content: 'late stale contents', size: 19 })); await Promise.resolve(); });
  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  fireEvent.click(await screen.findByRole('tab', { name: '文件' }));
  assert.equal(screen.queryByText('late stale contents'), null, 'a late response from a closed panel cannot reappear');
});

test('side chat sends and follows up independently while the main turn runs', async () => {
  modelsPayload = { models: [{ id: 'main-model', model: 'main-model', displayName: 'Main', description: '', isDefault: true,
    defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'fast' }, { reasoningEffort: 'high', description: 'deep' }] }] };
  await openDirectConversation();
  await waitFor(() => assert.ok(FakeEventSource.latest));
  const source = FakeEventSource.latest!;
  await act(async () => source.emit({ type: 'thread', thread: { ...detail('direct-thread'), cwd: '/project/main', activeTurnId: 'main-turn', model: 'main-model', effort: 'high' } }));
  const main = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  fireEvent.change(main, { target: { value: '主窗口草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  fireEvent.click(screen.getByRole('tab', { name: '侧边聊天' }));
  const input = () => screen.getByLabelText('侧边聊天消息输入') as HTMLTextAreaElement;
  const sidePanel = screen.getByRole('tabpanel', { name: '侧边聊天' });
  assert.equal(sidePanel.firstElementChild, within(sidePanel).getByRole('log', { name: '侧边聊天消息' }));
  const modelPicker = within(sidePanel).getByRole('button', { name: '侧边聊天模型：Main（跟随主聊天）' });
  assert.ok(modelPicker.classList.contains('model-trigger'));
  assert.equal(requests.filter((r) => r.method === 'POST').length, 0);
  fireEvent.change(input(), { target: { value: '侧边问题' } });
  fireEvent.click(screen.getByRole('button', { name: '发送侧边消息' }));
  const posts = () => requests.filter((r) => r.url === '/api/threads/new-thread/messages');
  await waitFor(() => assert.equal(posts().length, 1));
  assert.equal(posts()[0]?.body?.text, '侧边问题');
  assert.equal(posts()[0]?.body?.model, 'main-model');
  assert.equal(posts()[0]?.body?.effort, 'high');
  assert.equal(requests.find((r) => r.url === '/api/threads/direct-thread/fork')?.body?.mode, 'full-access');
  assert.equal(posts()[0]?.body?.mode, 'full-access');
  assert.ok(screen.getByText('继承的主对话'));
  assert.equal(screen.getByRole('button', { name: '新建侧边聊天' }).closest('form'), input().form);
  assert.equal(screen.getByRole('button', { name: '在主窗口继续' }).closest('form'), input().form);
  assert.equal(screen.queryByRole('tab', { name: '聊天' }), null);
  assert.equal(requests.filter((r) => r.url === '/api/threads' && r.method === 'POST').length, 0);
  const side = detail('new-thread', [{ id: 'user', role: 'user', text: '侧边问题' }, { id: 'answer', role: 'assistant', text: '侧边回答' }]);
  await act(async () => source.emit({ type: 'thread', thread: { ...side, activeTurnId: 'side-turn' } }));
  assert.ok(screen.getByRole('button', { name: '停止侧边任务' }));
  assert.ok(within(screen.getByRole('log', { name: '侧边聊天消息' })).getByText('侧边回答'));
  assert.equal(document.querySelector('[data-thread-id="new-thread"]'), null);
  assert.equal(document.querySelector('.history-heading')?.textContent, '最近1');
  await act(async () => source.emit({ type: 'thread', thread: { ...side, permissionMode: 'full-access', model: 'old-model', effort: 'high' } }));
  const modelTrigger = screen.getByRole('button', { name: /模型与推理强度：/ });
  fireEvent.click(modelTrigger);
  fireEvent.keyDown(screen.getByRole('slider', { name: '推理强度' }), { key: 'Home' });
  fireEvent.click(modelTrigger);
  assert.ok(within(screen.getByRole('tabpanel', { name: '侧边聊天' })).getByText(/Low/));
  fireEvent.click(screen.getByRole('button', { name: '选择授权模式' }));
  fireEvent.click(screen.getByRole('menuitemradio', { name: /按需授权/ }));
  assert.ok(within(screen.getByRole('tabpanel', { name: '侧边聊天' })).getByText('按需授权'));
  fireEvent.change(input(), { target: { value: '追问' } });
  fireEvent.click(within(screen.getByRole('complementary', { name: '侧面板' })).getByRole('button', { name: '关闭侧面板' }));
  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  assert.equal(input().value, '追问');
  fireEvent.click(screen.getByRole('button', { name: '发送侧边消息' }));
  await waitFor(() => assert.equal(posts().length, 2));
  assert.equal(posts()[1]?.body?.text, '追问');
  assert.equal(posts()[1]?.body?.model, 'main-model');
  assert.equal(posts()[1]?.body?.effort, 'low');
  assert.equal(posts()[1]?.body?.mode, 'on-request');
  assert.equal(main.value, '主窗口草稿');
  assert.equal(dom.window.localStorage.getItem('mac-chat-selected-thread'), 'direct-thread');
  assert.equal(requests.filter((r) => r.url === '/api/threads/direct-thread/fork' && r.method === 'POST').length, 1);
  cleanup();
  threadList = [summary('direct-thread'), summary('new-thread', '侧边问题'), { ...summary('another-side', '侧边历史'), sideChat: true }];
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  assert.equal(document.querySelector('.history-heading')?.textContent, '最近1');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '侧边' } });
  assert.ok(screen.getByText('没有找到匹配的对话。'));
});

test('side chat can pin a model independently and follow the latest main selection again', async () => {
  const option = (model: string, displayName: string, effort: string): ModelOption => ({
    id: model, model, displayName, description: '', isDefault: model === 'main-model',
    defaultReasoningEffort: effort, supportedReasoningEfforts: [{ reasoningEffort: effort, description: '' }],
  });
  modelsPayload = { models: [
    option('main-model', '主模型', 'high'),
    option('new-main-model', '新主模型', 'medium'),
    {
      ...option('side-model', '侧边模型', 'low'),
      serviceTiers: [{ id: 'priority', name: 'Fast', description: '' }],
      supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'high', description: '' }],
    },
  ] };
  await openDirectConversation();
  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  const picker = () => screen.getByRole('button', { name: /^侧边聊天模型：/ });
  const openPicker = () => {
    fireEvent.click(picker());
    return screen.getByRole('dialog', { name: '选择侧边聊天模型' });
  };
  const send = (text: string) => {
    fireEvent.change(screen.getByLabelText('侧边聊天消息输入'), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: '发送侧边消息' }));
  };
  const sent = () => requests.filter((request) => request.url === '/api/threads/new-thread/messages');
  await screen.findByRole('button', { name: '侧边聊天模型：主模型（跟随主聊天）' });
  let sideMenu = openPicker();
  assert.ok(sideMenu.classList.contains('model-menu'));
  assert.equal(within(sideMenu).getByRole('option', { name: '跟随主聊天' }).getAttribute('aria-selected'), 'true');
  const search = within(sideMenu).getByRole('textbox', { name: '搜索模型' });
  await waitFor(() => assert.ok(document.activeElement === search, 'the model search receives focus'));
  fireEvent.change(search, { target: { value: 'side-model' } });
  assert.equal(within(sideMenu).queryByRole('option', { name: '新主模型' }), null);
  fireEvent.keyDown(search, { key: 'Escape' });
  assert.equal(screen.queryByRole('dialog', { name: '选择侧边聊天模型' }), null);
  assert.ok(document.activeElement === picker(), 'Escape restores focus to the side picker');
  sideMenu = openPicker();
  fireEvent.click(within(sideMenu).getByRole('option', { name: '侧边模型' }));
  assert.equal(screen.queryByRole('dialog', { name: '选择侧边聊天模型' }), null);
  assert.equal(dom.window.localStorage.getItem('mac-chat-model-preference'), null);
  sideMenu = openPicker();
  fireEvent.keyDown(within(sideMenu).getByRole('slider', { name: '推理强度' }), { key: 'End' });
  fireEvent.click(within(sideMenu).getByRole('button', { name: 'Fast' }));
  fireEvent.pointerDown(screen.getByLabelText('侧边聊天消息输入'));
  assert.equal(screen.queryByRole('dialog', { name: '选择侧边聊天模型' }), null);
  assert.equal(dom.window.localStorage.getItem('mac-chat-model-preference'), null);
  send('用侧边模型回答');
  await waitFor(() => assert.equal(sent().length, 1));
  assert.equal(sent()[0]?.body?.model, 'side-model');
  assert.equal(sent()[0]?.body?.effort, 'high');
  assert.equal(sent()[0]?.body?.serviceTierForTurn, 'priority');
  const side = detail('new-thread', [{ id: 'side-prompt', role: 'user', text: '用侧边模型回答' }]);
  await act(async () => FakeEventSource.latest!.emit({ type: 'thread', thread: { ...side, activeTurnId: 'side-turn' } }));
  await act(async () => FakeEventSource.latest!.emit({ type: 'thread', thread: side }));

  const mainModel = screen.getByRole('button', { name: /模型与推理强度：/ });
  assert.match(mainModel.getAttribute('aria-label') || '', /主模型/);
  fireEvent.click(mainModel);
  const menu = screen.getByRole('dialog', { name: '选择模型与推理强度' });
  fireEvent.click(within(menu).getByRole('option', { name: '新主模型' }));
  fireEvent.click(within(screen.getByRole('complementary', { name: '侧面板' })).getByRole('button', { name: '关闭侧面板' }));
  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  assert.equal(picker().getAttribute('aria-label'), '侧边聊天模型：侧边模型');
  sideMenu = openPicker();
  assert.equal(within(sideMenu).getByRole('option', { name: '侧边模型' }).getAttribute('aria-selected'), 'true');
  fireEvent.click(within(sideMenu).getByRole('option', { name: '跟随主聊天' }));
  assert.equal(picker().getAttribute('aria-label'), '侧边聊天模型：新主模型（跟随主聊天）');
  send('跟随新的主模型');
  await waitFor(() => assert.equal(sent().length, 2));
  assert.equal(sent()[1]?.body?.model, 'new-main-model');
  assert.equal(sent()[1]?.body?.effort, 'medium');
  assert.equal(sent()[1]?.body?.serviceTierForTurn, undefined);
});

test('a standalone side chat carries its chosen model into thread creation and the first turn', async () => {
  modelsPayload = { models: [
    { id: 'main-id', model: 'main-model', displayName: '默认主模型', description: '', isDefault: true,
      defaultReasoningEffort: '', supportedReasoningEfforts: [] },
    { id: 'side-id', model: 'side-model', displayName: '侧边模型', description: '', isDefault: false,
      defaultReasoningEffort: '', supportedReasoningEfforts: [] },
  ] };
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  const picker = await screen.findByRole('button', { name: '侧边聊天模型：默认主模型（跟随主聊天）' });
  fireEvent.click(picker);
  const sideMenu = screen.getByRole('dialog', { name: '选择侧边聊天模型' });
  fireEvent.click(within(sideMenu).getByRole('option', { name: '侧边模型' }));
  fireEvent.change(screen.getByLabelText('侧边聊天消息输入'), { target: { value: '单独聊聊' } });
  fireEvent.click(screen.getByRole('button', { name: '发送侧边消息' }));
  const posts = () => requests.filter((request) => request.method === 'POST' && request.url.startsWith('/api/threads'));
  await waitFor(() => assert.equal(posts().length, 2));
  assert.deepEqual(posts().map(({ url, body }) => [url, body?.model, body?.sideChat]), [
    ['/api/threads', 'side-model', true], ['/api/threads/new-thread/messages', 'side-model', undefined],
  ]);
  assert.match(screen.getByRole('button', { name: /模型与推理强度：/ }).getAttribute('aria-label') || '', /默认主模型/);
});

test('side chat keeps the draft and never falls back to a blank thread on fork failure', async () => {
  await openDirectConversation();
  forkHandler = async () => response({ error: '分支创建失败' }, 409);
  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  const input = screen.getByLabelText('侧边聊天消息输入') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '依赖主对话上下文的问题' } });
  fireEvent.click(screen.getByRole('button', { name: '发送侧边消息' }));
  await screen.findByText('分支创建失败');
  assert.equal(input.value, '依赖主对话上下文的问题');
  assert.deepEqual(requests.filter((r) => r.method === 'POST').map((r) => r.url), ['/api/threads/direct-thread/fork']);
});

test('side chat authorization expiry closes private workspace', async () => {
  await openDirectConversation();
  forkHandler = async () => response({ error: 'unauthorized' }, 401);
  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  fireEvent.change(screen.getByLabelText('侧边聊天消息输入'), { target: { value: 'question' } });
  fireEvent.click(screen.getByRole('button', { name: '发送侧边消息' }));
  await screen.findByLabelText('访问令牌');
  assert.equal(dom.window.document.querySelector('#workspace-panel'), null);
});

test('workspace drag resizes the rail, persists across reopening and clamps on viewport changes', async (t) => {
  const original = window.innerWidth;
  t.after(() => { window.innerWidth = original; });
  window.innerWidth = 1500;
  await openDirectConversation();
  const open = () => fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  const panel = () => document.getElementById('workspace-panel')!;
  const grip = () => screen.getByRole('separator', { name: '调整侧面板宽度' });
  open();
  const handle = grip();
  await act(async () => {
    handle.dispatchEvent(historyPointer('pointerdown', 1140, 50, 'mouse'));
    handle.dispatchEvent(historyPointer('pointermove', 900, 50, 'mouse'));
  });
  assert.equal(panel().style.width, '600px');
  fireEvent(handle, historyPointer('pointerup', 900, 50, 'mouse'));
  fireEvent.click(within(panel()).getByRole('button', { name: '关闭侧面板' }));
  open();
  assert.equal(panel().style.width, '600px');
  fireEvent(grip(), historyPointer('pointerdown', 900, 50));
  fireEvent(grip(), historyPointer('pointerup', 10, 50));
  assert.equal(panel().style.width, '1000px');
  window.innerWidth = 390;
  fireEvent(window, new dom.window.Event('resize'));
  assert.equal(panel().style.width, '260px');
  fireEvent.keyDown(grip(), { key: 'ArrowRight' });
  assert.equal(panel().style.width, '244px');
});

test('workspace overlay traps focus, navigates tabs, excludes other surfaces, and closes on Escape or layout changes', async () => {
  workspaceOverlay = true;
  threadList = [summary('overlay-thread', '抽屉会话')];
  threadDetail = detail('overlay-thread', []);
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'overlay-thread');
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  const trigger = screen.getByRole('button', { name: '打开侧面板' });
  fireEvent.click(trigger);
  const panel = await screen.findByRole('dialog', { name: '侧面板' });
  assert.equal(dom.window.document.querySelector('.chat-panel')?.hasAttribute('inert'), true, 'the background chat is inert while the workspace drawer is modal');
  assert.equal(dom.window.document.querySelector('.sidebar')?.hasAttribute('inert'), true, 'the history surface is inert while the workspace drawer is modal');
  const visiblePanelFocusables = [...panel.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled), input:not(:disabled), textarea:not(:disabled), summary, a[href], [tabindex]:not([tabindex="-1"])')]
    .filter((element) => element.tabIndex >= 0 && !element.hidden && !element.closest('[hidden], [inert]') && element.getAttribute('aria-hidden') !== 'true');
  const closeButton = screen.getByRole('button', { name: '关闭侧面板' });
  assert.equal(dom.window.document.activeElement, closeButton, 'the overlay opens with focus on its close control');
  const chatTab = screen.getByRole('tab', { name: '侧边聊天' });
  const filesTab = screen.getByRole('tab', { name: '文件' });
  const header = panel.querySelector('header')!;
  assert.equal(within(header).queryByText('侧面板'), null);
  assert.equal(closeButton.parentElement, within(header).getByRole('tablist').parentElement);
  chatTab.focus();
  fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
  assert.equal(dom.window.document.activeElement === visiblePanelFocusables.at(-1), true, 'Shift+Tab wraps from the first panel item to the last');
  fireEvent.keyDown(window, { key: 'Tab' });
  assert.equal(dom.window.document.activeElement === chatTab, true, 'Tab wraps from the last panel item to the active tab');
  fireEvent.keyDown(chatTab, { key: 'ArrowRight' });
  assert.equal(dom.window.document.activeElement === filesTab, true, 'ArrowRight focuses the Files tab');
  assert.equal(filesTab.getAttribute('aria-selected'), 'true');
  fireEvent.keyDown(filesTab, { key: 'Home' });
  assert.equal(dom.window.document.activeElement === chatTab, true, 'Home focuses the Chat tab');
  assert.equal(chatTab.getAttribute('aria-selected'), 'true');

  fireEvent.keyDown(window, { key: 'Escape' });
  await waitFor(() => assert.equal(screen.queryByRole('dialog', { name: '侧面板' }), null));
  assert.equal(dom.window.document.activeElement === trigger, true, 'Escape restores focus to the workspace trigger');
  assert.equal(dom.window.document.querySelector('.chat-panel')?.hasAttribute('inert'), false);

  await setNarrowLayout(true);
  const historyTrigger = screen.getByRole('button', { name: '打开对话历史' });
  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  await screen.findByRole('dialog', { name: '侧面板' });
  // The open workspace makes the background inert; this direct event exercises
  // the state-level mutual-exclusion path without claiming the control is reachable.
  fireEvent.click(historyTrigger);
  await screen.findByRole('dialog', { name: '对话历史' });
  assert.equal(screen.queryByRole('dialog', { name: '侧面板' }), null, 'opening history closes the workspace drawer');
  fireEvent.click(screen.getByRole('button', { name: '关闭对话历史' }));

  const settingsTrigger = screen.getByRole('button', { name: '更多对话选项' });
  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  await screen.findByRole('dialog', { name: '侧面板' });
  // Likewise, invoke the saved settings trigger while the modal is active to
  // assert that only one dialog remains mounted.
  fireEvent.click(settingsTrigger);
  await screen.findByRole('dialog', { name: '连接与设置' });
  assert.equal(screen.queryByRole('dialog', { name: '侧面板' }), null, 'opening settings closes the workspace drawer');
  fireEvent.click(screen.getByRole('button', { name: '关闭设置' }));

  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  await screen.findByRole('dialog', { name: '侧面板' });
  await setNarrowLayout(false);
  await setWorkspaceOverlay(false);
  await waitFor(() => assert.equal(screen.queryByRole('dialog', { name: '侧面板' }) === null, true, 'leaving overlay layout closes the workspace drawer'));
});

test('actual assistant renderer scopes local thumbnails and unwraps linked images without changing code or ordinary links', async () => {
  const markdown = [
    '![屋外](file:///tmp/outside.png)',
    '[内侧](sandbox:/tmp/inside.webp)',
    '[![嵌套图片](/tmp/nested.png)](https://example.test/page)',
    '[普通链接](https://example.test/notes)',
    '```md\n![仅代码](/tmp/code.png)\n```',
  ].join('\n\n');
  await openDirectConversation([{ id: 'assistant-images', role: 'assistant', text: markdown, status: 'completed' }], true);
  const triggers = [...dom.window.document.querySelectorAll<HTMLButtonElement>('.output-image-trigger')];
  assert.equal(triggers.length, 3);
  for (const trigger of triggers) {
    const image = trigger.querySelector('img')!;
    const url = new URL(image.src);
    assert.equal(url.pathname, '/api/threads/direct-thread/image');
    assert.equal(url.searchParams.get('messageId'), 'assistant-images');
    assert.ok(trigger.closest('a') === null, 'images must not nest interactive buttons inside links');
    assert.equal(image.getAttribute('loading'), 'lazy');
  }
  assert.equal(dom.window.document.querySelectorAll('a[href="https://example.test/notes"]').length, 1);
  assert.equal(dom.window.document.querySelectorAll('pre .output-image-trigger').length, 0);
  fireEvent.click(triggers[0]!);
  await screen.findByRole('dialog', { name: '屋外' });
  fireEvent.keyDown(window, { key: 'Escape' });
  assert.ok(screen.queryByRole('dialog', { name: '屋外' }) === null);
});

test('side chat image previews use their own workspace and close only the lightbox on Escape', async () => {
  threadList = [summary('main-images', '主会话'), summary('other-images', '图片会话')];
  threadDetail = detail('main-images');
  forkHandler = async () => response({ ...detail('other-images', [
    { id: 'other-image-message', role: 'assistant', text: '![旁路图片](images/roof.png)', status: 'completed' },
  ]), cwd: '/different/preview-workspace' });
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'main-images');
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  fireEvent.click(screen.getByRole('button', { name: '打开侧面板' }));
  fireEvent.change(screen.getByLabelText('侧边聊天消息输入'), { target: { value: '查看图片' } });
  fireEvent.click(screen.getByRole('button', { name: '发送侧边消息' }));
  const trigger = await screen.findByRole('button', { name: '打开图片：旁路图片' });
  const image = trigger.querySelector('img')!;
  const url = new URL(image.src);
  assert.equal(url.pathname, '/api/threads/other-images/image');
  assert.equal(url.searchParams.get('messageId'), 'other-image-message');
  assert.equal(url.searchParams.get('src'), 'images/roof.png');
  trigger.focus();
  fireEvent.click(trigger);
  await screen.findByRole('dialog', { name: '旁路图片' });
  fireEvent.keyDown(window, { key: 'Escape' });
  assert.ok(screen.queryByRole('dialog', { name: '旁路图片' }) === null);
  assert.ok(dom.window.document.querySelector('#workspace-panel') !== null);
  assert.equal(document.activeElement, trigger);
  assert.equal(dom.window.localStorage.getItem('mac-chat-selected-thread'), 'main-images');
  assert.equal(requests.filter((request) => request.url.endsWith('/messages')).length, 1, 'opening an image never starts another task');
});

test('new chat project selection is lazy and preserves draft, attachment, model and permission until sending with its cwd', async () => {
  status = { ...status, transport: 'local' };
  const preference = { model: 'fixture-project-model', effort: 'high' };
  dom.window.localStorage.setItem('mac-chat-model-preference', JSON.stringify(preference));
  dom.window.localStorage.setItem('mac-chat-permission-mode', 'on-request');
  modelsPayload = { models: [{ id: preference.model, model: preference.model, displayName: 'Project Model', description: '', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '' }] }] };
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  assert.equal(requests.filter((request) => request.url === '/api/projects').length, 0);
  const input = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '保留这段项目草稿' } });
  chooseFiles([makeFile('项目参考.png', 4, 'image/png')]);
  await waitFor(() => assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, false));
  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.project-picker-trigger')!);
  fireEvent.click(await screen.findByRole('option', { name: /第二个项目/ }));
  assert.equal(input.value, '保留这段项目草稿');
  assert.ok(screen.getByRole('img', { name: '项目参考.png 预览' }));
  assert.equal(dom.window.localStorage.getItem('mac-chat-model-preference'), JSON.stringify(preference));
  assert.equal(dom.window.localStorage.getItem('mac-chat-permission-mode'), 'on-request');
  assert.equal(requests.some((request) => request.url === '/api/threads' && request.method === 'POST'), false);
  assert.ok(screen.queryByRole('dialog', { name: '选择项目' }) === null);
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/messages') && request.method === 'POST')));
  const created = requests.find((request) => request.url === '/api/threads' && request.method === 'POST');
  assert.equal(created?.body?.cwd, '/Users/test/Projects/第二个项目');
  assert.equal(created?.body?.model, preference.model);
  assert.equal(created?.body?.effort, 'high');
  assert.equal(created?.body?.mode, 'on-request');
  assert.deepEqual(requests.find((request) => request.url.endsWith('/messages'))?.body?.attachmentIds, ['attachment-1']);
  assert.ok(dom.window.document.querySelector('.project-picker-trigger') === null, 'existing conversations do not expose a cwd switch');
});

test('new project needs explicit submit, blocks duplicate creation and first-message send, then selects the created path', async () => {
  status = { ...status, transport: 'local' };
  const pending = deferredResponse();
  projectCreateHandler = () => pending.promise;
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const input = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '创建后才发送' } });
  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.project-picker-trigger')!);
  await screen.findByRole('listbox', { name: '项目' });
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  const name = screen.getByRole('textbox', { name: '项目名称' });
  fireEvent.change(name, { target: { value: '中文 项目' } });
  assert.equal(requests.filter((request) => request.url === '/api/projects' && request.method === 'POST').length, 0);
  const form = name.closest('form')!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  assert.equal(requests.filter((request) => request.url === '/api/projects' && request.method === 'POST').length, 1);
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, true);
  fireEvent.submit(dom.window.document.querySelector('.composer')!);
  assert.equal(requests.some((request) => request.url === '/api/threads' && request.method === 'POST'), false);
  await act(async () => pending.resolve(response({ project: { name: '中文 项目', path: '/Users/test/Projects/中文 项目' } }, 201)));
  await waitFor(() => assert.ok(screen.queryByRole('dialog', { name: '选择项目' }) === null));
  assert.equal(input.value, '创建后才发送');
  assert.match(dom.window.document.querySelector('.project-picker-trigger')?.textContent || '', /中文 项目/);
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, false);
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => assert.ok(requests.some((request) => request.url === '/api/threads' && request.method === 'POST')));
  assert.equal(requests.find((request) => request.url === '/api/threads' && request.method === 'POST')?.body?.cwd, '/Users/test/Projects/中文 项目');
});

test('project cancel and creation errors preserve the original cwd and draft while composer menus remain exclusive', async () => {
  status = { ...status, transport: 'local' };
  projectCreateHandler = async () => response({ error: '同名项目目录已存在。' }, 409);
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  const input = screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '不要丢失' } });
  fireEvent.click(screen.getByRole('button', { name: '选择授权模式' }));
  const trigger = dom.window.document.querySelector<HTMLButtonElement>('.project-picker-trigger')!;
  fireEvent.click(trigger);
  await screen.findByRole('listbox', { name: '项目' });
  assert.equal(screen.getByRole('button', { name: '选择授权模式' }).getAttribute('aria-expanded'), 'false');
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: '不创建' } });
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  assert.equal(requests.filter((request) => request.url === '/api/projects' && request.method === 'POST').length, 0);
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: '重复目录' } });
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await screen.findByText('同名项目目录已存在。');
  assert.equal(input.value, '不要丢失');
  assert.match(trigger.textContent || '', /demo/);
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, false);
  fireEvent.keyDown(screen.getByRole('textbox', { name: '项目名称' }), { key: 'Escape' });
  assert.ok(screen.queryByRole('dialog', { name: '选择项目' }) === null);
  assert.ok(dom.window.document.activeElement === trigger);
  fireEvent.click(trigger);
  await screen.findByRole('dialog', { name: '选择项目' });
  fireEvent.click(screen.getByRole('button', { name: /模型与推理强度：/ }));
  assert.ok(screen.queryByRole('dialog', { name: '选择项目' }) === null);
  assert.ok(screen.getByRole('dialog', { name: '选择模型与推理强度' }));
});

test('a late project creation cannot select its path after switching into an existing conversation', async () => {
  status = { ...status, transport: 'local' };
  threadList = [summary('existing-project-thread', '已有项目对话')];
  threadDetail = detail('existing-project-thread');
  const pending = deferredResponse();
  projectCreateHandler = () => pending.promise;
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '新对话的草稿' } });
  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.project-picker-trigger')!);
  await screen.findByRole('listbox', { name: '项目' });
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: '迟到项目' } });
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  fireEvent.click(screen.getByRole('button', { name: /^已有项目对话$/ }));
  await screen.findByRole('log', { name: '对话消息' });
  await act(async () => pending.resolve(response({ project: { name: '迟到项目', path: '/Users/test/Projects/迟到项目' } }, 201)));
  assert.equal(dom.window.localStorage.getItem('mac-chat-selected-thread'), 'existing-project-thread');
  fireEvent.click(screen.getAllByRole('button', { name: '新建对话' })[0]!);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  assert.match(dom.window.document.querySelector('.project-picker-trigger')?.textContent || '', /demo/);
  assert.equal((screen.getByRole('textbox', { name: '给 Codex 发消息' }) as HTMLTextAreaElement).value, '新对话的草稿');
  assert.equal((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled, false);
});

test('project list authorization failure returns to login and clears private draft UI', async () => {
  status = { ...status, transport: 'local' };
  projectListHandler = async () => response({ error: 'Session expired' }, 401);
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '私密草稿' } });
  fireEvent.click(dom.window.document.querySelector<HTMLButtonElement>('.project-picker-trigger')!);
  await screen.findByLabelText('访问令牌');
  assert.ok(screen.queryByRole('dialog', { name: '选择项目' }) === null);
  assert.ok(screen.queryByRole('textbox', { name: '给 Codex 发消息' }) === null);
});

test('Markdown tables are contained in a keyboard-scrollable region', async () => {
  const table = '| Name | Value |\n| --- | --- |\n| long | https://example.invalid/' + 'segment'.repeat(20) + ' |';
  threadDetail = detail('thread-1', [{ id: 'table-message', role: 'assistant', text: table, status: 'completed' }]);
  threadList = [summary('thread-1')];
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'thread-1');
  render(<App />);

  const region = await screen.findByRole('region', { name: '可横向滚动的表格' });
  assert.equal(region.getAttribute('tabindex'), '0');
  assert.equal(region.querySelector('table')?.textContent?.includes('Name'), true);
});

test('a turn groups commands and file changes in one disclosure across progress, steering, and live updates', async () => {
  const messages: ThreadDetail['messages'] = [
    { id: 'older-input', role: 'user', text: '旧一轮' },
    { id: 'older-command', role: 'tool', title: '命令', command: 'pwd', text: '/tmp' },
    { id: 'input', role: 'user', turnId: 'turn-current', text: '当前一轮' },
    { id: 'first-cmd', role: 'tool', turnId: 'turn-current', title: '命令', command: 'printf first', text: 'first output', exitCode: 0 },
    { id: 'progress', role: 'assistant', turnId: 'turn-current', text: '正在处理' },
    { id: 'steer', role: 'user', turnId: 'turn-current', text: '继续这一轮' },
    { id: 'edit', role: 'tool', turnId: 'turn-current', title: '文件更改', text: 'example.txt' },
    { id: 'second-cmd', role: 'tool', turnId: 'turn-current', title: '命令', command: 'printf second', text: 'second output', status: 'failed', exitCode: 2 },
  ];
  await openDirectConversation(messages);

  const summary = await screen.findByText('3 项 · 未完成');
  const group = summary.closest('details')!;
  assert.ok(group);
  assert.match(group.querySelector('summary')?.textContent ?? '', /思考过程/);
  assert.equal(group.open, false);
  fireEvent.click(summary);
  assert.equal(group.open, true);
  assert.deepEqual([...group.querySelectorAll('code')].map((node) => node.textContent), ['printf first', 'printf second']);
  assert.match(group.textContent ?? '', /first output.*second output/s);
  assert.match(group.textContent ?? '', /退出码：2/);
  assert.equal(screen.getByText('文件更改').closest('details'), group);
  assert.equal(screen.getByText('example.txt').closest('details'), group);
  assert.notEqual(screen.getByText('pwd').closest('details'), group);

  const live = [...messages, { id: 'second-edit', role: 'tool' as const, turnId: 'turn-current', title: '文件更改', text: 'second-file.txt', status: 'running' as const }];
  await act(async () => { FakeEventSource.latest!.emit({ type: 'thread', thread: { ...detail('direct-thread', live), activeTurnId: 'turn-current' } }); });
  assert.equal(screen.getByText('4 项 · 正在运行').closest('details'), group);
  assert.equal(group.open, true);
  assert.equal(screen.getByText('second-file.txt').closest('details'), group);
  const collapse = within(group).getByRole('button', { name: '收起思考过程' });
  assert.equal(collapse.parentElement?.lastElementChild, collapse);
  fireEvent.click(collapse);
  assert.equal(group.open, false);
  assert.equal(document.activeElement, group.querySelector('summary'));
  fireEvent.click(summary);
  assert.equal(group.open, true);
});

test('a round with only a file change still has a thought process disclosure', async () => {
  await openDirectConversation([{ id: 'edit-only', role: 'tool', title: '文件更改', text: 'example.txt' }]);
  const summary = await screen.findByText('思考过程');
  assert.equal(screen.getByText('文件更改').closest('details'), summary.closest('details'));
});

test('StrictMode fenced code copies the exact payload through fallback, as do replies and commands', async () => {
  const writes: string[] = [];
  Object.defineProperty(dom.window.document, 'execCommand', {
    configurable: true,
    value: (command: string) => {
      assert.equal(command, 'copy');
      const temporary = dom.window.document.querySelector<HTMLTextAreaElement>('textarea[aria-hidden="true"]');
      writes.push(temporary?.value.slice(temporary.selectionStart, temporary.selectionEnd) || '');
      return true;
    },
  });
  const code = 'const greeting = "你好 👋";\nconsole.log(greeting);';
  const reply = 'assistant reply with unicode: 你好';
  const command = 'printf "你好\\n"';
  const messages: ThreadDetail['messages'] = [
    { id: 'copy-answer', role: 'assistant', text: `Code:\n\n\`\`\`ts\n${code}\n\`\`\`\n\n${reply}`, status: 'completed' },
    { id: 'copy-tool', role: 'tool', title: '执行命令', command, text: '', status: 'completed' },
  ];
  await openDirectConversation(messages, true);

  fireEvent.click(screen.getByRole('button', { name: '复制代码' }));
  await waitFor(() => assert.deepEqual(writes, [code]));
  await screen.findByRole('button', { name: '已复制' });

  fireEvent.click(screen.getByRole('button', { name: '复制回复' }));
  await waitFor(() => assert.deepEqual(writes, [code, `Code:\n\n\`\`\`ts\n${code}\n\`\`\`\n\n${reply}`]));

  fireEvent.click(screen.getByText('思考过程'));
  fireEvent.click(screen.getByRole('button', { name: '复制命令' }));
  await waitFor(() => assert.deepEqual(writes, [code, `Code:\n\n\`\`\`ts\n${code}\n\`\`\`\n\n${reply}`, command]));
});

test('copy failure is visible and a later click can retry successfully', async () => {
  const code = 'retry me';
  await openDirectConversation([{ id: 'retry-answer', role: 'assistant', text: `\`\`\`txt\n${code}\n\`\`\``, status: 'completed' }]);
  let attempts = 0;
  Object.defineProperty(dom.window.document, 'execCommand', {
    configurable: true,
    value: () => ++attempts > 1,
  });

  fireEvent.click(screen.getByRole('button', { name: '复制代码' }));
  const failure = await screen.findByRole('button', { name: '复制失败，请重试' });
  assert.equal(failure.getAttribute('title'), '复制失败，请重试');
  assert.equal(failure.parentElement?.querySelector('.copy-feedback[role="status"]')?.textContent, '复制失败，请重试');
  assert.equal(dom.window.document.querySelectorAll('textarea').length, 1, 'only the composer remains after failed temporary-copy cleanup');

  fireEvent.click(failure);
  await screen.findByRole('button', { name: '已复制' });
  assert.equal(attempts, 2);
});

test('unmounting a copy button while native clipboard work is pending does not publish stale feedback', async () => {
  let resolveWrite!: () => void;
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: () => new Promise<void>((resolve) => { resolveWrite = resolve; }) },
  });
  await openDirectConversation([{ id: 'pending-answer', role: 'assistant', text: 'pending copy', status: 'completed' }]);
  fireEvent.click(screen.getByRole('button', { name: '复制回复' }));
  const app = screen.getByRole('log', { name: '对话消息' });
  assert.ok(screen.getByRole('button', { name: '复制回复' }));
  cleanup();
  await act(async () => { resolveWrite(); await Promise.resolve(); });
  assert.equal(app.isConnected, false);
});

test('approval remains pending until the server broadcasts the updated thread snapshot', async () => {
  approvals = [{ id: 'approval-1', threadId: 'thread-1', kind: 'command', title: '运行测试', description: '执行仓库测试', command: 'npm test' }];
  threadDetail = detail('thread-1', [], approvals);
  threadList = [summary('thread-1')];
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'thread-1');
  render(<App />);

  await screen.findByRole('heading', { name: '运行测试' });
  assert.equal((screen.getByRole('button', { name: '选择授权模式' }) as HTMLButtonElement).disabled, true, 'pending approvals lock the next-task choice');
  fireEvent.click(screen.getByRole('button', { name: /允许这一次/ }));
  await waitFor(() => assert.ok(requests.some((request) => request.url === '/api/approvals/approval-1' && request.body?.decision === 'accept')));
  assert.ok(screen.getByRole('heading', { name: '运行测试' }), 'the approval card is not dismissed by the HTTP acknowledgment alone');

  await act(async () => {
    FakeEventSource.latest?.emit({ type: 'thread', threadId: 'thread-1', thread: detail('thread-1', [], []) });
  });
  await waitFor(() => assert.ok(screen.queryByRole('heading', { name: '运行测试' }) === null, 'the broadcast snapshot removes the approval'));
});

test('an active turn keeps permission available for the next queued message', async () => {
  threadDetail = { ...detail('thread-1', []), activeTurnId: 'turn-running' };
  threadList = [summary('thread-1')];
  dom.window.localStorage.setItem('mac-chat-selected-thread', 'thread-1');
  render(<App />);
  await screen.findByRole('log', { name: '对话消息' });
  const permission = screen.getByRole('button', { name: '选择授权模式' });
  assert.equal((permission as HTMLButtonElement).disabled, false, 'active turn permits choosing permissions for a queued message');
  fireEvent.click(permission);
  fireEvent.click(screen.getByRole('menuitemradio', { name: /按需授权/ }));
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 发消息' }), { target: { value: '运行结束后继续' } });
  fireEvent.click(screen.getByRole('button', { name: '加入队列' }));
  await waitFor(() => assert.ok(requests.some((request) => request.url.endsWith('/queue') && request.method === 'POST')));
  assert.equal(requests.find((request) => request.url.endsWith('/queue'))?.body?.mode, 'on-request');
});

test('a cached-missing initial GET response is kept, and a real connect refreshes thread history', async () => {
  status = { ...status, state: 'disconnected', connected: false };
  const existing = summary('from-mac', '已有 Mac 对话');
  threadList = [existing];
  // Simulate the bridge being unavailable until Connect; status remains readable.
  const originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/threads' && status.state !== 'connected') return response({ error: 'Codex is not connected' }, 503);
    return originalFetch(input, init);
  } });
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  assert.equal(screen.queryByRole('button', { name: /已有 Mac 对话/ }), null);
  assert.equal(screen.queryByRole('alert'), null, 'a disconnected history bridge is not a user-facing failure');
  fireEvent.click(screen.getByRole('button', { name: '收起对话历史侧栏' }));
  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  fireEvent.click(await screen.findByRole('button', { name: '连接 Mac' }));
  fireEvent.click(await screen.findByRole('button', { name: '关闭设置' }));
  fireEvent.click(screen.getByRole('button', { name: '展开对话历史侧栏' }));
  await screen.findByRole('button', { name: /^已有 Mac 对话$/ });
  assert.ok(requests.some((request) => request.url === '/api/threads' && request.method === 'GET'));
});

test('legacy retry counters cannot reappear during output or after completion, even with late global events', async () => {
  await openDirectConversation();
  await waitFor(() => assert.ok(FakeEventSource.latest));
  const source = FakeEventSource.latest!;
  const message = 'Reconnecting... 5/5';
  const thread = { ...detail('direct-thread'), activeTurnId: 'retry', error: message };
  await act(async () => {
    source.emit({ type: 'error', message });
    source.emit({ type: 'thread', thread: { ...thread, messages: [{ id: 'reply', role: 'assistant', text: '已恢复', status: 'running' }] } });
  });
  assert.ok(screen.getByText('已恢复'));
  assert.equal(screen.queryByText(message), null);
  await act(async () => {
    source.emit({ type: 'error', message: '发送失败，请重试。' });
    source.emit({ type: 'thread', thread: { ...thread, activeTurnId: null, lastTurnStatus: 'completed' } });
    source.emit({ type: 'error', message });
  });
  assert.equal(screen.queryByText(message), null);
  assert.ok(screen.getByText('发送失败，请重试。'));
});

test('browser completion renders a plain status only for standalone assistant directives', async () => {
  const title = 'Checked and closed camera preview';
  const text = '::browser-complete{title="' + title + '"}';
  await openDirectConversation([
    { id: 'example', role: 'user', text, status: 'completed' },
    { id: 'code', role: 'assistant', text: '~~~\n' + text + '\n~~~', status: 'completed' },
    { id: 'result', role: 'assistant', text, status: 'completed' },
    { id: 'partial', role: 'assistant', text: text.slice(0, -4), status: 'running' },
  ]);
  const log = screen.getByRole('log');
  assert.ok(screen.getByText('浏览器操作已完成：' + title));
  assert.equal(log.querySelector('.user-message p')?.textContent, text);
  assert.equal(log.querySelector('pre code')?.textContent?.trim(), text);
  assert.equal(log.textContent?.match(/::browser-complete/g)?.length, 2);
});

test('live retry progress remains visible only until recovery', async () => {
  await openDirectConversation();
  await waitFor(() => assert.ok(FakeEventSource.latest));
  const source = FakeEventSource.latest!;
  const thread = { ...detail('direct-thread'), activeTurnId: 'retry' };
  const retryMessage = 'Reconnecting… 1/5';
  await act(async () => { source.emit({ type: 'thread', thread: { ...thread, retryMessage } }); });
  assert.ok(screen.getByText(retryMessage));
  await act(async () => { source.emit({ type: 'thread', thread }); });
  assert.equal(screen.queryByText(retryMessage), null);
});

test('a connected status clears only the previous connection error', async () => {
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  await waitFor(() => assert.ok(FakeEventSource.latest));
  const source = FakeEventSource.latest!;

  await act(async () => {
    source.emit({ type: 'status', status: { ...status, state: 'error', connected: false, error: '无法启动 Codex app-server；请检查 CODEX_BIN、CODEX_CWD 与 Codex 安装状态。' } });
  });
  assert.match(screen.getByRole('alert').textContent || '', /无法启动 Codex app-server/);

  await act(async () => {
    source.emit({ type: 'error', message: '发送失败，请重试。' });
  });
  assert.match(screen.getByRole('alert').textContent || '', /无法启动 Codex app-server/);

  await act(async () => {
    source.emit({ type: 'status', status: { ...status, state: 'connected', connected: true } });
  });
  assert.match(screen.getByRole('alert').textContent || '', /发送失败/, 'recovery clears only the connection error and reveals the independent application error');
});

test('a connected status removes the connection alert when it is the only alert', async () => {
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  await waitFor(() => assert.ok(FakeEventSource.latest));
  const source = FakeEventSource.latest!;
  await act(async () => {
    source.emit({ type: 'status', status: { ...status, state: 'error', connected: false, error: '无法启动 Codex app-server；请检查 CODEX_BIN、CODEX_CWD 与 Codex 安装状态。' } });
  });
  assert.match(screen.getByRole('alert').textContent || '', /无法启动 Codex app-server/);
  await act(async () => {
    source.emit({ type: 'status', status: { ...status, state: 'connected', connected: true } });
  });
  assert.equal(screen.queryByRole('alert'), null);
});

test('a connected SSE status clears the settings dialog connection-action error', async () => {
  status = { ...status, state: 'disconnected', connected: false };
  const originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/connect' && init?.method === 'POST') return response({ error: '连接 Mac 失败' }, 503);
    return originalFetch(input, init);
  } });
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  fireEvent.click(await screen.findByRole('button', { name: '连接 Mac' }));
  assert.match((await screen.findByRole('alert')).textContent || '', /连接 Mac 失败/);

  await act(async () => {
    FakeEventSource.latest?.emit({ type: 'status', status: { ...status, state: 'connected', connected: true } });
  });
  await waitFor(() => assert.equal(screen.queryByRole('alert'), null));
  assert.ok(screen.getByRole('dialog', { name: '连接与设置' }), 'the settings dialog remains open during recovery');
});

test('a later successful status suppresses a stale connect rejection but does not erase logout errors', async () => {
  status = { ...status, state: 'disconnected', connected: false };
  const originalFetch = globalThis.fetch;
  let rejectConnect: ((reason: Error) => void) | undefined;
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/connect' && init?.method === 'POST') {
      return new Promise((_resolve, reject) => { rejectConnect = reject; });
    }
    if (String(input) === '/api/logout' && init?.method === 'POST') return response({ error: '退出登录失败' }, 503);
    return originalFetch(input, init);
  } });
  render(<App />);
  await screen.findByRole('heading', { name: /今天想在 Mac 上/ });
  fireEvent.click(screen.getByRole('button', { name: '连接与设置' }));
  fireEvent.click(await screen.findByRole('button', { name: '连接 Mac' }));
  await waitFor(() => assert.ok(rejectConnect));

  await act(async () => {
    FakeEventSource.latest?.emit({ type: 'status', status: { ...status, state: 'connected', connected: true } });
    rejectConnect!(new Error('过期的连接请求失败'));
  });
  await waitFor(() => assert.equal(screen.queryByRole('alert'), null));

  fireEvent.click(screen.getByRole('button', { name: '退出此浏览器' }));
  assert.match((await screen.findByRole('alert')).textContent || '', /退出登录失败/);
  await act(async () => {
    FakeEventSource.latest?.emit({ type: 'status', status: { ...status, state: 'connected', connected: true } });
  });
  assert.match(screen.getByRole('alert').textContent || '', /退出登录失败/);
});
