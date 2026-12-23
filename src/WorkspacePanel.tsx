import { ArrowClockwise, ArrowLeft, CaretDown, ChatCircleDots, CircleNotch, File as FileIcon, FolderSimple, MagnifyingGlass, Plus, TerminalWindow, X } from '@phosphor-icons/react';
import React, { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ConnectionStatus, ThreadDetail, WorkspaceDirectory, WorkspaceEntry, WorkspaceFile } from '../shared/protocol';

const WorkspaceTerminal = lazy(() => import('./WorkspaceTerminal'));

export type PanelTab = 'home' | 'side' | 'files' | 'terminal';
const TAB_TITLES: Record<PanelTab, string> = { home: '新标签页', side: '侧边聊天', files: '文件', terminal: '终端' };
type DirectoryState = { status: 'loading' | 'loaded' | 'error'; directory?: WorkspaceDirectory; error?: string };
const MAX_DIRECTORY_CACHE_ENTRIES = 64;
const MAX_TREE_DEPTH = 8;
const WIDTH_KEY = 'mac-chat-workspace-width';

function usePanelWidth(overlay: boolean) {
  const [viewport, setViewport] = useState(() => window.innerWidth);
  const [preferred, setPreferred] = useState(() => {
    try {
      const saved = Number(window.localStorage.getItem(WIDTH_KEY));
      if (Number.isFinite(saved) && saved > 0) return saved;
    } catch { /* Storage may be unavailable. */ }
    return overlay ? 440 : 360;
  });
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const min = Math.min(300, Math.floor(viewport / 2));
  const max = Math.floor(viewport * 2 / 3);
  const clamp = (value: number) => Math.min(max, Math.max(min, Math.round(value)));
  const width = clamp(preferred);
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  function commit(value: number) {
    const next = clamp(value);
    setPreferred(next);
    try { window.localStorage.setItem(WIDTH_KEY, String(next)); } catch { /* Session only. */ }
  }

  const handle = <div className="workspace-resizer" role="separator" tabIndex={0}
    aria-label="调整侧面板宽度" aria-controls="workspace-panel" aria-orientation="vertical"
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} aria-valuetext={width + ' 像素'}
    onPointerDown={(event) => {
      if (!event.isPrimary || event.button > 0 || drag.current) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      drag.current = { id: event.pointerId, x: event.clientX, width };
    }}
    onPointerMove={(event) => {
      const start = drag.current;
      if (start?.id === event.pointerId) setPreferred(clamp(start.width + start.x - event.clientX));
    }}
    onPointerUp={(event) => {
      const start = drag.current;
      if (start?.id !== event.pointerId) return;
      drag.current = null;
      commit(start.width + start.x - event.clientX);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onPointerCancel={() => { drag.current = null; }}
    onKeyDown={(event) => {
      const next = event.key === 'ArrowLeft' ? width + 16 : event.key === 'ArrowRight' ? width - 16
        : event.key === 'Home' ? min : event.key === 'End' ? max : null;
      if (next === null) return;
      event.preventDefault();
      commit(next);
    }} />;
  return { width, handle };
}

function cacheDirectoryState(current: Record<string, DirectoryState>, path: string, state: DirectoryState) {
  const next = { ...current };
  delete next[path];
  next[path] = state;
  while (Object.keys(next).length > MAX_DIRECTORY_CACHE_ENTRIES) {
    const oldest = Object.keys(next).find((key) => key !== '');
    if (oldest === undefined) break;
    delete next[oldest];
  }
  return next;
}

type WorkspacePanelProps = {
  tab: PanelTab;
  setTab: (tab: PanelTab) => void;
  sideChat: React.ReactNode;
  selectedId: string | null;
  selectedThread: ThreadDetail | null;
  status: ConnectionStatus | null;
  theme: 'light' | 'dark';
  overlay: boolean;
  panelRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  loadDirectory: (id: string, path: string, signal: AbortSignal) => Promise<WorkspaceDirectory>;
  loadFile: (id: string, path: string, signal: AbortSignal) => Promise<WorkspaceFile>;
};

function formatSize(size: number | undefined) {
  if (size === undefined) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(size < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function focusableWithin(root: HTMLElement) {
  return [...root.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled), input:not(:disabled), textarea:not(:disabled), summary, a[href], [tabindex]:not([tabindex="-1"])')]
    .filter((element) => element.tabIndex >= 0 && !element.hidden && !element.closest('[hidden], [inert]') && element.getAttribute('aria-hidden') !== 'true');
}

export default function WorkspacePanel({
  tab, setTab, sideChat,
  selectedId,
  selectedThread,
  status,
  theme,
  overlay,
  panelRef,
  onClose,
  loadDirectory,
  loadFile,
}: WorkspacePanelProps) {
  const { width, handle } = usePanelWidth(overlay);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const tabButtonRefs = useRef<Partial<Record<PanelTab, HTMLButtonElement | null>>>({});
  const [openTabs, setOpenTabs] = useState<PanelTab[]>(() => [tab]);
  const [search, setSearch] = useState('');
  useEffect(() => setOpenTabs((current) => current.includes(tab) ? current : [...current, tab]), [tab]);

  function openTab(next: PanelTab) {
    setOpenTabs((current) => current.includes(next) ? current : [...current, next]);
    setTab(next);
  }

  function closeTab(closed: PanelTab) {
    const remaining = openTabs.filter((item) => item !== closed);
    if (!remaining.length) {
      setOpenTabs(['home']);
      setTab('home');
      return;
    }
    setOpenTabs(remaining);
    if (tab === closed) setTab(remaining[Math.min(openTabs.indexOf(closed), remaining.length - 1)]!);
  }

  const [directoryStates, setDirectoryStates] = useState<Record<string, DirectoryState>>({});
  const directoryStatesRef = useRef(directoryStates);
  directoryStatesRef.current = directoryStates;
  const fileScope = `${selectedId || ''}\u0000${selectedThread?.cwd || ''}\u0000${status?.connected ? 'connected' : 'disconnected'}\u0000${status?.transport || ''}`;
  const fileScopeRef = useRef(fileScope);
  fileScopeRef.current = fileScope;
  const [directoryOwner, setDirectoryOwner] = useState<string | null>(null);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set());
  const [filePreview, setFilePreview] = useState<{ id: string; path: string; file: WorkspaceFile; scope: string } | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState('');
  const fileGeneration = useRef(0);
  const fileRequests = useRef(new Map<string, AbortController>());
  const fileRequestKey = useRef(0);
  const currentThreadId = selectedId;
  const fileSessionReady = Boolean(currentThreadId && selectedThread?.id === currentThreadId && status?.connected && status.transport !== 'ssh');
  const filesUnavailable = Boolean(status?.transport === 'ssh');

  const abortFileRequests = useCallback(() => {
    fileGeneration.current += 1;
    for (const controller of fileRequests.current.values()) controller.abort();
    fileRequests.current.clear();
  }, []);

  useEffect(() => {
    abortFileRequests();
    setDirectoryOwner(fileScope);
    directoryStatesRef.current = {};
    setDirectoryStates({});
    setExpandedPaths(new Set());
    setFilePreview(null);
    setFileLoading(false);
    setFileError('');
  }, [fileScope, abortFileRequests]);

  useEffect(() => () => {
    abortFileRequests();
  }, [abortFileRequests]);

  const requestDirectory = useCallback(async (threadId: string, path: string, force = false) => {
    if (tab !== 'files' || !status?.connected || status.transport === 'ssh' || threadId !== selectedId) return;
    const cached = directoryStatesRef.current[path];
    if (!force && (cached?.status === 'loading' || cached?.status === 'loaded')) return;
    const key = `directory:${path}`;
    fileRequests.current.get(key)?.abort();
    const controller = new AbortController();
    const generation = fileGeneration.current;
    const scope = fileScope;
    fileRequests.current.set(key, controller);
    const nextLoading = cacheDirectoryState(directoryStatesRef.current, path, { ...cached, status: 'loading', error: undefined });
    directoryStatesRef.current = nextLoading;
    setDirectoryStates(nextLoading);
    try {
      const directory = await loadDirectory(threadId, path, controller.signal);
      if (controller.signal.aborted || generation !== fileGeneration.current || threadId !== selectedId || scope !== fileScopeRef.current) return;
      const next = cacheDirectoryState(directoryStatesRef.current, path, { status: 'loaded', directory });
      directoryStatesRef.current = next;
      setDirectoryStates(next);
    } catch (reason) {
      if (controller.signal.aborted || generation !== fileGeneration.current || threadId !== selectedId || scope !== fileScopeRef.current) return;
      const error = reason instanceof Error ? reason.message : '无法读取此目录，请重试。';
      const next = cacheDirectoryState(directoryStatesRef.current, path, { status: 'error', directory: cached?.directory, error });
      directoryStatesRef.current = next;
      setDirectoryStates(next);
    } finally {
      if (fileRequests.current.get(key) === controller) fileRequests.current.delete(key);
    }
  }, [fileScope, loadDirectory, selectedId, status?.connected, status?.transport, tab]);

  useEffect(() => {
    if (tab === 'files') {
      if (fileSessionReady && selectedId) void requestDirectory(selectedId, '');
      return;
    }
    abortFileRequests();
    const settled = Object.fromEntries(Object.entries(directoryStatesRef.current).filter(([, state]) => state.status !== 'loading'));
    directoryStatesRef.current = settled;
    setDirectoryStates(settled);
    setExpandedPaths((current) => new Set([...current].filter((path) => settled[path]?.status === 'loaded')));
    setFileLoading(false);
    setFileError('');
  }, [tab, fileSessionReady, selectedId, requestDirectory, abortFileRequests]);

  const requestFile = useCallback(async (path: string) => {
    if (!selectedId || !fileSessionReady) return;
    const key = `file:${fileRequestKey.current++}`;
    for (const [requestKey, controller] of fileRequests.current) {
      if (requestKey.startsWith('file:')) { controller.abort(); fileRequests.current.delete(requestKey); }
    }
    const controller = new AbortController();
    const generation = fileGeneration.current;
    const scope = fileScope;
    fileRequests.current.set(key, controller);
    const threadId = selectedId;
    setFilePreview(null);
    setFileError('');
    setFileLoading(true);
    try {
      const file = await loadFile(threadId, path, controller.signal);
      if (controller.signal.aborted || generation !== fileGeneration.current || threadId !== selectedId || scope !== fileScopeRef.current) return;
      setFilePreview({ id: threadId, path, file, scope });
    } catch (reason) {
      if (controller.signal.aborted || generation !== fileGeneration.current || threadId !== selectedId || scope !== fileScopeRef.current) return;
      setFileError(reason instanceof Error ? reason.message : '无法读取此文件。文件可能过大、属于二进制内容，或暂时不可访问。');
    } finally {
      if (fileRequests.current.get(key) === controller) fileRequests.current.delete(key);
      if (!controller.signal.aborted && generation === fileGeneration.current) setFileLoading(false);
    }
  }, [fileScope, fileSessionReady, loadFile, selectedId]);

  useEffect(() => {
    if (!overlay || !panelRef.current) return;
    closeButtonRef.current?.focus();
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        if (event.defaultPrevented) return;
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab' || !panelRef.current) return;
      const items = focusableWithin(panelRef.current);
      if (!items.length) { event.preventDefault(); return; }
      const first = items[0];
      const last = items.at(-1)!;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [overlay, panelRef, onClose]);

  useLayoutEffect(() => {
    if (overlay) closeButtonRef.current?.focus();
  }, [overlay]);

  const currentDirectories = directoryOwner === fileScope ? directoryStates : {};
  const rootDirectory = currentDirectories[''];
  const currentFile = filePreview?.id === selectedId && filePreview.scope === fileScope ? filePreview : null;

  function toggleDirectory(path: string) {
    setExpandedPaths((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else {
        next.add(path);
        while (next.size > MAX_DIRECTORY_CACHE_ENTRIES) {
          const oldest = next.values().next().value as string | undefined;
          if (oldest === undefined) break;
          next.delete(oldest);
        }
      }
      return next;
    });
    if (!expandedPaths.has(path) && selectedId) void requestDirectory(selectedId, path);
  }

  function renderTree(entries: WorkspaceEntry[], depth = 0): React.ReactNode {
    if (!entries.length) return <p className="workspace-empty-note">此目录为空。</p>;
    return <ul className="workspace-tree-group" aria-label={depth === 0 ? '工作区文件' : undefined}>
      {entries.map((entry) => {
        const isDirectory = entry.kind === 'directory';
        const depthLimited = isDirectory && depth >= MAX_TREE_DEPTH;
        const expanded = expandedPaths.has(entry.path);
        const childState = currentDirectories[entry.path];
        return <li className="workspace-tree-node" key={entry.path}>
          <button
            type="button"
            className={`workspace-tree-row ${isDirectory ? 'is-directory' : 'is-file'}`}
            aria-expanded={isDirectory && !depthLimited ? expanded : undefined}
            disabled={depthLimited}
            title={entry.path}
            style={{ paddingInlineStart: 10 + depth * 14 }}
            onClick={() => isDirectory ? !depthLimited && toggleDirectory(entry.path) : void requestFile(entry.path)}
          >
            {isDirectory ? <><CaretDown className={expanded ? '' : 'is-collapsed'} size={14} /><FolderSimple size={16} /><span>{entry.name}</span></> : <><FileIcon size={16} /><span>{entry.name}</span>{entry.size !== undefined && <small>{formatSize(entry.size)}</small>}</>}
          </button>
          {depthLimited && <p className="workspace-depth-limit">已达到浏览深度上限。</p>}
          {isDirectory && expanded && !depthLimited && <ul className="workspace-tree-children">
            {childState?.status === 'loading' && <p className="workspace-tree-state" role="status"><CircleNotch className="spin" size={14} />正在读取…</p>}
            {childState?.status === 'error' && <div className="workspace-tree-error" role="alert"><span>{childState.error}</span><button type="button" onClick={() => selectedId && void requestDirectory(selectedId, entry.path, true)}>重试</button></div>}
            {childState?.directory && <>{renderTree(childState.directory.entries, depth + 1)}{childState.directory.truncated && <p className="workspace-truncated">目录条目较多，仅显示前一部分。</p>}</>}
          </ul>}
        </li>;
      })}
    </ul>;
  }

  function refreshFiles() {
    if (!selectedId || !fileSessionReady) return;
    abortFileRequests();
    directoryStatesRef.current = {};
    setDirectoryStates({});
    setDirectoryOwner(fileScope);
    setExpandedPaths(new Set());
    setFilePreview(null);
    setFileError('');
    void requestDirectory(selectedId, '', true);
  }

  // Streaming messages in the main conversation must not rebuild an unchanged
  // (potentially large) file tree on every delta.
  const fileTree = useMemo(() => rootDirectory?.directory ? renderTree(rootDirectory.directory.entries) : null,
    [rootDirectory?.directory, currentDirectories, expandedPaths, requestDirectory, requestFile, selectedId]);

  return <>
    {overlay && <div className="workspace-backdrop" aria-hidden="true" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }} />}
    <aside
      ref={panelRef}
      id="workspace-panel"
      style={{ width }}
      className={`workspace-panel ${overlay ? 'is-overlay' : 'is-rail'}`}
      aria-label="侧面板"
      role={overlay ? 'dialog' : 'complementary'}
      aria-modal={overlay ? 'true' : undefined}
      tabIndex={-1}
    >
      <header className="workspace-header">
        <div className="workspace-tabs" role="tablist" aria-label="侧面板内容" onKeyDown={(event) => {
          const current = event.target instanceof HTMLElement ? event.target.dataset.workspaceTab as PanelTab | undefined : undefined;
          if (!current) return;
          const index = openTabs.indexOf(current);
          const nextIndex = event.key === 'ArrowRight' ? (index + 1) % openTabs.length
            : event.key === 'ArrowLeft' ? (index + openTabs.length - 1) % openTabs.length
              : event.key === 'Home' ? 0 : event.key === 'End' ? openTabs.length - 1 : -1;
          if (nextIndex < 0) return;
          event.preventDefault();
          const next = openTabs[nextIndex]!;
          setTab(next);
          tabButtonRefs.current[next]?.focus();
        }}>
          {openTabs.map((item) => <div className={`workspace-tab ${tab === item ? 'is-selected' : ''}`} key={item}>
            <button ref={(element) => { tabButtonRefs.current[item] = element; }} type="button"
              id={`workspace-${item}-tab`} data-workspace-tab={item} role="tab" tabIndex={tab === item ? 0 : -1}
              aria-selected={tab === item} aria-controls={`workspace-${item}-panel`} onClick={() => setTab(item)}>
              {item === 'home' && <Plus size={15} />}<span>{TAB_TITLES[item]}</span>
            </button>
            <button type="button" className="workspace-tab-close" aria-label={`关闭${TAB_TITLES[item]}标签页`} onClick={() => closeTab(item)}><X size={13} /></button>
          </div>)}
          <button type="button" className="workspace-new-tab" aria-label="新建标签页" title="新建标签页" onClick={() => openTab('home')}><Plus size={17} /></button>
        </div>
        <button ref={closeButtonRef} className="icon-button workspace-close" type="button" aria-label="关闭侧面板" title="关闭侧面板" onClick={onClose}><X size={18} /></button>
      </header>

      <section id="workspace-home-panel" className="workspace-content workspace-home" role="tabpanel" aria-labelledby="workspace-home-tab" hidden={tab !== 'home'}>
        <div className="workspace-home-content">
          <form className="workspace-home-search" onSubmit={(event) => {
            event.preventDefault();
            const value = search.trim();
            if (!value) return;
            if (/^https?:\/\//i.test(value)) {
              window.open(value, '_blank', 'noopener,noreferrer');
            } else {
              openTab('files');
              void requestFile(value);
            }
          }}>
            <MagnifyingGlass size={16} />
            <input value={search} onChange={(event) => setSearch(event.target.value)} aria-label="打开文件路径或输入 URL" placeholder="打开文件路径或输入 URL" />
          </form>
          <div className="workspace-home-label">打开</div>
          <div className="workspace-home-cards">
            <button type="button" onClick={() => openTab('files')}><FolderSimple size={19} /><span>文件</span></button>
            <button type="button" onClick={() => openTab('side')}><ChatCircleDots size={19} /><span>侧边聊天</span></button>
            <button type="button" onClick={() => openTab('terminal')}><TerminalWindow size={19} /><span>终端</span></button>
          </div>
        </div>
      </section>

      <section id="workspace-side-panel" className="workspace-content side-chat" role="tabpanel" aria-labelledby="workspace-side-tab" hidden={tab !== 'side'}>
        {tab === 'side' && sideChat}
      </section>

      <section id="workspace-files-panel" className="workspace-content workspace-files-content" role="tabpanel" aria-labelledby="workspace-files-tab" hidden={tab !== 'files'}>
        {!selectedId || !selectedThread ? <div className="workspace-empty-state">请先在主窗口选择并加载一个会话，再查看它的工作区文件。</div> : filesUnavailable ? <div className="workspace-empty-state">文件树只支持本机 Codex 连接。当前 SSH 连接不会读取 Web 主机上的文件。</div> : !status?.connected ? <div className="workspace-empty-state">Mac 未连接。重新连接后即可浏览当前会话的工作区。</div> : <>
          {fileSessionReady && <div className="workspace-files-body">
            {currentFile ? <div className="workspace-file-preview">
              <div className="workspace-file-head"><button type="button" className="workspace-back-button" onClick={() => { setFilePreview(null); setFileError(''); }}><ArrowLeft size={15} />文件树</button><span title={currentFile.path}>{currentFile.path}</span></div>
              <pre aria-label={`文件预览 ${currentFile.path}`}>{currentFile.file.content}</pre>
              <small>{formatSize(currentFile.file.size)}</small>
            </div> : <>
              {fileLoading && <div className="workspace-state" role="status"><CircleNotch className="spin" size={16} />正在读取文件…</div>}
              {fileError && <div className="workspace-error" role="alert"><span>{fileError}</span><button type="button" onClick={() => setFileError('')}>关闭</button></div>}
              {rootDirectory?.status === 'loading' && <div className="workspace-state" role="status"><CircleNotch className="spin" size={16} />正在读取工作区…</div>}
              {rootDirectory?.status === 'error' && <div className="workspace-error" role="alert"><span>{rootDirectory.error}</span><button type="button" onClick={refreshFiles}>重试</button></div>}
              {rootDirectory?.directory && <>{fileTree}{rootDirectory.directory.truncated && <p className="workspace-truncated">目录条目较多，仅显示前一部分。</p>}</>}
              {!rootDirectory && <p className="workspace-empty-note">打开“文件”页签后读取工作区。</p>}
            </>}
          </div>}
          <button type="button" className="icon-button workspace-refresh" aria-label="刷新文件树" title="刷新文件树" onClick={refreshFiles} disabled={!fileSessionReady}><ArrowClockwise size={17} /></button>
        </>}
      </section>
      {openTabs.includes('terminal') && <section id="workspace-terminal-panel" className="workspace-content" role="tabpanel" aria-labelledby="workspace-terminal-tab" hidden={tab !== 'terminal'}>
        {!selectedId || !selectedThread ? <div className="workspace-empty-state">请选择并加载一个主会话。</div>
          : filesUnavailable || !status?.connected ? <div className="workspace-empty-state">终端需要本机 Codex 连接。</div>
            : <Suspense fallback={<div className="workspace-state">正在打开终端…</div>}><WorkspaceTerminal key={`${selectedId}:${selectedThread.cwd}`} threadId={selectedId} active={tab === 'terminal'} theme={theme} /></Suspense>}
      </section>}
      {handle}
    </aside>
  </>;
}
