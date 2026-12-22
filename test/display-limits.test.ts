import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import type { ChatMessage, ThreadDetail } from '../shared/protocol.js';
import {
  appendDisplayText,
  enforceDisplayLimits,
  HISTORY_NOTICE_ID,
  limitDisplayText,
  markHistoryOmitted,
  MAX_MESSAGE_CHARS,
  MAX_THREAD_BYTES,
  MAX_THREAD_MESSAGES,
  TEXT_TRUNCATION_NOTICE,
} from '../server/display-limits.js';

function message(id: string, text = id): ChatMessage {
  return { id, role: 'assistant', text, status: 'completed' };
}

function thread(messages: ChatMessage[] = []): ThreadDetail {
  return {
    id: 'thread-1',
    title: '测试线程',
    preview: '当前预览',
    cwd: '/Users/test/project',
    updatedAt: 123,
    messages,
    activeTurnId: null,
    approvals: [],
  };
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

test('normal 4k-100k display replies remain byte-for-byte unchanged', () => {
  for (const length of [4_000, 100_000]) {
    const value = '答🌙'.repeat(length).slice(0, length);
    assert.equal(value.length, length);
    assert.equal(limitDisplayText(value), value);
  }
});

test('text limit is UTF-16 bounded, surrogate-safe, escaped-data safe, and idempotent', () => {
  const prefixBudget = MAX_MESSAGE_CHARS - TEXT_TRUNCATION_NOTICE.length;
  const value = 'x'.repeat(prefixBudget - 1) + '🌙' + '后续内容'.repeat(10);
  const limited = limitDisplayText(value);
  assert.ok(limited.length <= MAX_MESSAGE_CHARS);
  assert.ok(limited.endsWith(TEXT_TRUNCATION_NOTICE));
  assert.equal(limited.slice(0, -TEXT_TRUNCATION_NOTICE.length), 'x'.repeat(prefixBudget - 1));
  assert.equal(limitDisplayText(limited), limited);
  assert.equal((limited.match(/仅当前 Web 显示已截断/g) ?? []).length, 1);

  const escaped = '\u0000\u0001"\\\n你好🌙'.repeat(20_000);
  const escapedLimit = limitDisplayText(escaped);
  assert.ok(escapedLimit.length <= MAX_MESSAGE_CHARS);
  assert.ok(!/\ud800$/.test(escapedLimit.slice(0, -TEXT_TRUNCATION_NOTICE.length)));
});

test('append keeps a contiguous prefix and exactly one truncation notice', () => {
  const initiallyLimited = limitDisplayText('a'.repeat(MAX_MESSAGE_CHARS + 5));
  const appended = appendDisplayText(initiallyLimited, '新 delta');
  assert.ok(appended.length <= MAX_MESSAGE_CHARS);
  assert.ok(appended.endsWith(TEXT_TRUNCATION_NOTICE));
  assert.equal(appended, initiallyLimited);
  assert.equal((appended.match(/仅当前 Web 显示已截断/g) ?? []).length, 1);

  const normal = appendDisplayText('你好', '🌙');
  assert.equal(normal, '你好🌙');
  const prefix = 'a'.repeat(MAX_MESSAGE_CHARS - 10);
  const delta = 'b'.repeat(1000);
  assert.equal(appendDisplayText(prefix, delta), limitDisplayText(prefix + delta));
});

test('history count cap keeps newest messages and one visible local notice stably', () => {
  const value = thread(Array.from({ length: MAX_THREAD_MESSAGES + 7 }, (_, index) => message(`m${index}`)));
  const before = { id: value.id, activeTurnId: value.activeTurnId, approvals: structuredClone(value.approvals) };

  enforceDisplayLimits(value);
  assert.equal(value.messages.length, MAX_THREAD_MESSAGES);
  assert.equal(value.messages[0]?.id, HISTORY_NOTICE_ID);
  assert.equal(value.messages[0]?.role, 'tool');
  assert.equal(value.messages[0]?.title, '较早内容已省略');
  assert.equal(value.messages.at(-1)?.id, `m${MAX_THREAD_MESSAGES + 6}`);
  assert.equal(value.messages.some((item) => item.id === 'm0'), false);
  assert.equal(value.messages.filter((item) => item.id === HISTORY_NOTICE_ID).length, 1);
  assert.deepEqual({ id: value.id, activeTurnId: value.activeTurnId, approvals: value.approvals }, before);

  const once = structuredClone(value);
  enforceDisplayLimits(value);
  assert.deepEqual(value, once);
});

test('history omission helper adds the same marker without dropping existing messages', () => {
  const value = thread([message('one'), message('two')]);
  markHistoryOmitted(value);
  assert.deepEqual(value.messages.map((item) => item.id), [HISTORY_NOTICE_ID, 'one', 'two']);
  assert.equal(value.messages[0]?.title, '较早内容已省略');
  markHistoryOmitted(value);
  assert.equal(value.messages.filter((item) => item.id === HISTORY_NOTICE_ID).length, 1);
  assert.deepEqual(value.messages.map((item) => item.id), [HISTORY_NOTICE_ID, 'one', 'two']);
});

test('large CJK and emoji histories fit the exact UTF-8 JSON byte cap and preserve live state', () => {
  const value = thread(Array.from({ length: 20 }, (_, index) => ({
    ...message(`large-${index}`, '你🌙'.repeat(60_000)),
  })));
  value.activeTurnId = 'turn-still-active';
  value.approvals = [{
    id: 'approval-1', threadId: value.id, turnId: value.activeTurnId,
    kind: 'command', title: '运行', description: '需要确认', command: 'echo "你好"\\',
  }];
  const originalApprovals = structuredClone(value.approvals);

  enforceDisplayLimits(value);
  assert.ok(jsonBytes(value) <= MAX_THREAD_BYTES, `actual JSON bytes: ${jsonBytes(value)}`);
  assert.ok(value.messages.length < 20, 'byte cap evicts older display messages');
  assert.equal(value.messages[0]?.id, HISTORY_NOTICE_ID);
  assert.equal(value.messages.at(-1)?.id, 'large-19');
  assert.equal(value.activeTurnId, 'turn-still-active');
  assert.deepEqual(value.approvals, originalApprovals);

  const once = structuredClone(value);
  enforceDisplayLimits(value);
  assert.deepEqual(value, once);
});

test('byte trimming counts JSON escaping and keeps/truncates the latest message explicitly', () => {
  const value = thread([{
    id: 'latest', role: 'tool', text: '\u0001'.repeat(MAX_MESSAGE_CHARS),
    command: '\u0001'.repeat(MAX_MESSAGE_CHARS),
  }]);
  value.approvals = [{
    id: 'large-but-bounded', threadId: value.id, kind: 'file', title: '审批',
    description: 'metadata'.repeat(37_500),
  }];

  enforceDisplayLimits(value);
  assert.ok(jsonBytes(value) <= MAX_THREAD_BYTES, `actual JSON bytes: ${jsonBytes(value)}`);
  assert.equal(value.messages.at(-1)?.id, 'latest');
  assert.ok(value.messages[0]?.text.endsWith(TEXT_TRUNCATION_NOTICE));
  assert.ok(value.messages[0]?.command?.endsWith(TEXT_TRUNCATION_NOTICE));
});

test('oversized immutable metadata and approvals fail explicitly without discarding approvals', () => {
  const value = thread([message('latest', 'keep me')]);
  value.activeTurnId = 'active';
  value.approvals = [{
    id: 'oversized', threadId: value.id, kind: 'command', title: 'large',
    description: 'x'.repeat(MAX_THREAD_BYTES),
  }];
  const approvals = structuredClone(value.approvals);

  assert.throws(() => enforceDisplayLimits(value), /metadata and approvals exceed/);
  assert.deepEqual(value.approvals, approvals);
  assert.equal(value.activeTurnId, 'active');
});
