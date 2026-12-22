import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { after, test } from 'node:test';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ChatMessage } from '../shared/protocol.js';

const FIXTURE_PATH = realpathSync(path.resolve('test/fixtures/e2e-codex.mjs'));
const STARTUP_TIMEOUT_MS = 8_000;
const EVENT_TIMEOUT_MS = 5_000;

type ServerEvent = {
  type: 'status' | 'thread' | 'error';
  threadId?: string;
  status?: { state: string };
  thread?: {
    activeTurnId: string | null;
    approvals: Array<{ id: string; kind: string; command?: string }>;
    messages: ChatMessage[];
    [key: string]: unknown;
  };
};

let serverProcess: ChildProcess | undefined;
let eventStreams: EventStream[] = [];

class EventStream {
  private buffer = '';
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();

  constructor(private readonly response: Response, private readonly controller: AbortController) {
    assert.equal(response.status, 200, `SSE request failed: ${response.status}`);
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/i);
    assert.ok(response.body, 'SSE response has a body');
    this.reader = response.body.getReader();
  }

  async next(predicate: (event: ServerEvent) => boolean, timeoutMs = EVENT_TIMEOUT_MS): Promise<ServerEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const frameEnd = this.buffer.indexOf('\n\n');
      if (frameEnd >= 0) {
        const frame = this.buffer.slice(0, frameEnd);
        this.buffer = this.buffer.slice(frameEnd + 2);
        const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        const event = JSON.parse(data) as ServerEvent;
        if (predicate(event)) return event;
        continue;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for an SSE event; buffered=${this.buffer.slice(-500)}`);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const read = this.reader.read();
        const result = await Promise.race([
          read,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              this.controller.abort();
              reject(new Error(`Timed out waiting for an SSE event; buffered=${this.buffer.slice(-500)}`));
            }, remaining);
          }),
        ]);
        if (result.done) throw new Error('SSE stream ended before the expected event');
        this.buffer += this.decoder.decode(result.value, { stream: true });
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    }
  }

  async close(): Promise<void> {
    this.controller.abort();
    await this.reader.cancel().catch(() => undefined);
  }
}

async function availableLoopbackPort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => resolve());
  });
  const address = socket.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => { cleanup(); resolve(false); }, timeoutMs);
    const onExit = () => { cleanup(); resolve(true); };
    const cleanup = () => {
      clearTimeout(timer);
      child.off('exit', onExit);
    };
    child.once('exit', onExit);
  });
}

async function stopServer(): Promise<void> {
  for (const stream of eventStreams.splice(0)) await stream.close();
  const child = serverProcess;
  serverProcess = undefined;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  if (await waitForExit(child, 2_000)) return;
  child.kill('SIGKILL');
  await waitForExit(child, 2_000);
}

after(async () => { await stopServer(); });

test('real HTTP and SSE flow preserves auth, Codex policies, approvals, history, and interrupt state', async (t) => {
  accessSync(FIXTURE_PATH, constants.X_OK);
  assert.ok(path.isAbsolute(FIXTURE_PATH));
  assert.ok((statSync(FIXTURE_PATH).mode & 0o111) !== 0, 'Codex fixture is executable');

  const port = await availableLoopbackPort();
  const token = randomBytes(24).toString('hex');
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverStderr: string[] = [];
  const env = {
    ...process.env,
    TRANSPORT: 'local',
    CODEX_CONNECTION: 'stdio',
    CODEX_APP_SERVER_URL: 'unix://',
    CODEX_BIN: FIXTURE_PATH,
    CODEX_CWD: process.cwd(),
    MAC_LABEL: 'My Mac',
    WEB_AUTH_TOKEN: token,
    ALLOW_SHORT_AUTH_TOKEN: '0',
    HOST: '127.0.0.1',
    PORT: String(port),
    COOKIE_SECURE: '0',
  };

  serverProcess = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  serverProcess.stderr?.setEncoding('utf8');
  serverProcess.stderr?.on('data', (chunk: string) => serverStderr.push(chunk));
  t.after(async () => { await stopServer(); });

  const request = async (pathname: string, options: RequestInit = {}, cookie?: string): Promise<Response> => {
    const headers = new Headers(options.headers);
    if (options.body !== undefined) headers.set('content-type', 'application/json');
    if (cookie) headers.set('cookie', cookie);
    return fetch(new URL(pathname, baseUrl), { ...options, headers });
  };

  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  let ready = false;
  while (Date.now() < deadline) {
    if (serverProcess.exitCode !== null || serverProcess.signalCode !== null) {
      throw new Error(`Server exited before listening (${serverProcess.exitCode ?? serverProcess.signalCode}): ${serverStderr.join('')}`);
    }
    try {
      const response = await request('/api/session');
      if (response.status === 200) { ready = true; break; }
    } catch {
      // The actual server process owns readiness; retry a bounded loopback probe.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(ready, `Server did not become ready on loopback: ${serverStderr.join('')}`);

  const sessionBeforeLogin = await request('/api/session');
  assert.deepEqual(await sessionBeforeLogin.json(), { authenticated: false, requiresToken: true });
  assert.equal((await request('/api/status')).status, 401, 'protected APIs require the login cookie');
  assert.equal((await request('/api/disconnect', { method: 'POST' })).status, 401);

  const invalidLogin = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ token: `${token}-wrong` }),
  });
  assert.equal(invalidLogin.status, 401);
  const login = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ token }),
  });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie') ?? '';
  assert.match(setCookie.toLowerCase(), /httponly/);
  assert.match(setCookie.toLowerCase(), /samesite=strict/);
  const cookie = setCookie.split(';', 1)[0];
  assert.match(cookie, /^mac_chat_session=/);
  assert.deepEqual(await (await request('/api/session', {}, cookie)).json(), { authenticated: true, requiresToken: true });

  const rejectedCsrf = await request('/api/connect', {
    method: 'POST',
    headers: { origin: 'http://evil.invalid' },
  }, cookie);
  assert.equal(rejectedCsrf.status, 403, 'cross-origin mutations are rejected before spawning Codex');
  assert.equal((await (await request('/api/status', {}, cookie)).json() as { state: string }).state, 'disconnected');

  const connectedResponse = await request('/api/connect', { method: 'POST' }, cookie);
  assert.equal(connectedResponse.status, 200, `connect failed: ${JSON.stringify(await connectedResponse.clone().json())}`);
  const connected = await connectedResponse.json() as { state: string; connected: boolean; transport: string };
  assert.deepEqual(connected, {
    state: 'connected', connected: true, transport: 'local', label: 'My Mac', cwd: process.cwd(),
  });

  const createdResponse = await request('/api/threads', {
    method: 'POST', body: JSON.stringify({ cwd: process.cwd() }),
  }, cookie);
  assert.equal(createdResponse.status, 201, `thread create failed: ${JSON.stringify(await createdResponse.clone().json())}`);
  const created = await createdResponse.json() as { id: string; cwd: string; messages: unknown[]; approvals: unknown[]; permissionMode: string };
  assert.equal(created.id, 'thread-e2e-163');
  assert.equal(created.cwd, process.cwd());
  assert.deepEqual(created.messages, []);
  assert.deepEqual(created.approvals, []);
  assert.equal(created.permissionMode, 'full-access', 'omitted thread mode defaults to full access');

  const threadList = await request('/api/threads', {}, cookie);
  assert.equal(threadList.status, 200);
  const listed = await threadList.json() as { threads: Array<{ id: string; cwd: string }>; nextCursor: string | null };
  assert.equal(listed.threads[0]?.id, created.id);
  assert.equal(listed.threads[0]?.cwd, process.cwd());

  const firstController = new AbortController();
  const firstStream = new EventStream(await request('/api/events', { signal: firstController.signal }, cookie), firstController);
  eventStreams.push(firstStream);
  await firstStream.next((event) => event.type === 'status' && event.status?.state === 'connected');

  const fullPrompt = '请检查本地项目';
  const fullMessageResponse = await request(`/api/threads/${encodeURIComponent(created.id)}/messages`, {
    method: 'POST', body: JSON.stringify({ text: fullPrompt }),
  }, cookie);
  assert.equal(fullMessageResponse.status, 202, `default-mode send failed: ${JSON.stringify(await fullMessageResponse.clone().json())}`);
  const fullTurn = await fullMessageResponse.json() as { turnId: string };
  assert.ok(fullTurn.turnId.startsWith('turn-'));
  const fullCompletedEvent = await firstStream.next((event) =>
    event.type === 'thread' && event.threadId === created.id && event.thread?.activeTurnId === null
      && event.thread.messages.some((message) => message.role === 'assistant' && message.text.includes('完全授权')),
  );
  assert.ok(fullCompletedEvent.thread!.messages.some((message) => message.text === fullPrompt));

  const recoveredResponse = await request(`/api/threads/${encodeURIComponent(created.id)}`, {}, cookie);
  assert.equal(recoveredResponse.status, 200, `history retrieval failed: ${JSON.stringify(await recoveredResponse.clone().json())}`);
  const recovered = await recoveredResponse.json() as { messages: Array<{ role: string; text: string; status?: string }>; activeTurnId: string | null; permissionMode: string };
  assert.equal(recovered.activeTurnId, null);
  assert.equal(recovered.permissionMode, 'full-access', 'history refresh preserves the thread mode when the query is omitted');
  assert.ok(recovered.messages.some((message) => message.role === 'assistant' && message.text.includes('完全授权')));
  const recoveredSnapshot = await firstStream.next((event) =>
    event.type === 'thread' && event.threadId === created.id && event.thread?.activeTurnId === null
      && event.thread.messages.some((message) => message.role === 'assistant' && message.text.includes('完全授权')),
  );

  const prompt = '请用中文回答：今天的天气如何？';
  const messageResponse = await request(`/api/threads/${encodeURIComponent(created.id)}/messages`, {
    method: 'POST', body: JSON.stringify({ text: prompt, mode: 'on-request' }),
  }, cookie);
  assert.equal(messageResponse.status, 202, `on-request send failed: ${JSON.stringify(await messageResponse.clone().json())}`);
  const { turnId } = await messageResponse.json() as { turnId: string };

  const pendingApprovalEvent = await firstStream.next((event) =>
    event.type === 'thread' && event.threadId === created.id && (event.thread?.approvals.length ?? 0) > 0,
  );
  const approval = pendingApprovalEvent.thread!.approvals[0]!;
  assert.equal(approval.kind, 'command');
  assert.equal(approval.command, "printf 'fixture approval'");
  assert.equal(pendingApprovalEvent.thread!.activeTurnId, turnId, 'the turn stays pending while approval is open');
  assert.equal(pendingApprovalEvent.thread!.messages.some((message) => message.id === `assistant-${turnId}` && message.role === 'assistant' && message.status === 'completed'), false);

  const accepted = await request(`/api/approvals/${encodeURIComponent(approval.id)}`, {
    method: 'POST', body: JSON.stringify({ decision: 'accept' }),
  }, cookie);
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { ok: true });
  const duplicateApproval = await request(`/api/approvals/${encodeURIComponent(approval.id)}`, {
    method: 'POST', body: JSON.stringify({ decision: 'accept' }),
  }, cookie);
  assert.equal(duplicateApproval.status, 404, 'each approval can be handled only once');

  const completedEvent = await firstStream.next((event) =>
    event.type === 'thread' && event.threadId === created.id && event.thread?.activeTurnId === null
      && event.thread.messages.some((message) => message.id === `assistant-${turnId}` && message.role === 'assistant' && message.status === 'completed'),
  );
  const approvedUserBubbles = completedEvent.thread!.messages.filter((message) => message.role === 'user' && message.text === prompt);
  const activity = completedEvent.thread!.messages.find((message) => message.activityCount === 1);
  assert.ok(activity, 'the completed turn keeps its activity count');
  assert.equal(activity.text, '');
  assert.equal(JSON.stringify(completedEvent.thread!.messages).includes('fixture approval'), false);
  assert.ok(completedEvent.thread!.messages.some((message) => message.role === 'assistant' && message.text.includes('模拟器已收到中文问题')));
  assert.equal(completedEvent.thread!.approvals.length, 0);

  const onRequestHistory = await request(`/api/threads/${encodeURIComponent(created.id)}?mode=on-request`, {}, cookie);
  assert.equal(onRequestHistory.status, 200, `on-request history retrieval failed: ${JSON.stringify(await onRequestHistory.clone().json())}`);
  const history = await onRequestHistory.json() as { permissionMode: string; messages: Array<{ activityCount?: number }> };
  assert.equal(history.permissionMode, 'on-request');
  assert.ok(history.messages.some((message) => message.activityCount === 1));
  assert.equal(JSON.stringify(history.messages).includes('fixture approval'), false);

  const interruptResponse = await request(`/api/threads/${encodeURIComponent(created.id)}/messages`, {
    method: 'POST', body: JSON.stringify({ text: '请停止这个任务', mode: 'full-access' }),
  }, cookie);
  assert.equal(interruptResponse.status, 202, `interrupt scenario send failed: ${JSON.stringify(await interruptResponse.clone().json())}`);
  const interruptTurn = await interruptResponse.json() as { turnId: string };
  const activeEvent = await firstStream.next((event) =>
    event.type === 'thread' && event.threadId === created.id && event.thread?.activeTurnId === interruptTurn.turnId,
  );
  assert.equal(activeEvent.thread!.messages.some((message) => message.text === '请停止这个任务'), true, JSON.stringify(activeEvent.thread!.messages));

  const interrupted = await request(`/api/threads/${encodeURIComponent(created.id)}/interrupt`, {
    method: 'POST', body: JSON.stringify({ turnId: interruptTurn.turnId }),
  }, cookie);
  assert.equal(interrupted.status, 200);
  assert.deepEqual(await interrupted.json(), { ok: true });
  const interruptedEvent = await firstStream.next((event) =>
    event.type === 'thread' && event.threadId === created.id && event.thread?.activeTurnId === null
      && event.thread.messages.some((message) => message.id === `assistant-${interruptTurn.turnId}`),
  );
  const interruptedAssistant = interruptedEvent.thread!.messages.find((message) => message.id === `assistant-${interruptTurn.turnId}`);
  const interruptedAssistantCompleted = interruptedAssistant?.status === 'completed';
  const interruptedAssistantText = interruptedAssistant?.text ?? null;

  await firstStream.close();
  eventStreams = eventStreams.filter((stream) => stream !== firstStream);
  const disconnectResponse = await request('/api/disconnect', { method: 'POST' }, cookie);
  assert.equal(disconnectResponse.status, 200);
  assert.equal((await disconnectResponse.json() as { state: string }).state, 'disconnected');

  assert.deepEqual({
    interruptedAssistantStatus: interruptedAssistant?.status,
    interruptedAssistantWasMarkedCompleted: interruptedAssistantCompleted,
    interruptedAssistantText,
    approvedUserBubbleCount: approvedUserBubbles.length,
    recoveredFullUserBubbleCount: recovered.messages.filter((message) => message.role === 'user' && message.text === fullPrompt).length,
    reconnectedFullSnapshotUserBubbleCount: recoveredSnapshot.thread!.messages.filter((message) => message.role === 'user' && message.text === fullPrompt).length,
  }, {
    interruptedAssistantStatus: 'interrupted',
    interruptedAssistantWasMarkedCompleted: false,
    interruptedAssistantText: '',
    approvedUserBubbleCount: 1,
    recoveredFullUserBubbleCount: 1,
    reconnectedFullSnapshotUserBubbleCount: 1,
  }, 'final state must preserve interruption semantics and one user bubble across live/history snapshots');
});
