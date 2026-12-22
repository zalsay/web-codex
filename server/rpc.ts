import { EventEmitter } from 'node:events';
import { PassThrough, Writable, type Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import net from 'node:net';
import WebSocket from 'ws';
import { resolveSharedCodexSocketPath } from './shared-daemon-discovery.js';
import type { ServerConfig } from './config.js';

export type RpcMessage = Record<string, unknown>;
export type RpcHandler = (message: RpcMessage) => unknown | Promise<unknown>;
export const NO_RPC_RESPONSE = Symbol('NO_RPC_RESPONSE');
export const SUPPRESS_RPC_RESPONSE = NO_RPC_RESPONSE;

export class RpcError extends Error {
  constructor(message: string, readonly code?: number, readonly data?: unknown) {
    super(message);
    this.name = 'RpcError';
  }
}

export type RpcTransportFailureKind = 'disconnected' | 'transport' | 'invalid-data' | 'invalid-envelope' | 'oversized' | 'handler';

export class RpcTransportError extends Error {
  constructor(readonly kind: RpcTransportFailureKind) {
    super(kind === 'disconnected' ? 'Codex app-server disconnected'
      : kind === 'invalid-data' ? 'Codex app-server sent invalid JSON-RPC data'
        : kind === 'invalid-envelope' ? 'Codex app-server sent an invalid JSON-RPC envelope'
          : kind === 'oversized' ? 'Codex app-server sent an oversized JSON-RPC message'
            : kind === 'handler' ? 'Codex app-server message handler failed'
              : 'Codex app-server transport failed');
    this.name = 'RpcTransportError';
  }
}

export class ProcessSpawnError extends Error {
  constructor(readonly code?: string) {
    super('Configured Codex/SSH process could not start');
    this.name = 'ProcessSpawnError';
  }
}

export class ProcessExitError extends Error {
  constructor(readonly code: number | null, readonly signal: NodeJS.Signals | null) {
    super('Configured Codex/SSH process exited');
    this.name = 'ProcessExitError';
  }
}

export class InitializationError extends Error {
  constructor(readonly stage: 'initialize' | 'account/read', readonly failure?: unknown) {
    super('Codex app-server initialization failed');
    this.name = 'InitializationError';
  }
}

export class JsonRpcPeer extends EventEmitter {
  private nextId = 0;
  private buffer = '';
  private readonly pending = new Map<string | number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  private closed = false;
  private endTimer?: NodeJS.Timeout;
  get isClosed(): boolean { return this.closed; }
  private readonly onData = (chunk: Buffer | string) => this.consume(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
  // ChildProcess emits its `close` event after its stdio streams close. Defer
  // EOF handling one turn so the bridge can retain the controlled exit code.
  private readonly onEnd = () => {
    this.endTimer ??= setTimeout(() => this.close(new RpcTransportError('disconnected')), 0);
    this.endTimer.unref?.();
  };
  private readonly onError = () => this.close(new RpcTransportError('transport'));

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly requestHandler?: RpcHandler,
    private readonly timeoutMs = 30_000,
    private readonly maxLineBytes = 4 * 1024 * 1024,
  ) {
    super();
    // Readable's StringDecoder preserves multi-byte UTF-8 characters split across chunks.
    input.setEncoding('utf8');
    input.on('data', this.onData);
    input.once('end', this.onEnd);
    input.once('close', this.onEnd);
    input.on('error', this.onError);
    output.on('error', this.onError);
  }

  request<T = unknown>(method: string, params: unknown = {}, timeoutMs = this.timeoutMs, maxRequestBytes?: number): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Codex app-server is disconnected'));
    if (this.pending.size >= 1024) return Promise.reject(new Error('Too many pending Codex app-server requests'));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      try { this.write({ id, method, params }, maxRequestBytes); }
      catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error('Unable to write JSON-RPC request'));
      }
    });
  }

  notify(method: string, params: unknown = {}): void {
    if (this.closed) throw new Error('Codex app-server is disconnected');
    this.write({ method, params });
  }

  respond(id: string | number, result: unknown): void {
    if (!this.closed) this.write({ id, result });
  }

  respondError(id: string | number, code: number, message: string): void {
    if (!this.closed) this.write({ id, error: { code, message } });
  }

  close(reason = new Error('Codex app-server disconnected')): void {
    if (this.closed) return;
    this.closed = true;
    if (this.endTimer) clearTimeout(this.endTimer);
    this.input.off('data', this.onData);
    this.input.off('end', this.onEnd);
    this.input.off('close', this.onEnd);
    // Keep error listeners on child stdio until the streams themselves close;
    // child.kill() can race with a late EPIPE after protocol teardown.
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
    this.pending.clear();
    this.emit('close', reason);
  }

  private write(message: RpcMessage, maxLineBytes = this.maxLineBytes): void {
    const text = `${JSON.stringify(message)}\n`;
    if (Buffer.byteLength(text) > maxLineBytes) throw new Error('JSON-RPC message is too large');
    this.output.write(text);
  }

  private consume(chunk: string): void {
    if (this.closed) return;
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer) > this.maxLineBytes && !this.buffer.includes('\n')) {
      this.close(new RpcTransportError('oversized'));
      return;
    }
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      if (Buffer.byteLength(line) > this.maxLineBytes) {
        this.close(new RpcTransportError('oversized'));
        return;
      }
      let message: RpcMessage;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected a JSON object');
        message = parsed as RpcMessage;
      } catch {
        this.close(new RpcTransportError('invalid-data'));
        return;
      }
      // Codex app-server deliberately omits the JSON-RPC version on the wire.
      if ((message.jsonrpc !== undefined && message.jsonrpc !== '2.0')
        || (message.id !== undefined && typeof message.id !== 'string' && typeof message.id !== 'number')
        || (message.method !== undefined && typeof message.method !== 'string')
        || (message.id === undefined && message.method === undefined)) {
        this.close(new RpcTransportError('invalid-envelope'));
        return;
      }
      void this.handle(message).catch(() => this.close(new RpcTransportError('handler')));
    }
    if (Buffer.byteLength(this.buffer) > this.maxLineBytes) this.close(new RpcTransportError('oversized'));
  }

  private async handle(message: RpcMessage): Promise<void> {
    const id = message.id;
    if (id !== undefined && typeof message.method === 'string') {
      if (!this.requestHandler) {
        this.respondError(id as string | number, -32601, 'Unsupported request');
        return;
      }
      try {
        const result = await this.requestHandler(message);
        if (result === NO_RPC_RESPONSE) return;
        this.respond(id as string | number, result ?? {});
      } catch (error) {
        const safeMessage = error instanceof Error ? error.message : 'Request failed';
        this.respondError(id as string | number, -32000, safeMessage.slice(0, 400));
      }
      return;
    }
    if (id !== undefined) {
      const pending = this.pending.get(id as string | number);
      if (!pending) return;
      this.pending.delete(id as string | number);
      clearTimeout(pending.timer);
      if (message.error && typeof message.error === 'object') {
        const rpcError = message.error as { code?: number; message?: string; data?: unknown };
        pending.reject(new RpcError(rpcError.message ?? 'Codex request failed', rpcError.code, rpcError.data));
      } else pending.resolve(message.result);
      return;
    }
    if (typeof message.method === 'string') {
      try { this.emit('notification', message.method, message.params); }
      catch { this.close(new RpcTransportError('handler')); }
    }
  }
}

export interface ChildLike {
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable;
  once(event: 'error' | 'close' | 'exit', listener: (...args: any[]) => void): this;
  kill(signal?: NodeJS.Signals): boolean;
  shared?: boolean;
}

export type SharedCodexConnectionFailureKind = 'unavailable' | 'transport';

export class SharedCodexConnectionError extends Error {
  constructor(readonly kind: SharedCodexConnectionFailureKind) {
    super(kind === 'unavailable' ? 'Shared Codex app-server is unavailable' : 'Shared Codex app-server connection failed');
    this.name = 'SharedCodexConnectionError';
  }
}

export type CodexLaunchConfig = Pick<ServerConfig,
  'transport' | 'host' | 'sshPort' | 'sshUser' | 'identityFile' | 'codexBin' | 'cwd' |
  'codexConnection' | 'codexAppServerUrl'>;

export type ChildFactory = (config: CodexLaunchConfig) => ChildLike;

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function buildSshArgs(config: { host: string; sshPort: number; sshUser?: string; identityFile?: string; codexBin: string; cwd: string }): string[] {
  if (!/^[A-Za-z0-9_.:-]+$/.test(config.host) || config.host.startsWith('-')) throw new Error('SSH_HOST is invalid');
  const target = config.sshUser ? `${config.sshUser}@${config.host}` : config.host;
  const remote = `cd -- ${shellQuote(config.cwd)} && exec ${shellQuote(config.codexBin)} app-server --listen stdio://`;
  const args = [
    '-T', '-p', String(config.sshPort), '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
  ];
  if (config.identityFile) args.push('-i', config.identityFile);
  args.push(target, `/bin/zsh -lc ${shellQuote(remote)}`);
  return args;
}

export function spawnCodex(config: CodexLaunchConfig, spawnImpl: typeof nodeSpawn = nodeSpawn): ChildLike {
  const args = config.transport === 'local'
    ? ['app-server', '--listen', 'stdio://']
    : buildSshArgs(config);
  const executable = config.transport === 'local' ? config.codexBin : '/usr/bin/ssh';
  // Keep Codex provider/auth settings, but never leak the web auth secret to a child process.
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WEB_AUTH_TOKEN|ALLOW_SHORT_AUTH_TOKEN|COOKIE_SECURE|PORT|HOST)$/.test(key)));
  const options = config.transport === 'local'
    ? { cwd: config.cwd, shell: false as const, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'] }
    : { shell: false as const, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'] };
  return spawnImpl(executable, args, options) as ChildLike;
}

export const MAX_SHARED_APP_SERVER_FRAME_BYTES = 24 * 1024 * 1024;
export const MAX_SHARED_APP_SERVER_OUTBOUND_QUEUE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_SHARED_APP_SERVER_CONNECT_TIMEOUT_MS = 5_000;

export type SharedCodexTransportOptions = {
  connectTimeoutMs?: number;
  maxFrameBytes?: number;
  maxOutboundQueueBytes?: number;
  discoveryEnv?: NodeJS.ProcessEnv;
};

type OutboundFrame = { text: string; bytes: number; finish(error?: Error | null): void; settled: boolean };

const validateJsonRpcEnvelope = (value: unknown): value is RpcMessage => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const message = value as RpcMessage;
  return (message.jsonrpc === undefined || message.jsonrpc === '2.0')
    && (message.id === undefined || typeof message.id === 'string' || typeof message.id === 'number')
    && (message.method === undefined || typeof message.method === 'string')
    && (message.id !== undefined || typeof message.method === 'string');
};

class BoundedWebSocketInput extends Writable {
  private outstandingBytes = 0;

  constructor(
    private readonly maxFrameBytes: number,
    private readonly maxQueueBytes: number,
    private readonly sendFrame: (text: string, done: (error?: Error | null) => void) => void,
    private readonly fail: (error: RpcTransportError) => void,
  ) {
    super({ highWaterMark: 64 * 1024 });
  }

  override write(
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean {
    const encoding = typeof encodingOrCallback === 'string' ? encodingOrCallback : undefined;
    const userCallback = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
    const bytes = typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : chunk.byteLength;
    if (bytes > this.maxFrameBytes || this.outstandingBytes + bytes > this.maxQueueBytes) {
      const error = new RpcTransportError('oversized');
      this.fail(error);
      throw new Error('Shared Codex app-server outbound queue exceeded its safety limit');
    }

    this.outstandingBytes += bytes;
    const finish = (error?: Error | null) => {
      this.outstandingBytes = Math.max(0, this.outstandingBytes - bytes);
      userCallback?.(error);
    };
    if (encodingOrCallback && typeof encodingOrCallback !== 'string') return super.write(chunk, finish);
    if (encoding) return super.write(chunk, encoding, finish);
    return super.write(chunk, finish);
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(chunk); }
    catch {
      const error = new RpcTransportError('invalid-data');
      this.fail(error);
      callback(error);
      return;
    }
    const lineBytes = Buffer.byteLength(text);
    if (!text.endsWith('\n') || text.indexOf('\n') !== text.length - 1 || lineBytes > this.maxFrameBytes) {
      const error = new RpcTransportError(lineBytes > this.maxFrameBytes ? 'oversized' : 'invalid-data');
      this.fail(error);
      callback(error);
      return;
    }
    const line = text.slice(0, -1);
    let parsed: unknown;
    try { parsed = JSON.parse(line); }
    catch {
      const error = new RpcTransportError('invalid-data');
      this.fail(error);
      callback(error);
      return;
    }
    if (!validateJsonRpcEnvelope(parsed)) {
      const error = new RpcTransportError('invalid-envelope');
      this.fail(error);
      callback(error);
      return;
    }
    this.sendFrame(line, callback);
  }
}

class SharedCodexWebSocketChild extends EventEmitter implements ChildLike {
  readonly shared = true;
  readonly stdout = new PassThrough({ highWaterMark: 64 * 1024 });
  readonly stderr = new PassThrough();
  readonly stdin: BoundedWebSocketInput;
  private readonly pendingFrames: OutboundFrame[] = [];
  private readonly activeFrames = new Set<OutboundFrame>();
  private socket?: WebSocket;
  private connectTimer: NodeJS.Timeout;
  private ended = false;
  private opened = false;
  private readonly maxFrameBytes: number;
  private readonly maxQueueBytes: number;

  constructor(appServerUrl: string, options: SharedCodexTransportOptions) {
    super();
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_SHARED_APP_SERVER_FRAME_BYTES;
    this.maxQueueBytes = options.maxOutboundQueueBytes ?? MAX_SHARED_APP_SERVER_OUTBOUND_QUEUE_BYTES;
    this.stdin = new BoundedWebSocketInput(
      this.maxFrameBytes,
      this.maxQueueBytes,
      (text, done) => this.queueFrame(text, done),
      (error) => this.finish(error),
    );
    this.connectTimer = setTimeout(() => this.finish(new SharedCodexConnectionError('unavailable')), options.connectTimeoutMs ?? DEFAULT_SHARED_APP_SERVER_CONNECT_TIMEOUT_MS);
    this.connectTimer.unref?.();
    void resolveSharedCodexSocketPath(appServerUrl, options.discoveryEnv).then((socketPath) => {
      if (this.ended) return;
      const socket = new WebSocket('ws://localhost/', {
        createConnection: () => net.createConnection({ path: socketPath }),
        handshakeTimeout: options.connectTimeoutMs ?? DEFAULT_SHARED_APP_SERVER_CONNECT_TIMEOUT_MS,
        maxPayload: this.maxFrameBytes,
        maxFragments: 256,
        maxBufferedChunks: 1024,
        perMessageDeflate: false,
        skipUTF8Validation: false,
      });
      this.socket = socket;
      socket.on('open', () => {
        if (this.ended) return;
        this.opened = true;
        clearTimeout(this.connectTimer);
        this.flushFrames();
      });
      socket.on('message', (data, isBinary) => this.receiveFrame(data, isBinary));
      socket.on('error', (error) => {
        if (/max payload size exceeded/i.test(error.message)) this.finish(new RpcTransportError('oversized'));
        else if (/invalid utf-?8/i.test(error.message)) this.finish(new RpcTransportError('invalid-data'));
        else this.finish(new SharedCodexConnectionError(this.opened ? 'transport' : 'unavailable'));
      });
      socket.on('close', (code) => {
        if (this.ended) return;
        if (code === 1009) this.finish(new RpcTransportError('oversized'));
        else if (code === 1007) this.finish(new RpcTransportError('invalid-data'));
        else if (code === 1002) this.finish(new RpcTransportError('invalid-envelope'));
        else this.finish(new RpcTransportError('disconnected'));
      });
    }).catch(() => this.finish(new SharedCodexConnectionError('unavailable')));
  }

  kill(_signal?: NodeJS.Signals): boolean {
    if (this.ended) return false;
    this.ended = true;
    clearTimeout(this.connectTimer);
    this.settleFrames(new RpcTransportError('disconnected'));
    this.stdin.end();
    this.stdout.end();
    this.stderr.end();
    const socket = this.socket;
    // This socket belongs only to this client. Do not wait for a shared daemon
    // to complete a close handshake before allowing the app to shut down.
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
    this.emit('close', null, null);
    return true;
  }

  private queueFrame(text: string, done: (error?: Error | null) => void): void {
    if (this.ended) { done(new RpcTransportError('disconnected')); return; }
    const bytes = Buffer.byteLength(text);
    if (bytes > this.maxFrameBytes) {
      const error = new RpcTransportError('oversized');
      done(error);
      this.finish(error);
      return;
    }
    const frame: OutboundFrame = {
      text, bytes, settled: false,
      finish: (error) => {
        if (frame.settled) return;
        frame.settled = true;
        this.activeFrames.delete(frame);
        done(error);
      },
    };
    this.pendingFrames.push(frame);
    this.flushFrames();
  }

  private flushFrames(): void {
    const socket = this.socket;
    if (this.ended || !socket || socket.readyState !== WebSocket.OPEN) return;
    while (this.pendingFrames.length > 0) {
      const frame = this.pendingFrames[0]!;
      if (socket.bufferedAmount + frame.bytes > this.maxQueueBytes) return;
      this.pendingFrames.shift();
      this.activeFrames.add(frame);
      socket.send(frame.text, { binary: false, compress: false }, (error) => {
        if (error) {
          frame.finish(new RpcTransportError('transport'));
          this.finish(new RpcTransportError('transport'));
          return;
        }
        frame.finish();
        this.flushFrames();
      });
    }
  }

  private receiveFrame(data: WebSocket.RawData, isBinary: boolean): void {
    if (this.ended) return;
    if (isBinary) { this.finish(new RpcTransportError('invalid-data')); return; }
    const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
    if (buffer.byteLength > this.maxFrameBytes) { this.finish(new RpcTransportError('oversized')); return; }
    let text: string;
    let parsed: unknown;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      parsed = JSON.parse(text);
    } catch { this.finish(new RpcTransportError('invalid-data')); return; }
    if (!validateJsonRpcEnvelope(parsed)) { this.finish(new RpcTransportError('invalid-envelope')); return; }
    const line = `${JSON.stringify(parsed)}\n`;
    const bytes = Buffer.byteLength(line);
    if (this.stdout.writableLength + bytes > this.maxQueueBytes) { this.finish(new RpcTransportError('oversized')); return; }
    this.stdout.write(line);
  }

  private settleFrames(error: Error): void {
    for (const frame of [...this.pendingFrames, ...this.activeFrames]) frame.finish(error);
    this.pendingFrames.length = 0;
    this.activeFrames.clear();
  }

  private finish(error: Error): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.connectTimer);
    this.settleFrames(error);
    const socket = this.socket;
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
    this.stdin.destroy();
    this.stdout.end();
    this.stderr.end();
    this.emit('error', error);
    this.emit('close', null, null);
  }
}

export function connectCodex(config: CodexLaunchConfig, options: SharedCodexTransportOptions = {}): ChildLike {
  const connection = config.codexConnection ?? (config.transport === 'local' ? 'shared' : 'stdio');
  if (connection === 'stdio') return spawnCodex(config);
  if (config.transport !== 'local') throw new Error('CODEX_CONNECTION=shared requires TRANSPORT=local');
  return new SharedCodexWebSocketChild(config.codexAppServerUrl ?? 'unix://', options);
}

export function newRequestId(): string { return randomUUID(); }

