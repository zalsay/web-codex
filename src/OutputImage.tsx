import { X } from '@phosphor-icons/react';
import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { appPath } from './appPath';

type ImageSource = { src: string; remote: boolean } | { src: null; remote: false; reason: string };
type OpenImage = {
  owner: string;
  scopeKey: string;
  src: string;
  alt: string;
  caption: string;
  trigger: HTMLElement;
};
type OutputImageContextValue = {
  scopeKey: string;
  open: (image: OpenImage) => void;
  closeOwner: (owner: string) => void;
};

const OutputImageContext = createContext<OutputImageContextValue | null>(null);
let nextImageOwner = 0;

export function containsMarkdownImage(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const candidate = node as { tagName?: unknown; children?: unknown[] };
  if (candidate.tagName === 'img') return true;
  return Array.isArray(candidate.children) && candidate.children.some(containsMarkdownImage);
}

function hasBlockedUrlPrefix(source: string) {
  return /^(?:javascript|data|vbscript|blob):/i.test(source) || source.startsWith('//');
}

function localSource(source: string) {
  return source.startsWith('file:///') || source.startsWith('sandbox:/')
    || source.startsWith('/') || source.startsWith('./') || source.startsWith('../')
    || /^[A-Za-z]:[\\/]/.test(source)
    || (!/^[A-Za-z][A-Za-z\d+.-]*:/.test(source) && !source.startsWith('#') && !source.startsWith('?'));
}

function isHttpsSource(source: string) {
  try { return new URL(source).protocol === 'https:'; } catch { return false; }
}

function isAllowedHttpsImageSource(source: string) {
  try {
    const url = new URL(source);
    return url.protocol === 'https:' && !/^\/api(?:\/|$)/i.test(url.pathname);
  } catch { return false; }
}

function normalizePath(path: string) {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

function isAllowedLocalRoot(source: string, workspaceRoot?: string) {
  let path: string;
  try {
    if (/^file:\/\/\//i.test(source)) path = decodeURIComponent(new URL(source).pathname);
    else if (/^sandbox:\//i.test(source)) path = decodeURIComponent(source.slice('sandbox:/'.length).split(/[?#]/, 1)[0] || '');
    else path = decodeURIComponent(source.split(/[?#]/, 1)[0] || '');
  } catch { return false; }
  const root = source.startsWith('/') || /^file:\/\/\//i.test(source) || /^sandbox:\//i.test(source)
    ? normalizePath(path)
    : normalizePath(`${workspaceRoot || '/__invalid_workspace__'}/${path}`);
  const normalizedWorkspace = workspaceRoot ? normalizePath(workspaceRoot) : null;
  const isSystemTemp = /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T(?:\/|$)/.test(root);
  return Boolean(
    normalizedWorkspace && (root === normalizedWorkspace || root.startsWith(`${normalizedWorkspace}/`))
    || root === '/tmp' || root.startsWith('/tmp/')
    || root === '/private/tmp' || root.startsWith('/private/tmp/')
    || isSystemTemp,
  );
}

function hasRasterExtension(source: string) {
  return /\.(?:png|jpe?g|gif|webp)$/i.test(source.replace(/[?#].*$/, ''));
}

export function isOutputImageSource(source: string, workspaceRoot?: string) {
  if (!source || hasBlockedUrlPrefix(source)) return false;
  if (isHttpsSource(source)) return isAllowedHttpsImageSource(source);
  if (/^(?:file:\/\/\/|sandbox:\/)/i.test(source)) return isAllowedLocalRoot(source, workspaceRoot);
  if (/^https?:/i.test(source) || /^[A-Za-z][A-Za-z\d+.-]*:/.test(source) && !/^[A-Za-z]:[\\/]/.test(source)) return false;
  return localSource(source) && !/^\/?api\//i.test(source) && isAllowedLocalRoot(source, workspaceRoot);
}

export function isRasterImageLink(source: string, workspaceRoot?: string) {
  if (!hasRasterExtension(source) || hasBlockedUrlPrefix(source) || source.startsWith('//')) return false;
  if (/^https?:/i.test(source) || /^[A-Za-z][A-Za-z\d+.-]*:/.test(source) && !/^(?:file:\/\/\/|sandbox:\/)/i.test(source) && !/^[A-Za-z]:[\\/]/.test(source)) {
    return isHttpsSource(source) && isAllowedHttpsImageSource(source);
  }
  return localSource(source);
}

export function resolveOutputImageSource(threadId: string, messageId: string, originalSource: string, origin = window.location.origin, workspaceRoot?: string): ImageSource {
  if (isHttpsSource(originalSource) && isAllowedHttpsImageSource(originalSource)) return { src: originalSource, remote: true };
  if (!threadId || !messageId || !isOutputImageSource(originalSource, workspaceRoot)) {
    return { src: null, remote: false, reason: '此图片来源不受支持。' };
  }
  const endpoint = new URL(appPath(`/api/threads/${encodeURIComponent(threadId)}/image`), origin);
  endpoint.searchParams.set('messageId', messageId);
  endpoint.searchParams.set('src', originalSource);
  return { src: `${endpoint.pathname}${endpoint.search}`, remote: false };
}

function imageFilename(source: string) {
  const withoutSuffix = source.replace(/[?#].*$/, '').replace(/\\/g, '/');
  const name = withoutSuffix.split('/').filter(Boolean).at(-1) || source;
  try { return decodeURIComponent(name); } catch { return name; }
}

function focusableWithin(root: HTMLElement) {
  return [...root.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])')]
    .filter((element) => element.tabIndex >= 0 && !element.hidden && !element.closest('[hidden], [inert]'));
}

export function OutputImageProvider({ children, scopeKey }: { children: React.ReactNode; scopeKey: string }) {
  const [activeImage, setActiveImage] = useState<OpenImage | null>(null);
  const [lightboxFailed, setLightboxFailed] = useState(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const visibleImage = activeImage?.scopeKey === scopeKey ? activeImage : null;

  useEffect(() => {
    setActiveImage((current) => current?.scopeKey === scopeKey ? current : null);
  }, [scopeKey]);

  const open = useCallback((image: OpenImage) => {
    restoreFocus.current = null;
    setLightboxFailed(false);
    setActiveImage(image);
  }, []);
  const closeOwner = useCallback((owner: string) => {
    setActiveImage((current) => current?.owner === owner ? null : current);
  }, []);
  const dismiss = useCallback(() => {
    restoreFocus.current = visibleImage?.trigger || null;
    setLightboxFailed(false);
    setActiveImage(null);
  }, [visibleImage]);

  useLayoutEffect(() => {
    if (visibleImage) closeButton.current?.focus();
  }, [visibleImage]);

  useEffect(() => {
    if (!visibleImage) {
      const target = restoreFocus.current;
      if (target?.isConnected) target.focus();
      restoreFocus.current = null;
      return;
    }
    const previous = [...document.querySelectorAll<HTMLElement>('.app-shell, .delete-thread-dialog')].map((element) => ({
      element,
      inert: element.inert,
      ariaHidden: element.getAttribute('aria-hidden'),
    }));
    for (const { element } of previous) {
      element.inert = true;
      element.setAttribute('aria-hidden', 'true');
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        dismiss();
        return;
      }
      if (event.key !== 'Tab') return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      const dialog = document.querySelector<HTMLElement>('.output-lightbox-dialog');
      if (!dialog) return;
      const items = focusableWithin(dialog);
      if (!items.length) { dialog.focus(); return; }
      const first = items[0]!;
      const last = items.at(-1)!;
      if (event.shiftKey && document.activeElement === first) last.focus();
      else if (!event.shiftKey && document.activeElement === last) first.focus();
      else if (!dialog.contains(document.activeElement)) first.focus();
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      for (const { element, inert, ariaHidden } of previous) {
        element.inert = inert;
        if (ariaHidden === null) element.removeAttribute('aria-hidden');
        else element.setAttribute('aria-hidden', ariaHidden);
      }
    };
  }, [visibleImage, dismiss]);

  const contextValue = useMemo(() => ({ scopeKey, open, closeOwner }), [scopeKey, open, closeOwner]);
  return <OutputImageContext.Provider value={contextValue}>
    {children}
    {visibleImage && <div className="output-lightbox-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) dismiss(); }}>
      <section className="output-lightbox-dialog" role="dialog" aria-modal="true" aria-label={visibleImage.alt || visibleImage.caption} tabIndex={-1}>
        <header className="output-lightbox-header"><span title={visibleImage.caption}>{visibleImage.caption}</span><button ref={closeButton} type="button" className="output-lightbox-close" aria-label="关闭图片" title="关闭图片" onClick={dismiss}><X size={21} /></button></header>
        <div className="output-lightbox-stage">{lightboxFailed ? <p className="output-lightbox-error" role="status">图片无法加载，请关闭后重试。</p> : <img src={visibleImage.src} alt={visibleImage.alt} referrerPolicy="no-referrer" decoding="async" onError={() => setLightboxFailed(true)} />}</div>
      </section>
    </div>}
  </OutputImageContext.Provider>;
}

export function OutputImage({ threadId, messageId, source, workspaceRoot = '', alt = '' }: { threadId: string; messageId: string; source: string; workspaceRoot?: string; alt?: string }) {
  const context = useContext(OutputImageContext);
  const stateKey = `${threadId}\u0000${messageId}\u0000${workspaceRoot}\u0000${source}`;
  const [imageState, setImageState] = useState<{ key: string; status: 'loading' | 'loaded' | 'error' }>(() => ({ key: stateKey, status: isOutputImageSource(source, workspaceRoot) ? 'loading' : 'error' }));
  const status = imageState.key === stateKey ? imageState.status : isOutputImageSource(source, workspaceRoot) ? 'loading' : 'error';
  const owner = useRef('');
  if (!owner.current) owner.current = `output-image-${++nextImageOwner}`;
  const resolution = resolveOutputImageSource(threadId, messageId, source, window.location.origin, workspaceRoot);
  const caption = alt || imageFilename(source);
  const closeOwner = context?.closeOwner;

  useEffect(() => () => closeOwner?.(owner.current), [closeOwner, source, threadId, messageId, workspaceRoot]);

  if (!context || !resolution.src) {
    return <span className="output-image-fallback" role="status">图片暂不可用：{caption}</span>;
  }

  return <span className="output-image-inline" data-output-image="true">
    {status === 'error' ? <span className="output-image-fallback" role="status">图片无法加载：{caption}</span> : <>
      <button type="button" className="output-image-trigger" aria-label={`打开图片：${caption}`} title={`打开图片：${caption}`} onClick={(event) => context.open({
        owner: owner.current,
        scopeKey: context.scopeKey,
        src: resolution.src!,
        alt,
        caption,
        trigger: event.currentTarget,
      })}>
        <img
          src={resolution.src}
          alt={alt}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={() => setImageState({ key: stateKey, status: 'loaded' })}
          onError={() => setImageState({ key: stateKey, status: 'error' })}
        />
        {status === 'loading' && <span className="output-image-loading" role="status">正在加载图片…</span>}
      </button>
      <span className="output-image-caption">{caption}</span>
    </>}
  </span>;
}
