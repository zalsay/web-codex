import type { ServerEvent } from '../shared/protocol.js';

const MAX_SSE_EVENT_BYTES = 2_000_000;
export const MAX_SSE_PENDING_BYTES = 4_000_000;
export const MAX_SSE_PENDING_EVENTS = 32;
const MAX_SSE_PENDING_FRAMES = MAX_SSE_PENDING_EVENTS + 1;

const OVERSIZED_MESSAGE = 'Web 显示数据超过安全上限，请在 Mac 的 Codex 查看完整会话。';
const RESYNC_ERROR_LIMIT = 4;
const RESYNC_ERROR_CHARS = 512;
const RESYNC_DELETED_THREAD_LIMIT = 64;

type WritableResponse = {
  write(chunk: string): boolean;
  end(chunk?: string): unknown;
};

type PendingFrame = { frame: string; bytes: number; key?: string; control?: boolean; error?: string; deletedThreadId?: string };

/** A bounded per-client SSE queue. A false write result still means the frame was accepted. */
export class SseOutbox {
  private blocked = false;
  private pending: PendingFrame[] = [];
  private pendingBytes = 0;
  private closed = false;
  private resyncRequired = false;
  private droppedEvents = 0;
  private droppedErrors = 0;
  private recentErrors: string[] = [];
  private deletedThreadIds: string[] = [];
  private deletedThreadIdsIncomplete = false;

  constructor(private readonly response: WritableResponse) {}

  get isClosed(): boolean { return this.closed; }
  get pendingEventCount(): number { return this.pending.filter((entry) => !entry.control).length; }
  get pendingFrameCount(): number { return this.pending.length; }
  get pendingByteCount(): number { return this.pendingBytes; }

  push(event: ServerEvent): void {
    if (this.closed) return;
    let payload: string;
    try { payload = JSON.stringify(event); }
    catch { this.fail(); return; }
    if (Buffer.byteLength(payload) > MAX_SSE_EVENT_BYTES) { this.fail(OVERSIZED_MESSAGE); return; }

    const frame = `data: ${payload}\n\n`;
    const key = event.type === 'thread' || event.type === 'thread-deleted' ? `thread:${event.threadId}`
      : event.type === 'thread-title' ? `title:${event.threadId}`
      : event.type === 'status' ? 'status' : undefined;
    if (!this.blocked && this.pending.length === 0) {
      this.write(frame);
      return;
    }

    // Keep the newest value and its real event order. A queued delete and a
    // queued snapshot for the same id supersede one another just like status.
    if (this.resyncRequired) this.removeControlFrame();
    if (key) this.removeByKey(key);
    const queued: PendingFrame = {
      frame,
      bytes: Buffer.byteLength(frame),
      ...(key ? { key } : {}),
      ...(event.type === 'error' ? { error: event.message } : {}),
      ...(event.type === 'thread-deleted' ? { deletedThreadId: event.threadId } : {}),
    };
    this.pending.push(queued);
    this.pendingBytes += queued.bytes;

    if (this.resyncRequired || this.exceedsLimits()) this.requireResync();
  }

  heartbeat(): void {
    if (this.closed || this.blocked || this.pending.length) return;
    this.write(': heartbeat\n\n');
  }

  drain(): void {
    if (this.closed) return;
    this.blocked = false;
    while (!this.closed && this.pending.length) {
      const [next] = this.pending.splice(0, 1);
      if (!next) break;
      this.pendingBytes -= next.bytes;
      if (next.control) {
        this.resyncRequired = false;
        this.droppedEvents = 0;
        this.droppedErrors = 0;
        this.recentErrors = [];
        this.deletedThreadIds = [];
        this.deletedThreadIdsIncomplete = false;
      }
      this.write(next.frame);
      if (this.blocked) break;
    }
  }

  close(): void {
    this.closed = true;
    this.blocked = false;
    this.pending = [];
    this.pendingBytes = 0;
    this.resyncRequired = false;
  }

  private exceedsLimits(): boolean {
    return this.pending.filter((entry) => !entry.control).length > MAX_SSE_PENDING_EVENTS
      || this.pendingBytes > MAX_SSE_PENDING_BYTES;
  }

  private removeByKey(key: string): void {
    const previousIndex = this.pending.findIndex((entry) => entry.key === key);
    if (previousIndex < 0) return;
    const [previous] = this.pending.splice(previousIndex, 1);
    if (previous) this.pendingBytes -= previous.bytes;
  }

  private removeControlFrame(): void {
    const index = this.pending.findIndex((entry) => entry.control);
    if (index < 0) return;
    const [previous] = this.pending.splice(index, 1);
    if (previous) this.pendingBytes -= previous.bytes;
  }

  private requireResync(): void {
    this.resyncRequired = true;
    // The control frame has one extra, fixed slot so all 32 latest business
    // events can still be retained without exceeding the 32-event contract.
    const frameFor = (): string => `data: ${JSON.stringify({
      type: 'resync', scope: 'all', droppedEvents: this.droppedEvents,
      ...(this.droppedErrors ? { droppedErrors: this.droppedErrors } : {}),
      ...(this.recentErrors.length ? { recentErrors: this.recentErrors } : {}),
      ...(this.deletedThreadIds.length ? { deletedThreadIds: this.deletedThreadIds } : {}),
      ...(this.deletedThreadIdsIncomplete ? { deletedThreadIdsIncomplete: true } : {}),
    } satisfies ServerEvent)}\n\n`;
    let controlFrame = frameFor();
    let controlBytes = Buffer.byteLength(controlFrame);
    while (this.pending.filter((entry) => !entry.control).length > MAX_SSE_PENDING_EVENTS
      || this.pending.length + 1 > MAX_SSE_PENDING_FRAMES
      || this.pendingBytes + controlBytes > MAX_SSE_PENDING_BYTES) {
      const index = this.pending.findIndex((entry) => !entry.control);
      if (index < 0) break;
      const [dropped] = this.pending.splice(index, 1);
      if (!dropped) break;
      this.pendingBytes -= dropped.bytes;
      this.recordDrop(dropped);
      controlFrame = frameFor();
      controlBytes = Buffer.byteLength(controlFrame);
    }
    this.pending.push({ frame: controlFrame, bytes: controlBytes, control: true });
    this.pendingBytes += controlBytes;
  }

  private recordDrop(dropped: PendingFrame): void {
    this.droppedEvents = Math.min(Number.MAX_SAFE_INTEGER, this.droppedEvents + 1);
    if (dropped.error) {
      this.droppedErrors = Math.min(Number.MAX_SAFE_INTEGER, this.droppedErrors + 1);
      const clean = dropped.error.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, RESYNC_ERROR_CHARS);
      this.recentErrors = [...this.recentErrors, clean].slice(-RESYNC_ERROR_LIMIT);
    }
    if (dropped.deletedThreadId) {
      if (!this.deletedThreadIds.includes(dropped.deletedThreadId)) {
        if (this.deletedThreadIds.length < RESYNC_DELETED_THREAD_LIMIT) this.deletedThreadIds.push(dropped.deletedThreadId);
        else this.deletedThreadIdsIncomplete = true;
      }
    }
  }

  private write(frame: string): void {
    try {
      if (!this.response.write(frame)) this.blocked = true;
    } catch {
      this.fail();
    }
  }

  private fail(message?: string): void {
    if (this.closed) return;
    this.close();
    try {
      if (message) this.response.end(`data: ${JSON.stringify({ type: 'error', message })}\n\n`);
      else this.response.end();
    } catch { /* The peer may already have disconnected. */ }
  }
}
