import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ServerConfig } from './config.js';
import { CodexBridge, type BridgeOptions } from './bridge.js';
import { AttachmentStore } from './attachment-store.js';
import { SseOutbox } from './sse-outbox.js';
import { TerminalManager } from './terminal.js';
import { listWorkspaceDirectory, readWorkspaceFile } from './workspace-files.js';
import { createProject, listProjects } from './projects.js';
import { messageReferencesImage, readOutputImage } from './output-images.js';
import { readVisualization, visualizationDocument, VISUALIZATION_CSP } from './visualization.js';
import { splitVisualizationMessage } from '../shared/visualization.js';
import { isPermissionMode, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE, MAX_MESSAGE_ATTACHMENT_BYTES, type PermissionMode, type ServerEvent } from '../shared/protocol.js';

const COOKIE_NAME = 'mac_chat_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 8;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_CLIENTS = 5000;
const MAX_CONCURRENT_UPLOADS = 4;
const MAX_CONCURRENT_ATTACHMENT_SENDS = 4;
const STATIC_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
};

type Session = { expiresAt: number };
type RateEntry = { startedAt: number; count: number };
type Subscriber = { response: ServerResponse; outbox: SseOutbox; sessionId: string; closed: boolean; expiryTimer: NodeJS.Timeout };

export type AppOptions = {
  config: ServerConfig;
  bridge?: CodexBridge;
  bridgeOptions?: BridgeOptions;
  sessionTtlMs?: number;
  heartbeatMs?: number;
  loginWindowMs?: number;
  loginMaxAttempts?: number;
};

export type App = { server: Server; bridge: CodexBridge; close(): Promise<void> };

function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    ...STATIC_SECURITY_HEADERS, 'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('Request body must be a JSON object'), { statusCode: 400 });
  }
  return value as Record<string, unknown>;
}

function permissionModeField(body: Record<string, unknown>): PermissionMode | undefined {
  if (!Object.hasOwn(body, 'mode')) return undefined;
  if (!isPermissionMode(body.mode)) throw Object.assign(new Error('mode must be full-access or on-request'), { statusCode: 400 });
  return body.mode;
}

function permissionModeQuery(url: URL): PermissionMode | undefined {
  const values = url.searchParams.getAll('mode');
  if (values.length === 0) return undefined;
  if (values.length !== 1 || !isPermissionMode(values[0])) {
    throw Object.assign(new Error('mode must be full-access or on-request'), { statusCode: 400 });
  }
  return values[0];
}

function workspaceQuery(url: URL, allowPath: boolean): string | undefined {
  const rawQuery = url.search.startsWith('?') ? url.search.slice(1) : '';
  for (const field of rawQuery.split('&').filter(Boolean)) {
    const [rawKey = '', rawValue = ''] = field.split('=', 2);
    try {
      if (/%(?![a-f\d]{2})/i.test(rawKey) || /%(?![a-f\d]{2})/i.test(rawValue)) throw new Error('bad escape');
      decodeURIComponent(rawKey.replaceAll('+', ' '));
      decodeURIComponent(rawValue.replaceAll('+', ' '));
    } catch { throw Object.assign(new Error('查询参数编码无效。'), { statusCode: 400 }); }
  }
  const allowed = allowPath ? new Set(['path']) : new Set<string>();
  for (const key of url.searchParams.keys()) if (!allowed.has(key)) throw Object.assign(new Error('只允许使用 path 参数；不接受 root 或其他参数。'), { statusCode: 400 });
  const values = url.searchParams.getAll('path');
  if (values.length > 1) throw Object.assign(new Error('path 参数不能重复。'), { statusCode: 400 });
  if (!allowPath && values.length) throw Object.assign(new Error('此请求不接受查询参数。'), { statusCode: 400 });
  return allowPath ? values[0] : undefined;
}

function imageQuery(url: URL): { messageId: string; source: string } {
  const rawQuery = url.search.startsWith('?') ? url.search.slice(1) : '';
  for (const field of rawQuery.split('&').filter(Boolean)) {
    const separator = field.indexOf('=');
    const rawKey = separator < 0 ? field : field.slice(0, separator);
    const rawValue = separator < 0 ? '' : field.slice(separator + 1);
    try {
      if (/%(?![a-f\d]{2})/i.test(rawKey) || /%(?![a-f\d]{2})/i.test(rawValue)) throw new Error('bad escape');
      decodeURIComponent(rawKey.replaceAll('+', ' '));
      decodeURIComponent(rawValue.replaceAll('+', ' '));
    } catch { throw Object.assign(new Error('图片查询参数编码无效。'), { statusCode: 400 }); }
  }
  if ([...url.searchParams.keys()].some((key) => key !== 'messageId' && key !== 'src')) {
    throw Object.assign(new Error('图片请求只接受 messageId 和 src 参数。'), { statusCode: 400 });
  }
  const messageIds = url.searchParams.getAll('messageId');
  const sources = url.searchParams.getAll('src');
  if (messageIds.length !== 1 || sources.length !== 1 || !messageIds[0] || !sources[0]) {
    throw Object.assign(new Error('图片请求必须包含且只能包含一个 messageId 和 src。'), { statusCode: 400 });
  }
  if (messageIds[0]!.length > 200 || /[\0\r\n]/.test(messageIds[0]!) || sources[0]!.length > 4096 || /[\0\r\n]/.test(sources[0]!)) {
    throw Object.assign(new Error('图片请求参数无效或过长。'), { statusCode: 400 });
  }
  return { messageId: messageIds[0]!, source: sources[0]! };
}

function composerSelection(body: Record<string, unknown>): { model?: string; effort?: string; serviceTierForTurn?: 'default' | 'priority' } {
  const selection: { model?: string; effort?: string; serviceTierForTurn?: 'default' | 'priority' } = {};
  for (const key of ['model', 'effort'] as const) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    if (typeof value !== 'string' || !value.trim() || value.length > (key === 'model' ? 200 : 80) || /[\0\r\n]/.test(value)) {
      throw Object.assign(new Error(`${key} must be a valid string`), { statusCode: 400 });
    }
    selection[key] = value;
  }
  if (Object.hasOwn(body, 'serviceTierForTurn')) {
    if (body.serviceTierForTurn !== 'default' && body.serviceTierForTurn !== 'priority') {
      throw Object.assign(new Error('serviceTierForTurn must be default or priority'), { statusCode: 400 });
    }
    selection.serviceTierForTurn = body.serviceTierForTurn;
  }
  return selection;
}

function validateComposerText(text: string, hasAttachments: boolean): void {
  const trimmed = text.trim();
  if ((!trimmed && !hasAttachments) || trimmed.length > 40_000) {
    throw Object.assign(new Error('Message must contain 1–40000 characters or an attachment'), { statusCode: 400 });
  }
}

function requiredPermissionMode(body: Record<string, unknown>): PermissionMode {
  if (!Object.hasOwn(body, 'mode')) throw Object.assign(new Error('mode is required'), { statusCode: 400 });
  const mode = permissionModeField(body);
  if (!mode) throw Object.assign(new Error('mode is required'), { statusCode: 400 });
  return mode;
}

function hashToken(value: string): Buffer { return createHash('sha256').update(value, 'utf8').digest(); }
function tokenMatches(expected: string, actual: string): boolean {
  return timingSafeEqual(hashToken(expected), hashToken(actual));
}

function cookieSessionId(request: IncomingMessage): string | undefined {
  const cookies = request.headers.cookie?.split(';') ?? [];
  for (const cookie of cookies) {
    const index = cookie.indexOf('=');
    if (index < 0 || cookie.slice(0, index).trim() !== COOKIE_NAME) continue;
    return cookie.slice(index + 1).trim();
  }
  return undefined;
}

function isAllowedMutation(request: IncomingMessage): boolean {
  const fetchSite = request.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && (fetchSite === 'cross-site' || fetchSite === 'none')) return false;
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  if (typeof origin !== 'string' || !request.headers.host) return false;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host.toLowerCase() === request.headers.host.toLowerCase();
  } catch { return false; }
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') throw Object.assign(new Error('Content-Type must be application/json'), { statusCode: 415 });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body exceeds 64 KB'), { statusCode: 413 });
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Malformed JSON body'), { statusCode: 400 }); }
}

async function readRawAttachment(request: IncomingMessage): Promise<Buffer> {
  const length = request.headers['content-length'];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > MAX_ATTACHMENT_BYTES)) {
    request.resume();
    throw Object.assign(new Error('Attachment exceeds the 10 MiB file limit'), { statusCode: 413 });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > MAX_ATTACHMENT_BYTES) {
      request.resume();
      throw Object.assign(new Error('Attachment exceeds the 10 MiB file limit'), { statusCode: 413 });
    }
    chunks.push(buffer);
  }
  if (size < 1) throw Object.assign(new Error('Attachment body is empty'), { statusCode: 400 });
  return Buffer.concat(chunks, size);
}

function attachmentName(request: IncomingMessage): string {
  const encoded = request.headers['x-file-name'];
  if (typeof encoded !== 'string' || encoded.length > 2048) throw Object.assign(new Error('X-File-Name is required'), { statusCode: 400 });
  let value: string;
  try { value = decodeURIComponent(encoded); }
  catch { throw Object.assign(new Error('X-File-Name is invalid'), { statusCode: 400 }); }
  const safe = value.replace(/[\\/]/g, '_').replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/^\.+$/, '').slice(0, 200);
  if (!safe) throw Object.assign(new Error('X-File-Name is invalid'), { statusCode: 400 });
  return safe;
}

function attachmentMetadata(request: IncomingMessage, bytes: Buffer): { name: string; size: number; mimeType: string; kind: 'image' | 'file' } {
  const name = attachmentName(request);
  const declaredValue = request.headers['x-file-type'];
  if (typeof declaredValue !== 'string' || declaredValue.length > 128 || /[\r\n\0]/.test(declaredValue)) {
    throw Object.assign(new Error('X-File-Type is invalid'), { statusCode: 400 });
  }
  const declared = declaredValue.trim().toLowerCase() || 'application/octet-stream';
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(declared)) {
    throw Object.assign(new Error('X-File-Type is invalid'), { statusCode: 400 });
  }
  let imageType: string | undefined;
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) imageType = 'image/png';
  else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) imageType = 'image/jpeg';
  else if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) imageType = 'image/gif';
  else if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') imageType = 'image/webp';
  if (['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(declared) && !imageType) throw Object.assign(new Error('Unsupported or invalid image; supported formats are PNG, JPEG, GIF, and WebP'), { statusCode: 415 });
  if (declared.startsWith('image/') && imageType && declared !== imageType) throw Object.assign(new Error('Image MIME type does not match its file signature'), { statusCode: 415 });
  return { name, size: bytes.byteLength, mimeType: imageType ?? declared, kind: imageType ? 'image' : 'file' };
}

function publicError(error: unknown, token: string): { status: number; error: string } {
  const statusCandidate = Number((error as { statusCode?: unknown } | null)?.statusCode);
  const status = Number.isInteger(statusCandidate) && statusCandidate >= 400 && statusCandidate <= 599 ? statusCandidate : 500;
  let message = error instanceof Error ? error.message : 'Internal server error';
  if (token) message = message.replaceAll(token, '[redacted]');
  if (status >= 500) message = 'Codex request failed; check the configured Codex connection.';
  return { status, error: message.slice(0, 600) || 'Request failed' };
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function contentType(file: string): string {
  const extension = path.extname(file).toLowerCase();
  return ({
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json',
    '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  } as Record<string, string>)[extension] ?? 'application/octet-stream';
}

async function serveStatic(request: IncomingMessage, response: ServerResponse, config: ServerConfig): Promise<void> {
  if (request.method !== 'GET' && request.method !== 'HEAD') { json(response, 404, { error: 'Not found' }); return; }
  let pathname: string;
  try { pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname); }
  catch { json(response, 400, { error: 'Invalid path' }); return; }
  if (pathname.includes('\0') || pathname.includes('\\') || pathname.split('/').includes('..')) { json(response, 400, { error: 'Invalid path' }); return; }
  if (pathname.split('/').some((segment) => segment.startsWith('.'))) { json(response, 404, { error: 'Not found' }); return; }
  try {
    const base = await realpath(config.distDir);
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    let target = path.resolve(base, relative);
    if (!isInside(base, target)) { json(response, 404, { error: 'Not found' }); return; }
    let resolved: string;
    try {
      resolved = await realpath(target);
      if (!isInside(base, resolved) || !(await stat(resolved)).isFile()) throw new Error('Not a static file');
    } catch {
      // Non-API navigations may use the SPA entry; API routes never reach this handler.
      target = path.join(base, 'index.html');
      resolved = await realpath(target);
      if (!isInside(base, resolved) || !(await stat(resolved)).isFile()) throw new Error('Static entry is unavailable');
    }
    const bytes = await readFile(resolved);
    response.writeHead(200, {
      'Content-Type': contentType(resolved), 'Cache-Control': resolved.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable',
      ...STATIC_SECURITY_HEADERS,
      'Content-Length': bytes.byteLength,
    });
    response.end(request.method === 'HEAD' ? undefined : bytes);
  } catch { json(response, 404, { error: 'Not found' }); }
}

export function createApp(options: AppOptions): App {
  const { config } = options;
  const bridge = options.bridge ?? new CodexBridge(config, options.bridgeOptions);
  const attachmentStore = new AttachmentStore();
  const terminals = new TerminalManager();
  const sessions = new Map<string, Session>();
  const attempts = new Map<string, RateEntry>();
  const subscribers = new Set<Subscriber>();
  const sessionTtl = options.sessionTtlMs ?? SESSION_TTL_MS;
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const loginWindow = options.loginWindowMs ?? LOGIN_WINDOW_MS;
  const loginMax = options.loginMaxAttempts ?? LOGIN_MAX_ATTEMPTS;
  let activeUploads = 0;
  let activeAttachmentSends = 0;
  bridge.setQueueAttachmentGate({
    acquire: () => {
      if (activeAttachmentSends >= MAX_CONCURRENT_ATTACHMENT_SENDS) return false;
      activeAttachmentSends += 1;
      return true;
    },
    release: () => {
      activeAttachmentSends = Math.max(0, activeAttachmentSends - 1);
      bridge.resumeQueuedMessages();
    },
  });

  const onQueueSettled = (event: { owner: string; attachmentIds: string[]; outcome: 'commit' | 'release' }) => {
    if (!event.attachmentIds.length) return;
    void (event.outcome === 'commit'
      ? attachmentStore.commit(event.owner, event.attachmentIds)
      : attachmentStore.release(event.owner, event.attachmentIds));
  };
  bridge.on('queue-settled', onQueueSettled);

  const prune = () => {
    const now = Date.now();
    for (const [id, session] of sessions) if (session.expiresAt <= now) {
      sessions.delete(id);
      terminals.closeOwner(id);
      bridge.cancelQueuedMessagesByOwner(id);
      void attachmentStore.removeOwner(id);
    }
    for (const [ip, entry] of attempts) if (now - entry.startedAt >= loginWindow) attempts.delete(ip);
  };

  const getSession = (request: IncomingMessage): [string, Session] | undefined => {
    const id = cookieSessionId(request);
    if (!id) return undefined;
    const session = sessions.get(id);
    if (!session || session.expiresAt <= Date.now()) {
      sessions.delete(id);
      terminals.closeOwner(id);
      bridge.cancelQueuedMessagesByOwner(id);
      void attachmentStore.removeOwner(id);
      return undefined;
    }
    return [id, session];
  };

  const writeSnapshot = (subscriber: Subscriber): void => {
    if (subscriber.closed) return;
    // A thread event is an entire session snapshot (up to the existing 2 MB
    // event limit), not a single message. Keep reconnects cheap and bounded;
    // authenticated history/detail endpoints are the authoritative read path.
    subscriber.outbox.push({ type: 'status', status: bridge.getStatus() });
    if (subscriber.outbox.isClosed) closeSubscriber(subscriber, false);
  };

  const closeSubscriber = (subscriber: Subscriber, endResponse = true): void => {
    if (subscriber.closed) return;
    subscriber.closed = true;
    clearTimeout(subscriber.expiryTimer);
    subscribers.delete(subscriber);
    subscriber.outbox.close();
    if (endResponse) subscriber.response.end();
  };

  const onBridgeEvent = (event: ServerEvent) => {
    for (const subscriber of subscribers) {
      if (!sessions.has(subscriber.sessionId)) closeSubscriber(subscriber);
      else {
        subscriber.outbox.push(event);
        if (subscriber.outbox.isClosed) closeSubscriber(subscriber, false);
      }
    }
  };
  bridge.on('event', onBridgeEvent);

  const closeSessionStreams = (sessionId: string): void => {
    for (const subscriber of subscribers) if (subscriber.sessionId === sessionId) closeSubscriber(subscriber);
  };

  const server = createServer((request, response) => {
    void (async () => {
      const rawPath = (request.url ?? '/').split('?', 1)[0] ?? '/';
      const url = new URL(request.url ?? '/', 'http://localhost');
      let decodedRawPath = rawPath;
      try { decodedRawPath = decodeURIComponent(rawPath); }
      catch { json(response, 400, { error: 'Invalid path' }); return; }
      const isApiPath = url.pathname === '/api' || url.pathname.startsWith('/api/') || /^\/api(?:\/|$)/i.test(decodedRawPath);
      if (isApiPath) {
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Cache-Control', 'no-store');
        for (const [name, value] of Object.entries(STATIC_SECURITY_HEADERS)) response.setHeader(name, value);
        if (request.method !== 'GET' && request.method !== 'HEAD' && !isAllowedMutation(request)) {
          json(response, 403, { error: 'Cross-origin request denied' }); return;
        }
        if (url.pathname === '/api/session' && request.method === 'GET') {
          json(response, 200, { authenticated: Boolean(getSession(request)), requiresToken: true }); return;
        }
        if (url.pathname === '/api/login' && request.method === 'POST') {
          prune();
          const ip = request.socket.remoteAddress ?? 'unknown';
          const now = Date.now();
          let entry = attempts.get(ip);
          if (!entry || now - entry.startedAt >= loginWindow) { entry = { startedAt: now, count: 0 }; attempts.set(ip, entry); }
          if (entry.count >= loginMax) { json(response, 429, { error: 'Too many login attempts; try again later' }); return; }
          entry.count += 1;
          const body = await readJson(request);
          const token = body && typeof body === 'object' ? (body as Record<string, unknown>).token : undefined;
          if (typeof token !== 'string' || token.length > 4096 || !tokenMatches(config.authToken, token)) {
            json(response, 401, { error: 'Invalid token' }); return;
          }
          if (sessions.size >= MAX_CLIENTS) { prune(); if (sessions.size >= MAX_CLIENTS) { json(response, 503, { error: 'Session capacity reached' }); return; } }
          const id = randomBytes(32).toString('base64url');
          sessions.set(id, { expiresAt: now + sessionTtl });
          const maxAge = Math.floor(sessionTtl / 1000);
          const cookie = `${COOKIE_NAME}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${config.cookieSecure ? '; Secure' : ''}`;
          response.setHeader('Set-Cookie', cookie);
          json(response, 200, { ok: true }); return;
        }

        const authenticated = getSession(request);
        if (!authenticated) { json(response, 401, { error: 'Authentication required' }); return; }
        if (url.pathname === '/api/terminals' && request.method === 'POST') {
          if (config.transport !== 'local' || !bridge.getStatus().connected) throw Object.assign(new Error('终端需要本机 Codex 连接。'), { statusCode: 409 });
          const body = jsonObject(await readJson(request));
          if (typeof body.threadId !== 'string') throw Object.assign(new Error('请选择主会话。'), { statusCode: 400 });
          const cwd = bridge.getThreadWorkspace(body.threadId);
          if (!cwd) throw Object.assign(new Error('无法确定当前会话的工作目录。'), { statusCode: 404 });
          const id = terminals.create(authenticated[0], cwd, authenticated[1].expiresAt, body.cols as number, body.rows as number);
          json(response, 201, { id }); return;
        }
        const terminalRoute = /^\/api\/terminals\/([A-Za-z0-9_-]+)(?:\/(events|input|resize))?$/.exec(url.pathname);
        if (terminalRoute) {
          const [, id, action] = terminalRoute;
          if (action === 'events' && request.method === 'GET') {
            const lastEventId = request.headers['last-event-id'];
            terminals.attach(authenticated[0], id!, response, typeof lastEventId === 'string' ? lastEventId : undefined); return;
          }
          if (!action && request.method === 'DELETE') {
            terminals.close(authenticated[0], id!);
            json(response, 200, { ok: true }); return;
          }
          if (request.method === 'POST' && (action === 'input' || action === 'resize')) {
            const body = jsonObject(await readJson(request));
            if (action === 'input') terminals.input(authenticated[0], id!, body.text);
            else terminals.resize(authenticated[0], id!, body.cols as number, body.rows as number);
            json(response, 200, { ok: true }); return;
          }
        }
        if (url.pathname === '/api/projects' && request.method === 'GET') {
          if (url.search) throw Object.assign(new Error('此请求不接受查询参数。'), { statusCode: 400 });
          if (config.transport !== 'local') throw Object.assign(new Error('项目目录管理仅支持本机 Codex 连接；SSH 会话不会读取 Web 主机文件。'), { statusCode: 409 });
          const root = config.projectsRoot ?? path.dirname(config.cwd);
          json(response, 200, await listProjects(root, config.cwd, config.allowHomeProjectRoot)); return;
        }
        if (url.pathname === '/api/projects' && request.method === 'POST') {
          if (url.search) throw Object.assign(new Error('此请求不接受查询参数。'), { statusCode: 400 });
          if (config.transport !== 'local') throw Object.assign(new Error('项目目录管理仅支持本机 Codex 连接；SSH 会话不会读取 Web 主机文件。'), { statusCode: 409 });
          const body = jsonObject(await readJson(request));
          if (Object.keys(body).length !== 1 || !Object.hasOwn(body, 'name')) {
            throw Object.assign(new Error('请求只接受 name 字段。'), { statusCode: 400 });
          }
          const project = await createProject(config.projectsRoot ?? path.dirname(config.cwd), body.name as string);
          json(response, 201, { project }); return;
        }
        if (url.pathname === '/api/logout' && request.method === 'POST') {
          bridge.cancelQueuedMessagesByOwner(authenticated[0]);
          sessions.delete(authenticated[0]);
          terminals.closeOwner(authenticated[0]);
          await attachmentStore.removeOwner(authenticated[0]);
          closeSessionStreams(authenticated[0]);
          response.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${config.cookieSecure ? '; Secure' : ''}`);
          json(response, 200, { ok: true }); return;
        }
        if (url.pathname === '/api/attachments' && request.method === 'POST') {
          const mediaType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
          if (mediaType !== 'application/octet-stream') {
            request.resume();
            throw Object.assign(new Error('Content-Type must be application/octet-stream'), { statusCode: 415 });
          }
          if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
            request.resume();
            throw Object.assign(new Error('Too many concurrent attachment uploads'), { statusCode: 429 });
          }
          activeUploads += 1;
          try {
            const bytes = await readRawAttachment(request);
            const metadata = attachmentMetadata(request, bytes);
            json(response, 201, await attachmentStore.put(authenticated[0], metadata, bytes));
          } finally { activeUploads -= 1; }
          return;
        }
        const attachmentRoute = /^\/api\/attachments\/([^/]+)$/.exec(url.pathname);
        if (attachmentRoute && request.method === 'DELETE') {
          let id: string;
          try { id = decodeURIComponent(attachmentRoute[1]!); }
          catch { throw Object.assign(new Error('Invalid attachment id'), { statusCode: 400 }); }
          await attachmentStore.remove(authenticated[0], id);
          json(response, 200, { ok: true }); return;
        }
        const visualizationRoute = /^\/api\/threads\/([^/]+)\/visualization$/.exec(url.pathname);
        if (visualizationRoute && request.method === 'GET') {
          if (config.transport !== 'local' || bridge.getStatus().state !== 'connected') {
            throw Object.assign(new Error('可视化预览需要本机 Codex 连接。'), { statusCode: 409 });
          }
          let threadId: string;
          try { threadId = decodeURIComponent(visualizationRoute[1]!); }
          catch { throw Object.assign(new Error('会话 ID 无效。'), { statusCode: 400 }); }
          const { messageId, source } = imageQuery(url);
          const snapshot = await bridge.getThreadPreview(threadId);
          const message = snapshot.messages.find((entry) => entry.id === messageId && entry.role === 'assistant');
          if (!message || !splitVisualizationMessage(message.text).some((part) => 'visualization' in part && part.visualization.path === source)) {
            throw Object.assign(new Error('该可视化未在指定的 Codex 助手消息中引用。'), { statusCode: 403 });
          }
          const html = visualizationDocument(await readVisualization(source));
          response.setHeader('X-Frame-Options', 'SAMEORIGIN');
          response.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': Buffer.byteLength(html),
            'Content-Security-Policy': VISUALIZATION_CSP,
            'Referrer-Policy': 'no-referrer',
          });
          response.end(html);
          return;
        }
        const imageRoute = /^\/api\/threads\/([^/]+)\/image$/.exec(url.pathname);
        if (imageRoute && request.method === 'GET') {
          if (config.transport !== 'local') throw Object.assign(new Error('本机输出图片读取仅支持本地 Codex 连接；SSH 会话不会读取 Web 主机文件。'), { statusCode: 409 });
          if (bridge.getStatus().state !== 'connected') throw Object.assign(new Error('Codex 未连接，无法读取只读会话图片。'), { statusCode: 409 });
          let threadId: string;
          try { threadId = decodeURIComponent(imageRoute[1]!); }
          catch { throw Object.assign(new Error('会话 ID 无效。'), { statusCode: 400 }); }
          const { messageId, source } = imageQuery(url);
          const snapshot = await bridge.getThreadPreview(threadId);
          const message = snapshot.messages.find((entry) => entry.id === messageId && entry.role === 'assistant');
          if (!message || !messageReferencesImage(message.text, source)) {
            throw Object.assign(new Error('该图片未在指定的 Codex 助手消息中引用。'), { statusCode: 403 });
          }
          const image = await readOutputImage(snapshot.cwd, source);
          response.writeHead(200, {
            ...STATIC_SECURITY_HEADERS,
            'Content-Type': image.mimeType,
            'Content-Length': image.bytes.byteLength,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          });
          response.end(image.bytes);
          return;
        }
        const sourcesRoute = /^\/api\/threads\/([^/]+)\/turns\/([^/]+)\/sources$/.exec(url.pathname);
        if (sourcesRoute && request.method === 'GET') {
          let threadId: string;
          let turnId: string;
          try { threadId = decodeURIComponent(sourcesRoute[1]!); turnId = decodeURIComponent(sourcesRoute[2]!); }
          catch { throw Object.assign(new Error('会话或轮次 ID 无效。'), { statusCode: 400 }); }
          if ([...url.searchParams.keys()].some((key) => key !== 'messageId')) throw Object.assign(new Error('只接受 messageId 参数。'), { statusCode: 400 });
          const messageIds = url.searchParams.getAll('messageId');
          if (messageIds.length !== 1 || !messageIds[0]) throw Object.assign(new Error('需要提供消息 ID。'), { statusCode: 400 });
          json(response, 200, await bridge.getTurnSources(threadId, turnId, messageIds[0])); return;
        }
        const workspaceRoute = /^\/api\/threads\/([^/]+)\/(files|file|preview)$/.exec(url.pathname);
        if (workspaceRoute && request.method === 'GET') {
          let threadId: string;
          try { threadId = decodeURIComponent(workspaceRoute[1]!); }
          catch { throw Object.assign(new Error('会话 ID 无效。'), { statusCode: 400 }); }
          if (workspaceRoute[2] === 'preview') {
            if (bridge.getStatus().state !== 'connected') throw Object.assign(new Error('Codex 未连接，无法读取只读会话内容。'), { statusCode: 409 });
            workspaceQuery(url, false);
            json(response, 200, await bridge.getThreadPreview(threadId)); return;
          }
          if (config.transport !== 'local') throw Object.assign(new Error('文件浏览仅支持本机 Codex 连接；SSH 会话不会读取 Web 主机文件。'), { statusCode: 409 });
          if (bridge.getStatus().state !== 'connected') throw Object.assign(new Error('Codex 未连接，无法读取工作区文件。'), { statusCode: 409 });
          const cwd = bridge.getThreadWorkspace(threadId);
          if (!cwd) throw Object.assign(new Error('该会话尚未在当前连接中加载，无法安全确定其工作目录。'), { statusCode: 404 });
          const relative = workspaceQuery(url, true);
          if (workspaceRoute[2] === 'files') {
            json(response, 200, await listWorkspaceDirectory(cwd, relative)); return;
          }
          json(response, 200, await readWorkspaceFile(cwd, relative)); return;
        }
        if (url.pathname === '/api/status' && request.method === 'GET') { json(response, 200, bridge.getStatus()); return; }
        if (url.pathname === '/api/models' && request.method === 'GET') { json(response, 200, await bridge.listModels()); return; }
        if (url.pathname === '/api/threads/status' && request.method === 'GET') {
          if ([...url.searchParams.keys()].some((key) => key !== 'id')) throw Object.assign(new Error('只允许重复使用 id 参数。'), { statusCode: 400 });
          const ids = url.searchParams.getAll('id');
          if (ids.some((id) => id.length > 200 || /[\0\r\n]/.test(id))) throw Object.assign(new Error('thread id 无效。'), { statusCode: 400 });
          json(response, 200, await bridge.listThreadStatuses(ids)); return;
        }
        if (url.pathname === '/api/connect' && request.method === 'POST') {
          try { json(response, 200, await bridge.connect()); }
          catch { json(response, 200, bridge.getStatus()); }
          return;
        }
        if (url.pathname === '/api/disconnect' && request.method === 'POST') {
          const status = await bridge.disconnect();
          json(response, 200, status); return;
        }
        if (url.pathname === '/api/events' && request.method === 'GET') {
          if (subscribers.size >= MAX_CLIENTS) { json(response, 503, { error: 'Too many event streams' }); return; }
          response.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
          });
          response.flushHeaders();
          const expiryTimer = setTimeout(() => closeSubscriber(subscriber), Math.max(1, authenticated[1].expiresAt - Date.now()));
          expiryTimer.unref?.();
          const subscriber: Subscriber = { response, outbox: new SseOutbox(response), sessionId: authenticated[0], closed: false, expiryTimer };
          subscribers.add(subscriber);
          response.on('drain', () => {
            subscriber.outbox.drain();
            if (subscriber.outbox.isClosed) closeSubscriber(subscriber, false);
          });
          response.on('close', () => closeSubscriber(subscriber, false));
          request.on('aborted', () => closeSubscriber(subscriber, false));
          writeSnapshot(subscriber);
          return;
        }
        if (url.pathname === '/api/threads' && request.method === 'GET') {
          const cursor = url.searchParams.get('cursor') ?? undefined;
          if (cursor && cursor.length > 2000) throw Object.assign(new Error('Invalid cursor'), { statusCode: 400 });
          json(response, 200, await bridge.listThreads(cursor)); return;
        }
        if (url.pathname === '/api/threads' && request.method === 'POST') {
          const body = jsonObject(await readJson(request));
          const cwd = body.cwd;
          if (cwd !== undefined && typeof cwd !== 'string') throw Object.assign(new Error('cwd must be a string'), { statusCode: 400 });
          json(response, 201, await bridge.createThread(cwd as string | undefined, permissionModeField(body), composerSelection(body), body.sideChat === true)); return;
        }
        const queueRoute = /^\/api\/threads\/([^/]+)\/queue(?:\/([^/]+)(?:\/(steer|retry))?)?$/.exec(url.pathname);
        if (queueRoute) {
          let threadId: string;
          let queueId: string | undefined;
          try { threadId = decodeURIComponent(queueRoute[1]!); queueId = queueRoute[2] ? decodeURIComponent(queueRoute[2]) : undefined; }
          catch { throw Object.assign(new Error('Invalid queue route id'), { statusCode: 400 }); }
          if (!queueId && request.method === 'POST') {
            const body = jsonObject(await readJson(request));
            if (typeof body.text !== 'string') throw Object.assign(new Error('text must be a string'), { statusCode: 400 });
            const mode = requiredPermissionMode(body);
            const selection = composerSelection(body);
            const attachmentIds = Object.hasOwn(body, 'attachmentIds') ? body.attachmentIds : [];
            validateComposerText(body.text, Array.isArray(attachmentIds) && attachmentIds.length > 0);
            const selected = attachmentStore.reserve(authenticated[0], attachmentIds);
            try {
              // Validate explicit catalog choices before loading/resuming a thread.
              if (selection.model !== undefined) await bridge.validateComposerSelection({ model: selection.model });
              const thread = await bridge.getThread(threadId);
              await bridge.validateComposerSelection(selection, thread, selected.some((attachment) => attachment.kind === 'image'));
              const queuedMessage = bridge.enqueueMessage(threadId, body.text, { mode, ...selection, owner: authenticated[0] }, selected);
              json(response, 202, { queuedMessage });
            } catch (error) {
              await attachmentStore.release(authenticated[0], selected.map((attachment) => attachment.id));
              throw error;
            }
            return;
          }
          if (queueId && queueRoute[3] === 'steer' && request.method === 'POST') {
            const body = jsonObject(await readJson(request));
            if (typeof body.expectedTurnId !== 'string') throw Object.assign(new Error('expectedTurnId must be a string'), { statusCode: 400 });
            json(response, 200, await bridge.steerQueuedMessage(threadId, queueId, body.expectedTurnId, authenticated[0]));
            return;
          }
          if (queueId && queueRoute[3] === 'retry' && request.method === 'POST') {
            json(response, 200, { queuedMessage: bridge.retryQueuedMessage(threadId, queueId, authenticated[0]) });
            return;
          }
          if (queueId && !queueRoute[3] && request.method === 'PATCH') {
            const body = jsonObject(await readJson(request));
            if (typeof body.text !== 'string') throw Object.assign(new Error('text must be a string'), { statusCode: 400 });
            json(response, 200, { queuedMessage: await bridge.editQueuedMessage(threadId, queueId, body.text, authenticated[0]) });
            return;
          }
          if (queueId && !queueRoute[3] && request.method === 'DELETE') {
            json(response, 200, bridge.cancelQueuedMessage(threadId, queueId, authenticated[0]));
            return;
          }
        }
        const threadRoute = /^\/api\/threads\/([^/]+)(?:\/(messages|interrupt|fork))?$/.exec(url.pathname);
        if (threadRoute) {
          let threadId: string;
          try { threadId = decodeURIComponent(threadRoute[1]!); }
          catch { throw Object.assign(new Error('Invalid thread id'), { statusCode: 400 }); }
          if (!threadRoute[2] && request.method === 'GET') { json(response, 200, await bridge.getThread(threadId, permissionModeQuery(url), url.searchParams.get('refresh') === '1')); return; }
          if (!threadRoute[2] && request.method === 'PATCH') {
            const body = jsonObject(await readJson(request));
            json(response, 200, await bridge.renameThread(threadId, body.title)); return;
          }
          if (!threadRoute[2] && request.method === 'DELETE') { json(response, 200, await bridge.deleteThread(threadId)); return; }
          if (threadRoute[2] === 'fork' && request.method === 'POST') {
            const body = jsonObject(await readJson(request));
            json(response, 201, await bridge.forkThread(threadId, permissionModeField(body))); return;
          }
          if (threadRoute[2] === 'messages' && request.method === 'POST') {
            const body = jsonObject(await readJson(request));
            const text = body.text;
            if (typeof text !== 'string') throw Object.assign(new Error('text must be a string'), { statusCode: 400 });
            const mode = permissionModeField(body);
            const selection = composerSelection(body);
            const attachmentIds = Object.hasOwn(body, 'attachmentIds') ? body.attachmentIds : [];
            validateComposerText(text, Array.isArray(attachmentIds) && attachmentIds.length > 0);
            const selected = attachmentStore.reserve(authenticated[0], attachmentIds);
            const hasAttachments = selected.length > 0;
            if (hasAttachments && activeAttachmentSends >= MAX_CONCURRENT_ATTACHMENT_SENDS) {
              await attachmentStore.release(authenticated[0], selected.map((attachment) => attachment.id));
              throw Object.assign(new Error('Too many attachment sends are already in progress'), { statusCode: 429 });
            }
            if (hasAttachments) activeAttachmentSends += 1;
            try {
              if (selection.model !== undefined) await bridge.validateComposerSelection({ model: selection.model });
              const result = await bridge.sendMessage(threadId, text, mode, selected, selection);
              await attachmentStore.commit(authenticated[0], selected.map((attachment) => attachment.id));
              json(response, 202, result);
            } catch (error) {
              await attachmentStore.release(authenticated[0], selected.map((attachment) => attachment.id));
              throw error;
            } finally {
              if (hasAttachments) {
                activeAttachmentSends -= 1;
                bridge.resumeQueuedMessages();
              }
            }
            return;
          }
          if (threadRoute[2] === 'interrupt' && request.method === 'POST') {
            const body = await readJson(request);
            const turnId = body && typeof body === 'object' ? (body as Record<string, unknown>).turnId : undefined;
            if (typeof turnId !== 'string') throw Object.assign(new Error('turnId must be a string'), { statusCode: 400 });
            json(response, 200, await bridge.interrupt(threadId, turnId)); return;
          }
        }
        const approvalRoute = /^\/api\/approvals\/([^/]+)$/.exec(url.pathname);
        if (approvalRoute && request.method === 'POST') {
          let approvalId: string;
          try { approvalId = decodeURIComponent(approvalRoute[1]!); }
          catch { throw Object.assign(new Error('Invalid approval id'), { statusCode: 400 }); }
          const body = await readJson(request);
          const decision = body && typeof body === 'object' ? (body as Record<string, unknown>).decision : undefined;
          if (decision !== 'accept' && decision !== 'decline') throw Object.assign(new Error('decision must be accept or decline'), { statusCode: 400 });
          json(response, 200, bridge.decideApproval(approvalId, decision)); return;
        }
        json(response, 404, { error: 'Not found' }); return;
      }
      await serveStatic(request, response, config);
    })().catch((error: unknown) => {
      if (response.headersSent) { response.destroy(); return; }
      const result = publicError(error, config.authToken);
      json(response, result.status, { error: result.error });
    });
  });

  const heartbeat = setInterval(() => {
    prune();
    void attachmentStore.prune();
    terminals.heartbeat();
    for (const subscriber of subscribers) {
      if (!sessions.has(subscriber.sessionId)) closeSubscriber(subscriber);
      else {
        subscriber.outbox.heartbeat();
        if (subscriber.outbox.isClosed) closeSubscriber(subscriber, false);
      }
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  return {
    server, bridge,
    async close() {
      clearInterval(heartbeat);
      terminals.closeAll();
      bridge.off('event', onBridgeEvent);
      bridge.off('queue-settled', onQueueSettled);
      for (const subscriber of [...subscribers]) closeSubscriber(subscriber);
      await attachmentStore.close();
      await bridge.disconnect();
      if (server.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

