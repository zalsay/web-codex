import { Buffer } from 'node:buffer';
import { isTurnActivity, type ChatMessage, type ThreadDetail } from '../shared/protocol.js';

export const MAX_MESSAGE_CHARS = 120_000;
export const MAX_THREAD_MESSAGES = 200;
export const MAX_THREAD_BYTES = 900_000;

export const TEXT_TRUNCATION_NOTICE = '\n\n[仅当前 Web 显示已截断；完整记录仍保留在 Mac Codex 中。]';
export const HISTORY_NOTICE_ID = '__web_history_omitted__';
const HISTORY_NOTICE_TITLE = '较早内容已省略';
const HISTORY_NOTICE_TEXT = '较早内容已省略；完整记录仍保留在 Mac Codex 中。';

export function turnActivitySummary(turnId: string, activityCount: number): ChatMessage {
  return { id: `__turn_activity__:${turnId}`, turnId, role: 'tool', text: '', activityCount };
}

export function webThreadSnapshot(thread: ThreadDetail): ThreadDetail {
  const snapshot = structuredClone(thread);
  const activeTurns = new Set(snapshot.messages.filter((message) => message.status === 'running').map((message) => message.turnId));
  if (snapshot.activeTurnId) activeTurns.add(snapshot.activeTurnId);
  const historicalTurns = new Set(snapshot.messages.filter((message) => message.activityCount !== undefined).map((message) => message.turnId));
  const summaries = new Map<string, ChatMessage>();
  snapshot.messages = snapshot.messages.flatMap((message) => {
    if (!isTurnActivity(message) || activeTurns.has(message.turnId) || (!message.turnId && snapshot.activeTurnId)) return [message];
    if (historicalTurns.has(message.turnId)) return [];
    const turn = message.turnId ?? message.id;
    const summary = summaries.get(turn);
    if (summary) {
      summary.activityCount = (summary.activityCount ?? 0) + 1;
      return [];
    }
    const created = turnActivitySummary(turn, 1);
    summaries.set(turn, created);
    return [created];
  });
  return snapshot;
}

/**
 * Bounds display text by UTF-16 code units without leaving half of a surrogate
 * pair at the end. Texts that already fit are returned byte-for-byte unchanged.
 */
export function limitDisplayText(value: string): string {
  if (value.length <= MAX_MESSAGE_CHARS) return value;

  const source = stripTrailingNotice(value);
  const prefixLength = MAX_MESSAGE_CHARS - TEXT_TRUNCATION_NOTICE.length;
  return safeUtf16Prefix(source, prefixLength) + TEXT_TRUNCATION_NOTICE;
}

/** Appends a stream delta while keeping a prior truncation notice singular. */
export function appendDisplayText(existing: string, delta: string): string {
  // Keep a genuine contiguous prefix. Replacing earlier text with later deltas
  // would manufacture an answer with an unmarked gap in the middle.
  if (existing.endsWith(TEXT_TRUNCATION_NOTICE)) return limitDisplayText(existing);
  return limitDisplayText(existing + delta);
}

/** Adds the stable local history marker without dropping any regular message. */
export function markHistoryOmitted(thread: ThreadDetail): void {
  const existing = thread.messages.find((message) => message.id === HISTORY_NOTICE_ID);
  const notice = existing
    ? { ...existing, role: 'tool' as const, title: HISTORY_NOTICE_TITLE }
    : {
      id: HISTORY_NOTICE_ID,
      role: 'tool' as const,
      title: HISTORY_NOTICE_TITLE,
      text: HISTORY_NOTICE_TEXT,
    };

  thread.messages = [notice, ...thread.messages.filter((message) => message.id !== HISTORY_NOTICE_ID)];
}

/**
 * Bounds only the display snapshot. Thread identity/state and approvals are
 * deliberately untouched; the durable record remains on the Mac Codex side.
 */
export function enforceDisplayLimits(thread: ThreadDetail): void {
  retainLatestMessages(thread);

  for (const message of thread.messages) {
    message.text = limitDisplayText(message.text);
    if (typeof message.command === 'string') message.command = limitDisplayText(message.command);
  }

  const emptyMessagesJson = JSON.stringify({ ...thread, messages: [] });
  if (emptyMessagesJson === undefined) throw new Error('Thread display snapshot is not JSON serializable');
  const fixedBytes = Buffer.byteLength(emptyMessagesJson, 'utf8') - 2;
  if (fixedBytes + 2 > MAX_THREAD_BYTES) {
    throw new Error('Thread metadata and approvals exceed the display snapshot byte limit');
  }

  let messageBytes = thread.messages.map(serializedByteLength);
  let totalBytes = totalThreadBytes(fixedBytes, messageBytes);

  // Evict only older display messages. As soon as anything is omitted, retain
  // one visible marker; the newest message is never removed by this loop.
  let hasHistoryNotice = thread.messages.some((message) => message.id === HISTORY_NOTICE_ID);
  while (totalBytes > MAX_THREAD_BYTES && regularMessageCount(thread.messages) > 1) {
    const oldestIndex = thread.messages.findIndex((message) => message.id !== HISTORY_NOTICE_ID);
    if (oldestIndex < 0) break;
    totalBytes -= messageBytes[oldestIndex]! + (thread.messages.length > 1 ? 1 : 0);
    thread.messages.splice(oldestIndex, 1);
    messageBytes.splice(oldestIndex, 1);
    if (!hasHistoryNotice) {
      markHistoryOmitted(thread);
      hasHistoryNotice = true;
      messageBytes = thread.messages.map(serializedByteLength);
      totalBytes = totalThreadBytes(fixedBytes, messageBytes);
    }
  }

  if (totalBytes <= MAX_THREAD_BYTES || thread.messages.length === 0) return;

  const latestIndex = findLatestRegularMessageIndex(thread.messages);
  if (latestIndex < 0) {
    throw new Error('Thread metadata and approvals leave no room for the display history notice');
  }

  const latest = thread.messages[latestIndex]!;
  for (const field of ['command', 'text'] as const) {
    const value = latest[field];
    if (typeof value !== 'string') continue;

    const currentMessageBytes = messageBytes[latestIndex]!;
    const otherBytes = totalBytes - currentMessageBytes;
    const allowedMessageBytes = MAX_THREAD_BYTES - otherBytes;
    const currentFieldBytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    const messageWithoutFieldBytes = currentMessageBytes - currentFieldBytes;
    const maxFieldContentBytes = allowedMessageBytes - messageWithoutFieldBytes - 2;
    const priorNotice = value.endsWith(TEXT_TRUNCATION_NOTICE);
    const source = priorNotice ? stripTrailingNotice(value) : value;
    const noticeContentBytes = jsonStringContentByteLength(TEXT_TRUNCATION_NOTICE);
    const prefix = safeJsonStringPrefix(source, Math.max(0, maxFieldContentBytes - noticeContentBytes));
    const candidate = prefix + TEXT_TRUNCATION_NOTICE;
    const candidateBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');

    // Do not replace a short field with a longer notice just to shave bytes
    // from another field. Otherwise the maximal fitting prefix is retained.
    if (candidateBytes >= currentFieldBytes) continue;
    latest[field] = candidate;
    messageBytes[latestIndex] = serializedByteLength(latest);
    totalBytes = totalThreadBytes(fixedBytes, messageBytes);
    if (totalBytes <= MAX_THREAD_BYTES) return;
  }

  if (totalBytes > MAX_THREAD_BYTES) {
    throw new Error('Thread metadata and approvals leave insufficient room for the latest display message');
  }
}

function retainLatestMessages(thread: ThreadDetail): void {
  const messages = thread.messages;
  let noticeCount = 0;
  let existingNotice: ChatMessage | undefined;
  for (const message of messages) {
    if (message.id === HISTORY_NOTICE_ID) {
      noticeCount += 1;
      existingNotice ??= message;
    }
  }

  const needsNotice = noticeCount > 0 || messages.length > MAX_THREAD_MESSAGES;
  if (!needsNotice) return;

  const notice = existingNotice
    ? { ...existingNotice, role: 'tool' as const, title: HISTORY_NOTICE_TITLE }
    : {
      id: HISTORY_NOTICE_ID,
      role: 'tool' as const,
      title: HISTORY_NOTICE_TITLE,
      text: HISTORY_NOTICE_TEXT,
    };

  const keepCount = MAX_THREAD_MESSAGES - 1;
  const retained: ChatMessage[] = [];
  for (let index = messages.length - 1; index >= 0 && retained.length < keepCount; index -= 1) {
    const message = messages[index]!;
    if (message.id !== HISTORY_NOTICE_ID) retained.push(message);
  }
  retained.reverse();

  // If the only message is a notice, it remains; otherwise the newest regular
  // messages follow it. This also removes duplicate copies of the local notice.
  thread.messages = [notice, ...retained];
}

function regularMessageCount(messages: ChatMessage[]): number {
  let count = 0;
  for (const message of messages) if (message.id !== HISTORY_NOTICE_ID) count += 1;
  return count;
}

function findLatestRegularMessageIndex(messages: ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.id !== HISTORY_NOTICE_ID) return index;
  }
  return -1;
}

function totalThreadBytes(fixedBytes: number, messageBytes: number[]): number {
  // fixedBytes excludes the serialized empty array's two brackets.
  return fixedBytes + 2 + messageBytes.reduce((sum, size) => sum + size, 0) + Math.max(0, messageBytes.length - 1);
}

function serializedByteLength(value: unknown): number {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error('Thread display message is not JSON serializable');
  return Buffer.byteLength(json, 'utf8');
}

function stripTrailingNotice(value: string): string {
  return value.endsWith(TEXT_TRUNCATION_NOTICE)
    ? value.slice(0, -TEXT_TRUNCATION_NOTICE.length)
    : value;
}

function safeUtf16Prefix(value: string, maxUnits: number): string {
  let end = Math.min(value.length, Math.max(0, maxUnits));
  if (end > 0 && end < value.length && isHighSurrogate(value.charCodeAt(end - 1)) && isLowSurrogate(value.charCodeAt(end))) {
    end -= 1;
  }
  return value.slice(0, end);
}

function isHighSurrogate(value: number): boolean { return value >= 0xd800 && value <= 0xdbff; }
function isLowSurrogate(value: number): boolean { return value >= 0xdc00 && value <= 0xdfff; }

/** Matches JSON.stringify's escaping and UTF-8 encoding for string contents. */
function jsonStringContentByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      bytes += 2;
    } else if (code <= 0x1f) {
      bytes += 6;
    } else if (isHighSurrogate(code)) {
      if (index + 1 < value.length && isLowSurrogate(value.charCodeAt(index + 1))) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 6;
      }
    } else if (isLowSurrogate(code)) {
      bytes += 6;
    } else if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Finds the longest complete-code-point prefix that fits JSON content bytes. */
function safeJsonStringPrefix(value: string, maxContentBytes: number): string {
  let end = 0;
  let bytes = 0;
  const budget = Math.max(0, maxContentBytes);
  while (end < value.length) {
    const code = value.charCodeAt(end);
    let unitLength = 1;
    let nextBytes: number;
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      nextBytes = 2;
    } else if (code <= 0x1f) {
      nextBytes = 6;
    } else if (isHighSurrogate(code)) {
      if (end + 1 < value.length && isLowSurrogate(value.charCodeAt(end + 1))) {
        unitLength = 2;
        nextBytes = 4;
      } else {
        nextBytes = 6;
      }
    } else if (isLowSurrogate(code)) {
      nextBytes = 6;
    } else if (code <= 0x7f) {
      nextBytes = 1;
    } else if (code <= 0x7ff) {
      nextBytes = 2;
    } else {
      nextBytes = 3;
    }
    if (bytes + nextBytes > budget) break;
    bytes += nextBytes;
    end += unitLength;
  }
  return value.slice(0, end);
}
