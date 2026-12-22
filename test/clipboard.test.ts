import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { copyTextToClipboard } from '../src/clipboard';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
const initialDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
const initialNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: dom.window.document });
Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: dom.window.navigator });

beforeEach(() => {
  dom.window.document.body.replaceChildren();
  Reflect.deleteProperty(dom.window.navigator, 'clipboard');
  Reflect.deleteProperty(dom.window.document, 'execCommand');
});

after(() => {
  if (initialDocument) Object.defineProperty(globalThis, 'document', initialDocument);
  else delete (globalThis as { document?: Document }).document;
  if (initialNavigator) Object.defineProperty(globalThis, 'navigator', initialNavigator);
  else delete (globalThis as { navigator?: Navigator }).navigator;
  dom.window.close();
});

test('native clipboard success preserves exact Unicode, line endings, and empty strings', async () => {
  const writes: string[] = [];
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (value: string) => { writes.push(value); } },
  });
  Object.defineProperty(dom.window.document, 'execCommand', { configurable: true, value: () => { throw new Error('fallback should not run'); } });

  const value = '你好 👋\r\nsecond line\n';
  assert.equal(await copyTextToClipboard(value), true);
  assert.equal(await copyTextToClipboard(''), true);
  assert.deepEqual(writes, [value, '']);
});

test('legacy fallback is used when the native clipboard API is absent and restores input focus and selection', async () => {
  const input = dom.window.document.createElement('input');
  input.value = 'keep this selected';
  dom.window.document.body.append(input);
  input.focus();
  input.setSelectionRange(5, 9, 'backward');
  const value = 'echo "你好 👋"\nsecond line';
  let observedText = '';
  let observedSelection = '';
  Object.defineProperty(dom.window.document, 'execCommand', {
    configurable: true,
    value: (command: string) => {
      assert.equal(command, 'copy');
      const temporary = dom.window.document.querySelector('textarea');
      assert.equal(temporary !== null, true);
      observedText = temporary!.value;
      observedSelection = temporary!.value.slice(temporary!.selectionStart, temporary!.selectionEnd);
      assert.equal(temporary!.readOnly, true);
      assert.equal(temporary!.inputMode, 'none');
      return true;
    },
  });

  assert.equal(await copyTextToClipboard(value), true);
  assert.equal(observedText, value);
  assert.equal(observedSelection, value, 'the exact value is selected for the legacy copy command');
  assert.equal(dom.window.document.activeElement === input, true);
  assert.equal(input.selectionStart, 5);
  assert.equal(input.selectionEnd, 9);
  assert.equal(input.selectionDirection, 'backward');
  assert.equal(dom.window.document.querySelector('textarea'), null, 'the temporary control is removed');
});

test('rejected native writes fall back to execCommand', async () => {
  const copied: string[] = [];
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async () => { throw new Error('permission denied'); } },
  });
  Object.defineProperty(dom.window.document, 'execCommand', {
    configurable: true,
    value: (command: string) => {
      assert.equal(command, 'copy');
      copied.push(dom.window.document.querySelector('textarea')?.value || '');
      return true;
    },
  });

  assert.equal(await copyTextToClipboard('fallback after rejection'), true);
  assert.deepEqual(copied, ['fallback after rejection']);
});

test('false and throwing legacy commands report failure, clean up, and allow a successful retry', async () => {
  const input = dom.window.document.createElement('textarea');
  input.value = 'restore me';
  dom.window.document.body.append(input);
  input.focus();
  input.setSelectionRange(1, 4);
  let attempt = 0;
  Object.defineProperty(dom.window.document, 'execCommand', {
    configurable: true,
    value: () => {
      attempt += 1;
      if (attempt === 1) return false;
      if (attempt === 2) throw new Error('copy command failed');
      return true;
    },
  });

  assert.equal(await copyTextToClipboard('retry payload'), false);
  assert.equal(dom.window.document.querySelectorAll('textarea').length, 1, 'only the original textarea remains after false');
  assert.equal(dom.window.document.activeElement === input, true);
  assert.equal(input.selectionStart, 1);
  assert.equal(input.selectionEnd, 4);
  assert.equal(await copyTextToClipboard('retry payload'), false);
  assert.equal(dom.window.document.querySelectorAll('textarea').length, 1, 'the temporary textarea is removed even after a throw');
  assert.equal(dom.window.document.activeElement === input, true);
  assert.equal(await copyTextToClipboard('retry payload'), true);
  assert.equal(attempt, 3);
  assert.equal(dom.window.document.querySelectorAll('textarea').length, 1);
});

test('legacy fallback restores a selected content range', async () => {
  const editable = dom.window.document.createElement('div');
  editable.contentEditable = 'true';
  editable.tabIndex = 0;
  editable.textContent = 'select this phrase';
  dom.window.document.body.append(editable);
  editable.focus();
  const text = editable.firstChild!;
  const range = dom.window.document.createRange();
  range.setStart(text, 7);
  range.setEnd(text, 11);
  const selection = dom.window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  Object.defineProperty(dom.window.document, 'execCommand', { configurable: true, value: () => true });

  assert.equal(await copyTextToClipboard('copy another value'), true);
  assert.equal(dom.window.document.activeElement === editable, true);
  assert.equal(selection.toString(), 'this');
});
