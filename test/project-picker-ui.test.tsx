import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import type { ProjectList } from '../shared/protocol';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Node: dom.window.Node,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  getComputedStyle: dom.window.getComputedStyle,
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react');
const { default: React } = await import('react');
const { default: ProjectPicker } = await import('../src/ProjectPicker');

afterEach(() => cleanup());
after(() => { cleanup(); dom.window.close(); });

const baseProjects: ProjectList = {
  root: '/Users/test/Projects',
  defaultPath: '/Users/test/Projects/demo',
  projects: [
    { name: 'demo', path: '/Users/test/Projects/demo' },
    { name: '第二个项目', path: '/Users/test/Projects/第二个项目' },
  ],
  truncated: false,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup({ api, transport = 'local' as const, value = baseProjects.defaultPath, scopeKey = 'signed-in:new:local:connected' }: {
  api: (url: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }) => Promise<unknown>;
  transport?: 'local' | 'ssh';
  value?: string;
  scopeKey?: string;
}) {
  const selected: string[] = [];
  const pending: boolean[] = [];
  let changeScope!: (next: string) => void;
  const onPendingChange = (next: boolean) => { pending.push(next); };
  const callApi = async <T,>(url: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }) => await api(url, init) as T;
  function Harness() {
    const [isOpen, setIsOpen] = React.useState(false);
    const [path, setPath] = React.useState(value);
    const [scope, setScope] = React.useState(scopeKey);
    changeScope = setScope;
    return <ProjectPicker
      value={path}
      onChange={(next) => { selected.push(next); setPath(next); }}
      transport={transport}
      open={isOpen}
      onOpenChange={setIsOpen}
      onOpening={() => {}}
      onPendingChange={onPendingChange}
      scopeKey={scope}
      api={callApi}
    />;
  }
  const view = render(<Harness />);
  return { view, selected, pending, changeScope: (next: string) => act(() => changeScope(next)) };
}

test('loads lazily, filters locally, exposes full path and supports Arrow/Enter selection', async () => {
  const calls: string[] = [];
  const app = setup({ api: async (url) => { calls.push(url); return baseProjects; } });
  assert.deepEqual(calls, []);
  const trigger = screen.getByRole('button', { name: '项目：demo' });
  fireEvent.click(trigger);
  await waitFor(() => assert.equal(screen.getAllByRole('option').length, 2));
  assert.deepEqual(calls, ['/api/projects']);
  const second = screen.getByRole('option', { name: /第二个项目/ });
  assert.equal(second.getAttribute('title'), '/Users/test/Projects/第二个项目');
  assert.equal(second.querySelector('small'), null);
  const search = screen.getByRole('textbox', { name: '搜索项目' });
  fireEvent.change(search, { target: { value: '第二' } });
  assert.equal(screen.getAllByRole('option').length, 1);
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  assert.equal(document.activeElement, screen.getByRole('option', { name: /第二个项目/ }));
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
  assert.deepEqual(app.selected, ['/Users/test/Projects/第二个项目']);
  assert.ok(screen.queryByRole('dialog', { name: '选择项目' }) === null);
  assert.equal(document.activeElement, trigger);
  app.view.unmount();
});

test('new project form cancellation does not POST; creation uses endpoint/body, locks and selects result', async () => {
  const create = deferred<{ project: { name: string; path: string } }>();
  const calls: Array<{ url: string; init?: { method?: string; body?: unknown } }> = [];
  const app = setup({ api: async (url, init) => {
    calls.push({ url, init });
    return init?.method === 'POST' ? create.promise : baseProjects;
  } });
  fireEvent.click(screen.getByRole('button', { name: '项目：demo' }));
  await waitFor(() => assert.ok(screen.getByRole('button', { name: '新建项目' })));
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: 'new workspace' } });
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  assert.equal(calls.filter((call) => call.init?.method === 'POST').length, 0);
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: 'new workspace' } });
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await waitFor(() => assert.deepEqual(app.pending, [true]));
  assert.equal(screen.getByRole('button', { name: '正在创建…' }).hasAttribute('disabled'), true);
  await act(async () => { create.resolve({ project: { name: 'new workspace', path: '/Users/test/Projects/new workspace' } }); await create.promise; });
  await waitFor(() => assert.deepEqual(app.selected, ['/Users/test/Projects/new workspace']));
  assert.deepEqual(app.pending, [true, false]);
  const createRequest = calls.find((call) => call.init?.method === 'POST');
  assert.equal(createRequest?.url, '/api/projects');
  assert.deepEqual(createRequest?.init?.body, { name: 'new workspace' });
  app.view.unmount();
});

test('load and create errors are retryable without changing the selected project', async () => {
  let gets = 0;
  let creates = 0;
  const app = setup({ api: async (_url, init) => {
    if (init?.method === 'POST') { creates += 1; throw new Error('目录名无效'); }
    gets += 1;
    if (gets === 1) throw new Error('暂时读取失败');
    return baseProjects;
  } });
  fireEvent.click(screen.getByRole('button', { name: '项目：demo' }));
  await waitFor(() => assert.ok(screen.getByRole('alert')));
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => assert.equal(screen.getAllByRole('option').length, 2));
  assert.equal(gets, 2);
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: 'bad/name' } });
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await waitFor(() => assert.equal(screen.getByRole('alert').textContent, '目录名无效'));
  assert.equal(creates, 1);
  assert.deepEqual(app.pending, [true, false]);
  assert.deepEqual(app.selected, []);
  app.view.unmount();
});

test('closing a pending list aborts it and reopening reloads without accepting its stale response', async () => {
  const first = deferred<ProjectList>();
  let gets = 0;
  let firstSignal: AbortSignal | undefined;
  const app = setup({ api: async (_url, init) => {
    gets += 1;
    if (gets === 1) { firstSignal = init?.signal; return first.promise; }
    return baseProjects;
  } });
  const trigger = screen.getByRole('button', { name: '项目：demo' });
  fireEvent.click(trigger);
  assert.ok(screen.getByText('正在读取项目…'));
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(firstSignal?.aborted, true);
  fireEvent.click(trigger);
  await waitFor(() => assert.equal(screen.getAllByRole('option').length, 2));
  await act(async () => first.resolve({ ...baseProjects, projects: [{ name: 'stale', path: '/stale' }] }));
  assert.equal(gets, 2);
  assert.ok(screen.queryByRole('option', { name: /stale/ }) === null);
  assert.deepEqual(app.selected, []);
});

test('an unmounted create response cannot clear the pending state of a newer project creation', async () => {
  const oldCreate = deferred<{ project: { name: string; path: string } }>();
  const newCreate = deferred<{ project: { name: string; path: string } }>();
  const first = setup({ api: async (_url, init) => init?.method === 'POST' ? oldCreate.promise : baseProjects });
  fireEvent.click(screen.getByRole('button', { name: '项目：demo' }));
  await screen.findByRole('option', { name: /第二个项目/ });
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: 'old-project' } });
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  assert.deepEqual(first.pending, [true]);
  first.view.unmount();
  assert.deepEqual(first.pending, [true, false]);
  const second = setup({ api: async (_url, init) => init?.method === 'POST' ? newCreate.promise : baseProjects });
  fireEvent.click(screen.getByRole('button', { name: '项目：demo' }));
  await screen.findByRole('option', { name: /第二个项目/ });
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: 'new-project' } });
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await act(async () => oldCreate.resolve({ project: { name: 'old-project', path: '/old-project' } }));
  assert.deepEqual(first.pending, [true, false]);
  assert.deepEqual(second.pending, [true]);
  assert.equal((screen.getByRole('button', { name: '正在创建…' }) as HTMLButtonElement).disabled, true);
  await act(async () => newCreate.resolve({ project: { name: 'new-project', path: '/new-project' } }));
  assert.deepEqual(second.pending, [true, false]);
  assert.deepEqual(first.selected, []);
  assert.deepEqual(second.selected, ['/new-project']);
});

test('stale creation after session change cannot overwrite the newly selected path', async () => {
  const create = deferred<{ project: { name: string; path: string } }>();
  let apiCalls = 0;
  const app = setup({ api: async (_url, init) => {
    apiCalls += 1;
    return init?.method === 'POST' ? create.promise : baseProjects;
  } });
  fireEvent.click(screen.getByRole('button', { name: '项目：demo' }));
  await waitFor(() => assert.equal(screen.getAllByRole('option').length, 2));
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: 'stale' } });
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await waitFor(() => assert.deepEqual(app.pending, [true]));
  app.changeScope('signed-in:another:local:connected');
  await waitFor(() => assert.ok(screen.queryByRole('dialog', { name: '选择项目' }) === null));
  await act(async () => { create.resolve({ project: { name: 'stale', path: '/Users/test/Projects/stale' } }); await create.promise; });
  assert.deepEqual(app.selected, []);
  assert.deepEqual(app.pending, [true, false]);
  assert.equal(apiCalls, 2);
  app.view.unmount();
});

test('SSH transport never reads the local projects API and explains manual remote cwd setup', () => {
  let calls = 0;
  setup({ transport: 'ssh', api: async () => { calls += 1; return baseProjects; } });
  fireEvent.click(screen.getByRole('button', { name: '项目选择仅支持此本机 Mac' }));
  assert.ok(screen.getByText('SSH Mac'));
  assert.ok(screen.getByText(/远端工作目录请在设置中手动填写/));
  assert.equal(calls, 0);
});
