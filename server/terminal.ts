import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import * as pty from 'node-pty';

type Output = { sequence: number; text: string };
type TerminalSession = {
  id: string;
  owner: string;
  process: pty.IPty;
  output: Output[];
  outputBytes: number;
  sequence: number;
  exited: boolean;
  exitCode?: number;
  response?: ServerResponse;
  expiry: NodeJS.Timeout;
  detachedTimer?: NodeJS.Timeout;
};

const MAX_TERMINALS_PER_SESSION = 5;
const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_INPUT_BYTES = 32 * 1024;

export class TerminalManager {
  private readonly terminals = new Map<string, TerminalSession>();

  create(owner: string, cwd: string, expiresAt: number, cols: number, rows: number): string {
    if ([...this.terminals.values()].filter((terminal) => terminal.owner === owner).length >= MAX_TERMINALS_PER_SESSION) {
      throw Object.assign(new Error('终端数量已达到上限。'), { statusCode: 429 });
    }
    this.validateSize(cols, rows);
    const shell = process.env.SHELL || '/bin/bash';
    const env: Record<string, string> = { TERM: 'xterm-256color', COLORTERM: 'truecolor' };
    for (const key of ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SHELL', 'TMPDIR']) {
      if (process.env[key]) env[key] = process.env[key]!;
    }
    const processHandle = pty.spawn(shell, ['-i'], { name: 'xterm-256color', cwd, cols, rows, env });
    const id = randomBytes(24).toString('base64url');
    const expiry = setTimeout(() => this.destroy(id), Math.max(1, expiresAt - Date.now()));
    expiry.unref();
    const terminal: TerminalSession = {
      id, owner, process: processHandle, output: [], outputBytes: 0, sequence: 0, exited: false, expiry,
    };
    this.terminals.set(id, terminal);
    this.scheduleDetachedCleanup(terminal);
    processHandle.onData((text) => {
      const characters = Array.from(text);
      for (let offset = 0; offset < characters.length; offset += 16_384) {
        const chunk = { sequence: ++terminal.sequence, text: characters.slice(offset, offset + 16_384).join('') };
        terminal.output.push(chunk);
        terminal.outputBytes += Buffer.byteLength(chunk.text);
        while (terminal.outputBytes > MAX_OUTPUT_BYTES && terminal.output.length > 1) {
          terminal.outputBytes -= Buffer.byteLength(terminal.output.shift()!.text);
        }
        this.write(terminal, chunk);
      }
    });
    processHandle.onExit(({ exitCode }) => {
      terminal.exited = true;
      terminal.exitCode = exitCode;
      if (terminal.response) {
        terminal.response.write(`event: exit\ndata: ${JSON.stringify({ exitCode })}\n\n`);
        terminal.response.end();
        terminal.response = undefined;
      }
      this.scheduleDetachedCleanup(terminal);
    });
    return id;
  }

  attach(owner: string, id: string, response: ServerResponse, lastEventId?: string): void {
    const terminal = this.get(owner, id);
    clearTimeout(terminal.detachedTimer);
    terminal.detachedTimer = undefined;
    const previous = terminal.response;
    terminal.response = response;
    previous?.end();
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();
    const last = lastEventId && /^\d+$/.test(lastEventId) ? Number(lastEventId) : 0;
    if (last > 0 && terminal.output[0] && terminal.output[0].sequence > last + 1) {
      response.write('event: gap\ndata: {}\n\n');
    }
    for (const chunk of terminal.output) {
      if (chunk.sequence > last) this.write(terminal, chunk);
      if (!terminal.response) break;
    }
    if (terminal.exited && terminal.response) {
      response.write(`event: exit\ndata: ${JSON.stringify({ exitCode: terminal.exitCode })}\n\n`);
      response.end();
      terminal.response = undefined;
      this.scheduleDetachedCleanup(terminal);
    }
    response.on('close', () => {
      if (terminal.response === response) {
        terminal.response = undefined;
        this.scheduleDetachedCleanup(terminal);
      }
    });
  }

  input(owner: string, id: string, text: unknown): void {
    const terminal = this.get(owner, id);
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_INPUT_BYTES) {
      throw Object.assign(new Error('终端输入无效或过长。'), { statusCode: 400 });
    }
    if (terminal.exited) throw Object.assign(new Error('终端已经退出。'), { statusCode: 409 });
    terminal.process.write(text);
  }

  resize(owner: string, id: string, cols: number, rows: number): void {
    this.validateSize(cols, rows);
    const terminal = this.get(owner, id);
    if (!terminal.exited) terminal.process.resize(cols, rows);
  }

  close(owner: string, id: string): void {
    this.get(owner, id);
    this.destroy(id);
  }

  closeOwner(owner: string): void {
    for (const terminal of this.terminals.values()) if (terminal.owner === owner) this.destroy(terminal.id);
  }

  closeAll(): void {
    for (const id of this.terminals.keys()) this.destroy(id);
  }

  heartbeat(): void {
    for (const terminal of this.terminals.values()) {
      if (terminal.response && !terminal.response.write(': heartbeat\n\n')) {
        terminal.response.destroy();
        terminal.response = undefined;
        this.scheduleDetachedCleanup(terminal);
      }
    }
  }

  private get(owner: string, id: string): TerminalSession {
    const terminal = this.terminals.get(id);
    if (!terminal || terminal.owner !== owner) throw Object.assign(new Error('终端不存在。'), { statusCode: 404 });
    return terminal;
  }

  private validateSize(cols: number, rows: number): void {
    if (!Number.isInteger(cols) || cols < 2 || cols > 500 || !Number.isInteger(rows) || rows < 2 || rows > 300) {
      throw Object.assign(new Error('终端尺寸无效。'), { statusCode: 400 });
    }
  }

  private scheduleDetachedCleanup(terminal: TerminalSession): void {
    clearTimeout(terminal.detachedTimer);
    if (!this.terminals.has(terminal.id)) return;
    terminal.detachedTimer = setTimeout(() => this.destroy(terminal.id), 60_000);
    terminal.detachedTimer.unref();
  }

  private write(terminal: TerminalSession, chunk: Output): void {
    if (!terminal.response) return;
    if (!terminal.response.write(`id: ${chunk.sequence}\ndata: ${JSON.stringify(chunk.text)}\n\n`)) {
      terminal.response.destroy();
      terminal.response = undefined;
      this.scheduleDetachedCleanup(terminal);
    }
  }

  private destroy(id: string): void {
    const terminal = this.terminals.get(id);
    if (!terminal) return;
    this.terminals.delete(id);
    clearTimeout(terminal.expiry);
    clearTimeout(terminal.detachedTimer);
    terminal.response?.end();
    if (!terminal.exited) terminal.process.kill();
  }
}
