import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_SSE_PENDING_BYTES, MAX_SSE_PENDING_EVENTS, SseOutbox } from '../server/sse-outbox.js';
import type { ServerEvent } from '../shared/protocol.js';

class SlowResponse {
  chunks: string[] = [];
  ended = false;
  blockNext = true;
  write(chunk: string): boolean { this.chunks.push(chunk); if (this.blockNext) { this.blockNext = false; return false; } return true; }
  end(chunk?: string): void { this.ended = true; if (chunk) this.chunks.push(chunk); }
}

function eventFromFrame(frame: string): ServerEvent {
  const line = frame.split(/\r?\n/).find((entry) => entry.startsWith('data:'));
  assert.ok(line);
  return JSON.parse(line.slice(5).trimStart()) as ServerEvent;
}

function frameEvents(frames: string[]): ServerEvent[] {
  return frames.flatMap((chunk) => chunk.split('\n\n').filter((frame) => frame.startsWith('data:')).map(eventFromFrame));
}

test('SSE outbox retains 32 newest events, signals resync, preserves final order, and keeps connections isolated', () => {
  const slowResponse = new SlowResponse();
  const fastResponse = new SlowResponse();
  const slow = new SseOutbox(slowResponse);
  const fast = new SseOutbox(fastResponse);
  // Model a second subscriber that does not apply backpressure.
  const fastWritable = { chunks: [] as string[], write(chunk: string) { this.chunks.push(chunk); return true; }, end() {} };
  const responsive = new SseOutbox(fastWritable);
  assert.notEqual(slow, responsive);

  for (let index = 0; index < 40; index += 1) {
    const event = { type: 'error', message: `message-${index}` } as const;
    slow.push(event);
    responsive.push(event);
  }
  assert.equal(slow.isClosed, false);
  assert.equal(slow.pendingEventCount, MAX_SSE_PENDING_EVENTS);
  assert.equal(slow.pendingFrameCount, MAX_SSE_PENDING_EVENTS + 1, 'the resync control frame has one separately bounded slot');
  assert.ok(slow.pendingByteCount <= MAX_SSE_PENDING_BYTES);
  assert.equal(responsive.isClosed, false);
  assert.equal(frameEvents(fastWritable.chunks).length, 40, 'another connection is not affected by this slow consumer');

  slow.drain();
  const events = frameEvents(slowResponse.chunks);
  const resync = events.find((event) => event.type === 'resync');
  assert.equal(resync?.type, 'resync');
  assert.equal(resync?.droppedEvents, 7);
  assert.equal(resync?.droppedErrors, 7);
  assert.ok(resync?.recentErrors?.includes('message-7'));
  assert.deepEqual(events.filter((event) => event.type === 'error').map((event) => event.message), ['message-0', ...Array.from({ length: 32 }, (_, index) => `message-${index + 8}`)]);
  assert.equal(slow.isClosed, false);
});

test('SSE outbox enforces the byte cap without closing, retains large newest snapshots, and keeps keys coalesced', () => {
  const response = new SlowResponse();
  const outbox = new SseOutbox(response);
  for (let index = 0; index < 12; index += 1) {
    const thread = {
      id: `large-${index}`, title: `large-${index}`, preview: '', cwd: '/tmp', updatedAt: index,
      messages: [{ id: `message-${index}`, role: 'assistant' as const, text: 'x'.repeat(900_000), status: 'completed' as const }],
      activeTurnId: index === 7 ? 'in-progress' : null,
      approvals: index === 7 ? [{ id: 'approval', threadId: `large-${index}`, kind: 'command' as const, title: 'Approval', description: '', command: 'printf safe' }] : [],
    };
    outbox.push({ type: 'thread', threadId: thread.id, thread });
    assert.ok(outbox.pendingByteCount <= MAX_SSE_PENDING_BYTES, 'the queue remains byte-bounded after every push');
    assert.ok(outbox.pendingFrameCount <= MAX_SSE_PENDING_EVENTS + 1);
  }
  outbox.push({ type: 'thread', threadId: 'same', thread: {
    id: 'same', title: 'old', preview: '', cwd: '/tmp', updatedAt: 1, messages: [], activeTurnId: null, approvals: [],
  } });
  outbox.push({ type: 'thread', threadId: 'same', thread: {
    id: 'same', title: 'latest', preview: '', cwd: '/tmp', updatedAt: 2, messages: [], activeTurnId: 'turn-latest', approvals: [],
  } });
  assert.equal(outbox.isClosed, false, 'ordinary pending bytes never trigger the obsolete overflow close');
  assert.ok(outbox.pendingByteCount <= MAX_SSE_PENDING_BYTES);
  response.blockNext = false;
  outbox.drain();
  const events = frameEvents(response.chunks);
  assert.equal(events.at(-1)?.type, 'resync');
  const retainedLarge = events.flatMap((event) => event.type === 'thread' && event.threadId.startsWith('large-') ? [event] : []);
  assert.ok(retainedLarge.length > 0);
  assert.equal(events.find((event) => event.type === 'thread' && event.threadId === 'same')?.type, 'thread');
  assert.equal(events.find((event) => event.type === 'thread' && event.threadId === 'same' && event.thread.title === 'old'), undefined);
  const latest = events.find((event) => event.type === 'thread' && event.threadId === 'same');
  assert.ok(latest?.type === 'thread');
  assert.equal(latest.thread.activeTurnId, 'turn-latest');
  assert.equal(outbox.isClosed, false);
});

test('SSE outbox coalesces status and deletion snapshots by thread order', () => {
  const response = new SlowResponse();
  response.blockNext = true;
  const outbox = new SseOutbox(response);
  outbox.push({ type: 'status', status: { state: 'connecting', connected: false, transport: 'local', label: 'Mac', cwd: '/tmp' } });
  outbox.push({ type: 'thread', threadId: 'one', thread: { id: 'one', title: 'One', preview: '', cwd: '/tmp', updatedAt: 1, messages: [], activeTurnId: null, approvals: [] } });
  outbox.push({ type: 'thread-deleted', threadId: 'one' });
  outbox.push({ type: 'status', status: { state: 'connected', connected: true, transport: 'local', label: 'Mac', cwd: '/tmp' } });
  response.blockNext = false;
  outbox.drain();
  const events = frameEvents(response.chunks);
  assert.deepEqual(events.map((event) => event.type), ['status', 'thread-deleted', 'status']);
  assert.equal(events[0]?.type === 'status' ? events[0].status.state : '', 'connecting');
  assert.equal(events[2]?.type === 'status' ? events[2].status.state : '', 'connected');
});

test('resync explicitly carries bounded dropped deletion tombstones without guessing from history pages', () => {
  const response = new SlowResponse();
  const outbox = new SseOutbox(response);
  outbox.push({ type: 'status', status: { state: 'connected', connected: true, transport: 'local', label: 'Mac', cwd: '/tmp' } });
  for (let index = 0; index < 100; index += 1) outbox.push({ type: 'thread-deleted', threadId: `deleted-${index}` });
  outbox.drain();
  const events = frameEvents(response.chunks);
  const resync = events.find((event) => event.type === 'resync');
  assert.ok(resync?.type === 'resync');
  assert.equal(resync.deletedThreadIds?.length, 64);
  assert.equal(resync.deletedThreadIds?.[0], 'deleted-0');
  assert.equal(resync.deletedThreadIds?.at(-1), 'deleted-63');
  assert.equal(resync.deletedThreadIdsIncomplete, true);
  assert.equal(resync.droppedEvents, 68);
});
