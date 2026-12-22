import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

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

const { act, cleanup, fireEvent, render, screen } = await import('@testing-library/react');
const { default: ReactMarkdown, defaultUrlTransform } = await import('react-markdown');
const { containsMarkdownImage, OutputImage, OutputImageProvider, isOutputImageSource, isRasterImageLink, resolveOutputImageSource } = await import('../src/OutputImage');

after(() => { cleanup(); dom.window.close(); });

test('local image references are scoped to workspace or temp roots and URL parameters are exact', () => {
  const resolved = resolveOutputImageSource('thread/a', 'assistant-picture', '/tmp/render-outside.png?raw=1#part', 'http://localhost', '/Users/test/Projects/demo');
  assert.ok(resolved.src);
  assert.equal(resolved.src, '/api/threads/thread%2Fa/image?messageId=assistant-picture&src=%2Ftmp%2Frender-outside.png%3Fraw%3D1%23part');
  assert.equal(isOutputImageSource('images/inside.png', '/Users/test/Projects/demo'), true);
  assert.equal(isOutputImageSource('../outside.png', '/Users/test/Projects/demo'), false);
  assert.equal(isOutputImageSource('/etc/passwd.png', '/Users/test/Projects/demo'), false);
  assert.equal(isOutputImageSource('file:///tmp/render-outside.png', '/Users/test/Projects/demo'), true);
  assert.equal(isOutputImageSource('sandbox:/tmp/render-outside.png', '/Users/test/Projects/demo'), true);
  assert.equal(isOutputImageSource('/api/session.png', '/Users/test/Projects/demo'), false);
  assert.equal(isOutputImageSource('https://example.test/api/session.png', '/Users/test/Projects/demo'), false);
  assert.equal(isOutputImageSource('/var/folders/ab/abcdef/T/render.png', '/Users/test/Projects/demo'), true);
  assert.equal(isOutputImageSource('data:image/png;base64,AAAA', '/Users/test/Projects/demo'), false);
  assert.equal(isOutputImageSource('//example.test/a.png', '/Users/test/Projects/demo'), false);
  assert.equal(isRasterImageLink('https://images.example.test/a.png?width=600#preview'), true);
  assert.equal(isRasterImageLink('notes.md', '/Users/test/Projects/demo'), false);
});

test('generated local image URLs preserve the app subpath', () => {
  dom.reconfigure({ url: 'https://chat.example.test/codex/' });
  const resolved = resolveOutputImageSource('thread-1', 'assistant-1', '/tmp/image.png', window.location.origin, '/Users/test/Projects/demo');
  assert.equal(resolved.src, '/codex/api/threads/thread-1/image?messageId=assistant-1&src=%2Ftmp%2Fimage.png');
  dom.reconfigure({ url: 'http://localhost/' });
});

test('thumbnail uses associated message and preview thread, handles load/error, and has a safe HTTPS source', async () => {
  const view = render(<OutputImageProvider scopeKey="signed-in:main"><div>
    <OutputImage threadId="history-thread" messageId="assistant-picture" source="images/inside.png" workspaceRoot="/Users/test/Projects/demo" alt="屋顶内侧视角" />
    <OutputImage threadId="main-thread" messageId="assistant-main" source="https://images.example.test/roof.webp?size=2" workspaceRoot="/Users/test/Projects/demo" alt="远程屋顶" />
  </div></OutputImageProvider>);
  const [local, remote] = [...view.container.querySelectorAll<HTMLImageElement>('.output-image-trigger img')];
  assert.ok(local?.src.includes('/api/threads/history-thread/image?messageId=assistant-picture&src=images%2Finside.png'));
  assert.equal(local?.getAttribute('loading'), 'lazy');
  assert.equal(local?.getAttribute('decoding'), 'async');
  assert.equal(local?.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(remote?.src, 'https://images.example.test/roof.webp?size=2');
  assert.equal(remote?.getAttribute('crossorigin'), null);

  await act(async () => { fireEvent.load(local!); });
  assert.ok(screen.getByRole('button', { name: '打开图片：屋顶内侧视角' }));
  await act(async () => { fireEvent.error(remote!); });
  assert.ok(screen.getByText('图片无法加载：远程屋顶'));
  view.unmount();
});

test('lightbox traps focus, restores focus, and backdrop/Escape dismiss only the top layer', async () => {
  const view = render(<>
    <OutputImageProvider scopeKey="signed-in:thread-a">
      <div className="app-shell"><a href="#underlay" id="other-layer">underlay</a><OutputImage threadId="thread-a" messageId="assistant-a" source="/tmp/a.png" workspaceRoot="/Users/test/demo" alt="A" /></div>
      <section className="delete-thread-dialog" aria-hidden="false">lower delete dialog</section>
    </OutputImageProvider>
  </>);
  const trigger = screen.getByRole('button', { name: '打开图片：A' });
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = screen.getByRole('dialog', { name: 'A' });
  const close = screen.getByRole('button', { name: '关闭图片' });
  assert.equal(document.activeElement, close);
  assert.equal(document.querySelector('.app-shell')?.getAttribute('aria-hidden'), 'true');
  assert.equal(document.querySelector('.delete-thread-dialog')?.getAttribute('aria-hidden'), 'true');
  fireEvent.keyDown(window, { key: 'Tab' });
  assert.equal(document.activeElement, close);
  fireEvent.keyDown(window, { key: 'Escape' });
  assert.ok(screen.queryByRole('dialog', { name: 'A' }) === null);
  assert.equal(document.activeElement, trigger);
  assert.equal(document.querySelector('.app-shell')?.getAttribute('aria-hidden'), null);
  assert.equal(document.querySelector('.delete-thread-dialog')?.getAttribute('aria-hidden'), 'false');

  fireEvent.click(trigger);
  fireEvent.pointerDown(document.querySelector('.output-lightbox-backdrop')!, { bubbles: true });
  assert.ok(screen.queryByRole('dialog', { name: 'A' }) === null);
  view.unmount();
});

test('lightbox closes on authentication scope change and remains in-app sized for mobile', async () => {
  const props = { threadId: 'thread-a', messageId: 'assistant-a', source: '/tmp/a.png', workspaceRoot: '/Users/test/demo', alt: 'A' };
  const view = render(<OutputImageProvider scopeKey="signed-in:thread-a"><OutputImage {...props} /></OutputImageProvider>);
  fireEvent.click(screen.getByRole('button', { name: '打开图片：A' }));
  assert.ok(screen.getByRole('dialog', { name: 'A' }));
  view.rerender(<OutputImageProvider scopeKey="signed-out:new"><OutputImage {...props} /></OutputImageProvider>);
  assert.ok(screen.queryByRole('dialog', { name: 'A' }) === null);

  const styles = await import('node:fs/promises').then(({ readFile }) => readFile(new URL('../src/styles.css', import.meta.url), 'utf8'));
  assert.match(styles, /\.output-lightbox-backdrop\s*\{[^}]*position:\s*fixed/s);
  assert.match(styles, /\.output-lightbox-close\s*\{[^}]*width:\s*44px[^}]*height:\s*44px/s);
  assert.match(styles, /\.output-lightbox-stage img\s*\{[^}]*object-fit:\s*contain/s);
  assert.match(styles, /\.output-lightbox-dialog\s*\{[^}]*width:\s*100%/s);
  view.unmount();
});

test('source changes clear an image error and full-size modal failures show feedback', async () => {
  const firstProps = { threadId: 'thread-a', messageId: 'assistant-a', source: '/tmp/a.png', workspaceRoot: '/Users/test/demo', alt: 'A' };
  const view = render(<OutputImageProvider scopeKey="signed-in:thread-a"><OutputImage {...firstProps} /></OutputImageProvider>);
  const first = view.container.querySelector<HTMLImageElement>('.output-image-trigger img');
  assert.ok(first);
  await act(async () => { fireEvent.error(first); });
  assert.ok(screen.getByText('图片无法加载：A'));

  const secondProps = { ...firstProps, source: '/tmp/b.png', alt: 'B' };
  view.rerender(<OutputImageProvider scopeKey="signed-in:thread-a"><OutputImage {...secondProps} /></OutputImageProvider>);
  assert.ok(view.container.querySelector('.output-image-trigger img'));
  fireEvent.click(screen.getByRole('button', { name: '打开图片：B' }));
  const fullSize = view.container.querySelector<HTMLImageElement>('.output-lightbox-stage img');
  assert.ok(fullSize);
  await act(async () => { fireEvent.error(fullSize); });
  assert.ok(screen.getByText('图片无法加载，请关闭后重试。'));
  view.unmount();
});

test('markdown images and raster image links become thumbnails while unsafe links and code remain untouched', () => {
  const markdown = '![图](/tmp/output.png)\n\n[open](images/photo.webp?width=2) [page](notes.md)\n\n`![inline](/tmp/no.png)`\n\n```md\n![code](/tmp/no.png)\n```';
  const safe = (url: string, key: string, node: { tagName: string }) => node.tagName === 'img' && key === 'src' ? url : defaultUrlTransform(url);
  const view = render(<OutputImageProvider scopeKey="signed-in:thread-main"><ReactMarkdown urlTransform={safe} components={{
    img: ({ src, alt }) => <OutputImage threadId="thread-main" messageId="assistant-main" source={src || ''} workspaceRoot="/Users/test/demo" alt={alt || ''} />,
    a: ({ href, children, ...props }) => href && isRasterImageLink(href, '/Users/test/demo')
      ? <OutputImage threadId="thread-main" messageId="assistant-main" source={href} workspaceRoot="/Users/test/demo" alt={String(children || '')} />
      : <a href={href} {...props}>{children}</a>,
  }}>{markdown}</ReactMarkdown></OutputImageProvider>);
  assert.equal(view.container.querySelectorAll('.output-image-inline').length, 2);
  assert.equal(view.container.querySelectorAll('a[href="notes.md"]').length, 1);
  assert.equal(view.container.querySelectorAll('pre code').length, 1);
  assert.equal(view.container.querySelectorAll('pre .output-image-inline').length, 0);
  assert.equal(defaultUrlTransform('javascript:alert(1)'), '');
  assert.equal(containsMarkdownImage({ tagName: 'a', children: [{ tagName: 'strong', children: [{ tagName: 'img', children: [] }] }] }), true);
  view.unmount();
});
