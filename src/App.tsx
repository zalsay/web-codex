import {
  ArrowClockwise,
  ArrowBendUpLeft,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChatCircleDots,
  CaretDown,
  CaretUp,
  CircleNotch,
  ClockCounterClockwise,
  Code,
  Copy,
  DotsThree,
  FolderSimple,
  File as FileIcon,
  GearSix,
  Image as ImageIcon,
  ImageSquare,
  List,
  MagnifyingGlass,
  Microphone,
  Paperclip,
  PencilSimple,
  Plus,
  Queue as QueueIcon,
  ShieldCheck,
  SidebarSimple,
  Stop,
  Sun,
  TerminalWindow,
  Trash,
  X,
  Moon,
} from '@phosphor-icons/react';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkCitations } from './remarkCitations';
import CitationBadge from './CitationBadge';
import { DEFAULT_PERMISSION_MODE, isPermissionMode, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE, MAX_MESSAGE_ATTACHMENT_BYTES, type Approval, type ChatMessage, type ConnectionStatus, type ModelOption, type PermissionMode, type QueuedMessage, type ServerEvent, type ServiceTierForTurn, type ThreadDetail, type ThreadList, type ThreadStatusList, type ThreadStatusSummary, type ThreadSummary, type UploadedAttachment, type WorkspaceDirectory, type WorkspaceFile } from '../shared/protocol';
import { copyTextToClipboard } from './clipboard';
import { isReconnectProgress, isTurnActivity } from '../shared/protocol';
import { appBasePath, appPath, isPortalAppPath } from './appPath';
import { splitVisualizationMessage } from '../shared/visualization';
import { MessageVisualization } from './MessageVisualization';
import { MermaidDiagram } from './MermaidDiagram';
import { containsMarkdownImage, isRasterImageLink, isOutputImageSource, OutputImage, OutputImageProvider } from './OutputImage';
import WorkspacePanel, { type PanelTab } from './WorkspacePanel';
import SwipeableThreadRow from './SwipeableThreadRow';
import ProjectPicker from './ProjectPicker';

type AuthState = 'checking' | 'signed-in' | 'signed-out';
type ThemePreference = 'light' | 'dark' | 'system';
type Theme = Exclude<ThemePreference, 'system'>;
type ApiError = Error & { status?: number; code?: string };
type ApiInit = Omit<RequestInit, 'body'> & { body?: unknown };
type DraftAttachment = {
  key: string;
  attempt: number;
  file: File;
  status: 'uploading' | 'ready' | 'failed';
  uploaded?: UploadedAttachment;
  previewUrl?: string;
  error?: string;
};

type PendingSubmission = {
  id: string;
  queueId?: string;
  text: string;
  attachments: UploadedAttachment[];
  baselineMessageIds: string[];
  threadId: string | null;
  status: 'sending' | 'sent' | 'failed' | 'uncertain';
  confirmed: boolean;
  completed: boolean;
  observedActive: boolean;
};

type InterruptState = { turnId: string; status: 'sending' | 'waiting' | 'failed'; message?: string };

type DeleteConfirmation = {
  thread: ThreadSummary;
  generation: number;
  trigger: HTMLButtonElement;
};

let nextDraftAttachmentKey = 0;
let nextPendingSubmissionId = 0;
const PREVIEWABLE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_CONCURRENT_ATTACHMENT_UPLOADS = 3;
const MAX_DELETED_THREAD_IDS = 256;
const MAX_VISIBLE_MESSAGES = 10;
const DEFAULT_MESSAGE_WIDTH = 860;
const MODEL_PREFERENCE_STORAGE_KEY = 'mac-chat-model-preference';

type ThreadWithComposer = ThreadDetail;
type ModelPreference = { model: string; effort: string; serviceTierForTurn?: ServiceTierForTurn };
type SpeechRecognitionResultEvent = { results: ArrayLike<ArrayLike<{ transcript: string }>> };
type BrowserSpeechRecognition = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionResultEvent) => void) | null;
  onend: (() => void) | null;
  onerror?: ((event: { error?: string }) => void) | null;
  start: () => void;
  stop: () => void;
};

function parseModelPreference(): ModelPreference | null {
  try {
    const value = safelyGetStoredValue(MODEL_PREFERENCE_STORAGE_KEY);
    if (!value) return null;
    const parsed = JSON.parse(value) as Partial<ModelPreference>;
    return typeof parsed.model === 'string' && typeof parsed.effort === 'string'
      ? { model: parsed.model, effort: parsed.effort, ...(parsed.serviceTierForTurn === 'default' || parsed.serviceTierForTurn === 'priority' ? { serviceTierForTurn: parsed.serviceTierForTurn } : {}) }
      : null;
  } catch { return null; }
}

function formatEffort(effort: string) {
  const labels: Record<string, string> = {
    none: 'None',
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'Extra High',
    max: 'Max',
  };
  return Object.hasOwn(labels, effort) ? labels[effort] : effort;
}

function supportsFastMode(model?: ModelOption) {
  return Boolean(model?.serviceTiers?.some((tier) => tier.id === 'priority'));
}

function defaultEffortForModel(option: ModelOption) {
  return option.supportedReasoningEfforts.some((item) => item.reasoningEffort === option.defaultReasoningEffort)
    ? option.defaultReasoningEffort
    : option.supportedReasoningEfforts[0]?.reasoningEffort || '';
}

function usePopupDismissal(open: boolean, close: () => void, trigger: React.RefObject<HTMLElement | null>, popup: React.RefObject<HTMLElement | null>, restoreFocusOnOutside = false) {
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !popup.current?.contains(target)) {
        close();
        if (restoreFocusOnOutside) trigger.current?.focus();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); close(); trigger.current?.focus(); }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKeyDown); };
  }, [open, close, trigger, popup, restoreFocusOnOutside]);
}

type ModelPickerProps = {
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  title: string;
  dialogLabel: string;
  triggerLabel: string;
  options: ModelOption[];
  loading: boolean;
  loadError: string;
  reload: () => Promise<void>;
  selectedModel?: ModelOption;
  unavailableModel?: string;
  effort: string;
  serviceTier?: ServiceTierForTurn;
  disabled: boolean;
  onSelect: (option: ModelOption) => void;
  follow?: { active: boolean; description: string; onSelect: () => void };
  onServiceTierChange: (tier: ServiceTierForTurn) => void;
  onEffortChange: (effort: string) => void;
};

function ModelPicker({
  open, onToggle, onClose, title, dialogLabel, triggerLabel,
  options, loading, loadError, reload, selectedModel, unavailableModel,
  effort, serviceTier, disabled, onSelect, follow, onServiceTierChange, onEffortChange,
}: ModelPickerProps) {
  const [search, setSearch] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const effortSliderRef = useRef<HTMLInputElement>(null);
  usePopupDismissal(open, onClose, triggerRef, popupRef, true);

  useEffect(() => {
    if (!open || window.matchMedia?.(TOUCH_KEYBOARD_QUERY).matches) return;
    const focusTimeout = window.setTimeout(() => searchRef.current?.focus(), 0);
    return () => window.clearTimeout(focusTimeout);
  }, [open]);

  function select(action: () => void) {
    action();
    setSearch('');
    onClose();
    triggerRef.current?.focus();
  }

  const query = search.trim().toLocaleLowerCase();
  const filteredOptions = open ? options.filter((option) =>
    `${option.displayName}\n${option.model}\n${option.description}`.toLocaleLowerCase().includes(query)) : [];
  const catalogReady = !loadError && options.length > 0;
  const fastModeAvailable = supportsFastMode(selectedModel);
  const effectiveServiceTier = serviceTier === 'priority' && !fastModeAvailable ? undefined : serviceTier;
  const effortOptions = selectedModel?.supportedReasoningEfforts || [];
  const effortIndex = Math.max(0, effortOptions.findIndex((item) => item.reasoningEffort === effort));
  const lastEffortIndex = Math.max(0, effortOptions.length - 1);

  function selectEffort(index: number) {
    const nextEffort = effortOptions[index]?.reasoningEffort;
    if (nextEffort && nextEffort !== effort && !disabled) onEffortChange(nextEffort);
  }

  function onEffortKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    let index: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowUp':
        index = Math.min(effortIndex + 1, lastEffortIndex);
        break;
      case 'ArrowLeft':
      case 'ArrowDown':
        index = Math.max(0, effortIndex - 1);
        break;
      case 'Home':
        index = 0;
        break;
      case 'End':
        index = lastEffortIndex;
        break;
      default:
        return;
    }
    event.preventDefault();
    selectEffort(index);
  }
  const modelLabel = unavailableModel ? `不可用 · ${unavailableModel}`
    : selectedModel?.displayName || (loading ? '读取模型…' : '默认模型');

  return (
    <div className="composer-popup-wrap model-popup-wrap">
      <button ref={triggerRef} type="button" className="model-trigger" onClick={onToggle}
        aria-expanded={open} aria-haspopup="dialog" aria-label={triggerLabel} title={follow ? triggerLabel : undefined} disabled={disabled}>
        <span>{modelLabel}</span>
        {effort && <span className="model-effort-label">{formatEffort(effort)}</span>}
        {effectiveServiceTier === 'priority' && <span className="model-fast-badge">Fast</span>}
        <CaretDown size={12} />
      </button>
      {open && <div ref={popupRef} className="composer-popup model-menu" role="dialog" aria-label={dialogLabel}>
        <div className="model-menu-heading"><strong>{title}</strong><small>更改将在下一条消息生效</small></div>
        <label className="model-search">
          <MagnifyingGlass size={14} />
          <input ref={searchRef} value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索模型" aria-label="搜索模型" />
        </label>
        {loadError ? <div className="model-load-error" role="status"><span>{loadError}</span><button type="button" onClick={() => void reload()} disabled={loading}>{loading ? '正在重试…' : '重试'}</button></div>
          : loading && !options.length ? <p className="model-empty">正在读取可用模型…</p>
          : !options.length && <div className="model-empty"><span>模型目录暂不可用。发送时会使用 Codex 默认配置。</span><button type="button" onClick={() => void reload()} disabled={loading}>重新加载</button></div>}
        {unavailableModel && (catalogReady || follow) && <div className="unknown-model-note">当前对话模型不可用：{unavailableModel}</div>}
        {catalogReady && <section className="service-tier-selector" aria-label="服务速度">
          <strong>服务速度</strong>
          <div>
            <button type="button" aria-pressed={effectiveServiceTier === 'default'}
              onClick={() => onServiceTierChange('default')} disabled={disabled || !selectedModel}>Standard</button>
            <button type="button" aria-pressed={effectiveServiceTier === 'priority'}
              onClick={() => onServiceTierChange('priority')} disabled={disabled || !fastModeAvailable}>Fast</button>
          </div>
          <small>{serviceTier === 'priority' && !fastModeAvailable
            ? 'Fast 对当前模型不可用；本条消息会继承会话速度。'
            : !fastModeAvailable ? '当前模型未公布 Fast 选项；未指定时继承会话设置。'
              : effectiveServiceTier === 'priority' ? 'Fast 将用于下一条新任务。'
                : effectiveServiceTier === 'default' ? 'Standard 将用于下一条新任务。'
                  : '未指定速度；继承此会话的设置。'}</small>
        </section>}
        {(catalogReady || follow) && <div className="model-options" role="listbox" aria-label="可用模型">
          {follow && <button type="button" role="option" className="model-option" aria-selected={follow.active} aria-label="跟随主聊天"
            onClick={() => select(follow.onSelect)} disabled={disabled}>
            <span className="model-option-copy"><strong>跟随主聊天</strong><small>{follow.description}</small></span>
            {follow.active && <Check size={15} />}
          </button>}
          {catalogReady && filteredOptions.map((option) => {
            const selected = !follow?.active && selectedModel?.model === option.model;
            return <button type="button" role="option" aria-selected={selected} className={`model-option ${selected ? 'is-selected' : ''}`}
              key={option.id} onClick={() => select(() => onSelect(option))} disabled={disabled}>
              <span className="model-option-copy"><strong>{option.displayName}</strong><small>{option.description}</small></span>
              {option.isDefault && <span className="model-default-badge">默认</span>}
              {selected && <Check size={15} />}
            </button>;
          })}
          {catalogReady && filteredOptions.length === 0 && <p className="model-empty">没有匹配的模型。</p>}
        </div>}
        {selectedModel && <section className="effort-selector" aria-label="推理强度">
          <div className="effort-slider-label">
            <strong>{formatEffort(effort) || '默认'}</strong>
            <button type="button" className="effort-reset" aria-label="重置推理强度" title="恢复默认推理强度"
              onClick={() => {
                const defaultEffort = defaultEffortForModel(selectedModel);
                if (defaultEffort) onEffortChange(defaultEffort);
                effortSliderRef.current?.focus({ preventScroll: true });
              }} disabled={disabled || !effortOptions.length}>
              <ArrowClockwise size={15} aria-hidden="true" />
            </button>
          </div>
          {effortOptions.length > 0 ? <div className={`effort-slider-wrap ${lastEffortIndex === 0 ? 'is-single' : ''}`}>
            <div className="effort-slider-track" style={{ '--effort-ratio': lastEffortIndex ? effortIndex / lastEffortIndex : 0 } as React.CSSProperties} aria-hidden="true" />
            <div className="effort-slider-dots" aria-hidden="true">{effortOptions.map((item, index) =>
              <span key={item.reasoningEffort} className={index <= effortIndex ? 'is-filled' : ''} />)}</div>
            <input ref={effortSliderRef} className="effort-slider" type="range" min={0} max={lastEffortIndex} step={1} value={effortIndex}
              aria-label="推理强度" aria-valuetext={formatEffort(effort)} disabled={disabled || lastEffortIndex === 0}
              onPointerUp={(event) => event.currentTarget.focus({ preventScroll: true })}
              onClick={(event) => event.currentTarget.focus({ preventScroll: true })}
              onKeyDown={onEffortKeyDown} onChange={(event) => selectEffort(Number(event.currentTarget.value))} />
          </div> : <p className="effort-unavailable">此模型不提供推理强度选项。</p>}
        </section>}
      </div>}
    </div>
  );
}

function formatAttachmentSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(size < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function markdownText(node: React.ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(markdownText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) return markdownText(node.props.children);
  return '';
}

function makeAttachmentKey() {
  nextDraftAttachmentKey += 1;
  return `attachment-${Date.now()}-${nextDraftAttachmentKey}`;
}

const THEME_STORAGE_KEY = 'mac-chat-theme';
const PERMISSION_MODE_STORAGE_KEY = 'mac-chat-permission-mode';
const DEFAULT_DISPLAY_NAME = 'Mac Chat';
const COMPACT_LAYOUT_QUERY = '(max-width: 959px)';
const WORKSPACE_OVERLAY_QUERY = '(max-width: 1279px)';
const TOUCH_KEYBOARD_QUERY = '(pointer: coarse) and (hover: none)';

function getThemePreference(): ThemePreference {
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
  } catch {
    return 'system';
  }
}

function safelyGetStoredValue(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

function safelySetStoredValue(key: string, value: string) {
  try { window.localStorage.setItem(key, value); } catch { /* Storage may be disabled by browser policy. */ }
}

function safelyRemoveStoredValue(key: string) {
  try { window.localStorage.removeItem(key); } catch { /* Storage may be disabled by browser policy. */ }
}

function MainConversation({ title, scrollRef, onScroll, showWidthControl, nearBottom, children }: {
  title: string;
  scrollRef: React.RefObject<HTMLElement | null>;
  onScroll: () => void;
  showWidthControl: boolean;
  nearBottom: boolean;
  children: React.ReactNode;
}) {
  const storageKey = `mac-chat-message-width:${appBasePath()}`;
  const [preferredWidth, setPreferredWidth] = useState(() => {
    const saved = Number(safelyGetStoredValue(storageKey));
    return Number.isSafeInteger(saved) && saved > 0 ? saved : DEFAULT_MESSAGE_WIDTH;
  });
  const [availableWidth, setAvailableWidth] = useState(DEFAULT_MESSAGE_WIDTH);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const drag = useRef<AbortController | null>(null);
  const minWidth = Math.min(480, Math.floor(availableWidth * .7));
  const clampWidth = (value: number) => Math.min(availableWidth, Math.max(minWidth, Math.round(value)));
  const width = clampWidth(dragWidth ?? preferredWidth);
  const bubbleLimit = Math.round(540 * width / Math.min(DEFAULT_MESSAGE_WIDTH, availableWidth));

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const size = Math.floor(entry.contentRect.width);
      if (size > 0) setAvailableWidth(size);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [scrollRef]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (nearBottom && element) element.scrollTop = element.scrollHeight;
  }, [width, nearBottom, scrollRef]);

  useLayoutEffect(() => {
    if (!showWidthControl) setDragWidth(null);
    return () => {
      drag.current?.abort();
      drag.current = null;
    };
  }, [showWidthControl]);

  function saveWidth(next: number) {
    setPreferredWidth(next);
    safelySetStoredValue(storageKey, String(next));
  }

  function startDrag(event: React.PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button > 0 || drag.current) return;
    event.preventDefault();
    const { pointerId, clientX } = event;
    const controller = new window.AbortController();
    drag.current = controller;
    setDragWidth(width);
    event.currentTarget.setPointerCapture?.(pointerId);

    const options = { signal: controller.signal };
    // The message column stays centered, so moving one edge changes both sides.
    const widthAtPointer = (x: number) => clampWidth(width + 2 * (x - clientX));
    function endDrag() {
      controller.abort();
      drag.current = null;
      setDragWidth(null);
    }
    window.addEventListener('pointermove', (move) => {
      if (move.pointerId !== pointerId) return;
      if (move.pointerType === 'mouse' && move.buttons === 0) endDrag();
      else setDragWidth(widthAtPointer(move.clientX));
    }, options);
    window.addEventListener('pointerup', (up) => {
      if (up.pointerId !== pointerId) return;
      const next = widthAtPointer(up.clientX);
      if (next !== width) saveWidth(next);
      endDrag();
    }, options);
    window.addEventListener('pointercancel', (cancel) => {
      if (cancel.pointerId === pointerId) endDrag();
    }, options);
    window.addEventListener('blur', endDrag, options);
  }

  return (
    <div className="conversation-frame" style={{
      '--main-message-width': `${width}px`,
      '--main-user-bubble-limit': `${bubbleLimit}px`,
    } as React.CSSProperties}>
      <section className="conversation" aria-label={title} ref={scrollRef} onScroll={onScroll}>
        {children}
      </section>
      {showWidthControl && minWidth < availableWidth && <div
        className={`message-width-grip${dragWidth !== null ? ' is-resizing' : ''}`}
        role="separator"
        tabIndex={0}
        aria-label="调整聊天气泡宽度"
        aria-controls="main-conversation-messages"
        aria-orientation="vertical"
        aria-valuemin={minWidth}
        aria-valuemax={availableWidth}
        aria-valuenow={width}
        aria-valuetext={`${width} 像素`}
        title="拖动调整聊天气泡宽度，双击恢复默认"
        onPointerDown={startDrag}
        onDoubleClick={() => saveWidth(DEFAULT_MESSAGE_WIDTH)}
        onKeyDown={(event) => {
          const next = event.key === 'ArrowLeft' ? width - 24
            : event.key === 'ArrowRight' ? width + 24
              : event.key === 'Home' ? minWidth
                : event.key === 'End' ? availableWidth
                  : null;
          if (next === null) return;
          event.preventDefault();
          const clamped = clampWidth(next);
          if (clamped !== width) saveWidth(clamped);
        }}
      />}
    </div>
  );
}

const SIDE_CHAT_IDS_KEY = 'mac-chat-side-thread-ids';
function storedSideChatIds(): Set<string> {
  try {
    const ids: unknown = JSON.parse(safelyGetStoredValue(SIDE_CHAT_IDS_KEY) || '[]');
    return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : []);
  } catch { return new Set(); }
}

function getPermissionModePreference(): PermissionMode {
  const value = safelyGetStoredValue(PERMISSION_MODE_STORAGE_KEY);
  return isPermissionMode(value) ? value : DEFAULT_PERMISSION_MODE;
}

function prefersDarkTheme() {
  try { return window.matchMedia('(prefers-color-scheme: dark)').matches; } catch { return false; }
}

function ThemeToggle({ theme, onToggle, className = '' }: { theme: Theme; onToggle: () => void; className?: string }) {
  const label = theme === 'dark' ? '切换到浅色主题' : '切换到深色主题';
  return (
    <button className={`icon-button theme-toggle ${className}`} type="button" onClick={onToggle} aria-label={label} title={label}>
      {theme === 'dark' ? <Sun size={19} /> : <Moon size={18} />}
    </button>
  );
}

async function request<T>(url: string, init: ApiInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined) headers.set('content-type', 'application/json');
  const path = url.split('?', 1)[0];
  const canRetry = (init.method ?? 'GET') === 'GET' && path !== '/api/threads/status'
    && /^\/api\/threads(?:\/[^/]+)?$/.test(path);

  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(appPath(url), {
        ...init,
        headers,
        credentials: 'same-origin',
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      const result = response.status === 204 ? undefined : await response.json().catch(() => undefined);
      if (!response.ok) {
        const code = typeof result?.error === 'string' ? result.error : undefined;
        throw Object.assign(new Error(apiErrorMessage(code, `请求失败（${response.status}）`)), { status: response.status, code });
      }
      if (response.status !== 204 && result == null) {
        throw Object.assign(new Error('服务端返回了空响应。'), { code: 'incomplete_json_response' });
      }
      return result as T;
    } catch (reason) {
      const { status, code } = (reason ?? {}) as ApiError;
      if (!canRetry || attempt > 0 || init.signal?.aborted
        || !(reason instanceof TypeError || code === 'incomplete_json_response' || status === 502 || status === 504)) throw reason;
      // A gateway may deliver the headers before the upstream connection closes.
      // Retry history reads once without replaying a write or an approval.
      await new Promise<void>((resolve) => window.setTimeout(resolve, 250));
      init.signal?.throwIfAborted();
    }
  }
}

function apiErrorMessage(code: string | undefined, fallback: string): string {
  return code === 'mac_chat_session_expired' ? '会话正在恢复。刚才的操作没有自动重发，请重试。' : code ?? fallback;
}

function isAbsolutePath(value: string) {
  return value.startsWith('/');
}

function formatDate(timestamp: number) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function statusLabel(status: ChatMessage['status']) {
  if (status === 'running') return '正在运行';
  if (status === 'failed') return '未完成';
  if (status === 'interrupted') return '已中断';
  return '已完成';
}

function Login({ displayName, onLogin }: { displayName: string; onLogin: (token: string) => Promise<void> }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!token.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await onLogin(token);
      setToken('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '连接失败，请重试。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="login-page">
      <section className="login-card" aria-labelledby="login-title">
        <div className="login-mark" aria-hidden="true"><ChatCircleDots size={25} weight="fill" /></div>
        <p className="eyebrow app-brand">{displayName} <span>·</span> CODEX</p>
        <h1 id="login-title">连接你的 Mac</h1>
        <p className="login-copy">输入服务端配置的访问令牌。令牌仅用于登录本服务，不会由应用保存在浏览器中。</p>
        <form onSubmit={submit}>
          <label className="field-label" htmlFor="access-token">访问令牌</label>
          <input
            id="access-token"
            name="token"
            type="password"
            autoComplete="current-password"
            autoCapitalize="none"
            spellCheck={false}
            value={token}
            onChange={(event) => setToken(event.target.value)}
            placeholder="输入访问令牌"
            required
            autoFocus
          />
          {error && <p role="alert" className="form-error">{error}</p>}
          <button className="primary-button login-submit" type="submit" disabled={busy || !token.trim()}>
            {busy ? <CircleNotch className="spin" size={17} /> : <ArrowLeft size={17} className="arrow-rotate" />}
            {busy ? '正在连接…' : '继续'}
          </button>
        </form>
        <p className="login-footnote"><span className="privacy-dot" />任务在你的 Mac 上运行；异地访问请使用 HTTPS</p>
      </section>
    </main>
  );
}

function CopyButton({ value, label = '复制' }: { value: string; label?: string }) {
  const [feedback, setFeedback] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestId = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestId.current += 1;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  async function copy() {
    const currentRequest = ++requestId.current;
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    setFeedback('idle');
    let copied = false;
    try {
      copied = await copyTextToClipboard(value);
    } catch {
      copied = false;
    }
    if (!mounted.current || currentRequest !== requestId.current) return;
    setFeedback(copied ? 'copied' : 'failed');
    if (copied) {
      timer.current = setTimeout(() => {
        if (mounted.current && currentRequest === requestId.current) setFeedback('idle');
        timer.current = null;
      }, 1600);
    }
  }
  const buttonLabel = feedback === 'copied' ? '已复制' : feedback === 'failed' ? '复制失败，请重试' : label;
  return (
    <>
      <button className="icon-button copy-button" type="button" onClick={() => void copy()} aria-label={buttonLabel} title={buttonLabel} style={feedback === 'failed' ? { color: 'var(--theme-error-text, #92544e)' } : undefined}>
        {feedback === 'copied' ? <Check size={15} /> : feedback === 'failed' ? <X size={15} /> : <Copy size={15} />}
      </button>
      <span className={feedback === 'failed' ? 'copy-feedback' : 'sr-only'} role="status" aria-live="polite" style={feedback === 'failed' ? { color: 'var(--theme-error-text, #92544e)' } : undefined}>
        {feedback === 'copied' ? '已复制' : feedback === 'failed' ? '复制失败，请重试' : ''}
      </span>
    </>
  );
}

function MarkdownBody({ text, threadId, turnId, messageId, workspaceRoot, theme, streaming }: { text: string; threadId: string; turnId?: string; messageId: string; workspaceRoot: string; theme: Theme; streaming: boolean }) {
  const components = useMemo(() => ({
    pre({ children, ...props }: React.ComponentProps<'pre'>) {
      const child = React.Children.toArray(children)[0] as React.ReactElement<{ className?: string; children?: React.ReactNode }> | undefined;
      const codeChildren = child?.props?.children;
      const codeText = codeChildren == null ? '' : String(codeChildren).replace(/\n$/, '');
      const language = child?.props?.className?.replace('language-', '') || '代码';
      const source = <pre {...props}>{children}</pre>;
      const renderMermaid = !streaming && language.toLowerCase() === 'mermaid' && codeText.trim();
      return (
        <div className="code-shell">
          <div className="code-head"><span>{language}</span><CopyButton value={codeText} label="复制代码" /></div>
          {renderMermaid ? <MermaidDiagram key={`${theme}:${codeText}`} source={codeText} theme={theme} fallback={source} /> : source}
        </div>
      );
    },
    table({ children, ...props }: React.ComponentProps<'table'>) {
      return <div className="table-scroll" role="region" aria-label="可横向滚动的表格" tabIndex={0}><table {...props}>{children}</table></div>;
    },
    a({ href, children, node, ...props }: React.ComponentProps<'a'> & { node?: { children?: unknown[] } }) {
      const refs = (props as { 'data-citation-refs'?: unknown })['data-citation-refs'];
      if (typeof refs === 'string') return <CitationBadge refs={refs} threadId={threadId} turnId={turnId} messageId={messageId} />;
      if (node && containsMarkdownImage(node)) return <>{children}</>;
      if (href && isRasterImageLink(href, workspaceRoot)) {
        return <OutputImage threadId={threadId} messageId={messageId} source={href} workspaceRoot={workspaceRoot} alt={markdownText(children)} />;
      }
      return <a href={href} target="_blank" rel="noreferrer" {...props}>{children}</a>;
    },
    img({ src, alt }: React.ComponentProps<'img'>) {
      return <OutputImage threadId={threadId} messageId={messageId} source={src || ''} workspaceRoot={workspaceRoot} alt={alt || ''} />;
    },
  }), [threadId, turnId, messageId, workspaceRoot, theme, streaming]);
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkCitations]}
      urlTransform={(url, key, node) => {
        if (node.tagName === 'img' && key === 'src') return url;
        if (node.tagName === 'a' && key === 'href' && isRasterImageLink(url, workspaceRoot)) return isOutputImageSource(url, workspaceRoot) ? url : null;
        return defaultUrlTransform(url);
      }}
      components={components}
    >{text}</ReactMarkdown>
  );
}

function browserCompletionTitle(text: string): string | undefined {
  const match = /^::browser-complete\{\s*title\s*=\s*("(?:[^"\\\r\n]|\\.)*")\s*\}$/.exec(text.trim());
  if (!match) return;
  try {
    return JSON.parse(match[1]!).trim() || undefined;
  } catch {
    return undefined;
  }
}

function ToolOutput({ message }: { message: ChatMessage }) {
  return <>
    {message.command && <div className="tool-command"><code>{message.command}</code><CopyButton value={message.command} label="复制命令" /></div>}
    {message.text && <pre className="tool-output">{message.text}</pre>}
    {message.exitCode !== undefined && message.exitCode !== null && <p className="exit-code">退出码：{message.exitCode}</p>}
  </>;
}

function ToolDisclosure({ title, status, subtitle, children }: { title: string; status: ChatMessage['status']; subtitle: string; children: React.ReactNode }) {
  return <details className={`tool-card tool-${status || 'completed'}`}>
    <summary>
      <span className="tool-icon"><TerminalWindow size={16} /></span>
      <span className="tool-summary-copy"><strong>{title}</strong><small>{subtitle}</small></span>
      <span className="tool-chevron">⌄</span>
    </summary>
    <div className="tool-body">{children}</div>
  </details>;
}

function TurnActivity({ activities }: { activities: ChatMessage[] }) {
  const status = (['running', 'failed', 'interrupted'] as const).find((candidate) => activities.some((message) => message.status === candidate)) ?? 'completed';
  return <ToolDisclosure title="思考过程" status={status} subtitle={`${activities.length} 项 · ${statusLabel(status)}`}>
    {activities.map((message) => <div className="tool-activity-entry" key={message.id}>
      <div className={`tool-activity-label tool-${message.status || 'completed'}`}>
        <strong>{message.title || '命令'}</strong><span>{statusLabel(message.status)}</span>
      </div>
      <ToolOutput message={message} />
    </div>)}
    <button type="button" className="icon-button tool-activity-collapse" aria-label="收起思考过程" title="收起思考过程"
      onClick={(event) => {
        const disclosure = event.currentTarget.closest('details');
        if (!disclosure) return;
        disclosure.open = false;
        disclosure.querySelector('summary')?.focus();
      }}><CaretUp size={17} aria-hidden="true" /></button>
  </ToolDisclosure>;
}

function MessageList({ thread, start, theme }: { thread: ThreadDetail; start: number; theme: Theme }) {
  const activitiesByTurn = new Map<string, ChatMessage[]>();
  const activityGroups = new Map<string, string>();
  let turn = 'history';
  for (const message of thread.messages) {
    if (message.turnId) turn = `turn:${message.turnId}`;
    else if (message.role === 'user') turn = `user:${message.id}`;
    if (!isTurnActivity(message)) continue;
    const activities = activitiesByTurn.get(turn);
    if (activities) activities.push(message);
    else activitiesByTurn.set(turn, [message]);
    activityGroups.set(message.id, turn);
  }

  const rendered = new Set<string>();
  return <>{thread.messages.slice(start).map((message) => {
    const group = activityGroups.get(message.id);
    if (!group) return <MessageView key={message.id} message={message} threadId={thread.id} workspaceRoot={thread.cwd} theme={theme} />;
    if (rendered.has(group)) return null;
    rendered.add(group);
    return <TurnActivity key={`${thread.id}:${group}`} activities={activitiesByTurn.get(group)!} />;
  })}</>;
}

function MessageView({ message, threadId, workspaceRoot = '', theme }: { message: ChatMessage; threadId: string; workspaceRoot?: string; theme: Theme }) {
  if (message.activityCount !== undefined) {
    return <div className="tool-card tool-activity-summary">
      <span className="tool-icon"><TerminalWindow size={16} aria-hidden="true" /></span>
      <span className="tool-summary-copy"><strong>思考过程</strong><small>{message.activityCount} 项</small></span>
    </div>;
  }
  if (message.role === 'tool') {
    return <ToolDisclosure title={message.title || '执行详情'} status={message.status} subtitle={statusLabel(message.status)}><ToolOutput message={message} /></ToolDisclosure>;
  }

  if (message.role === 'user') {
    return <div className="user-message">{message.text && <p>{message.text}</p>}{message.attachments && message.attachments.length > 0 && <div className="message-attachments" aria-label="消息附件">{message.attachments.map((attachment) => <span className="message-attachment" key={attachment.id}>{attachment.kind === 'image' ? <ImageIcon size={14} /> : <FileIcon size={14} />}<span title={attachment.name}>{attachment.name}</span><small>{formatAttachmentSize(attachment.size)}</small></span>)}</div>}</div>;
  }

  const title = browserCompletionTitle(message.text);
  if (title && (!message.status || message.status === 'completed')) {
    return <div className="browser-completion"><Check size={16} aria-hidden="true" /><span>浏览器操作已完成：{title}</span></div>;
  }
  if (message.status === 'running' && message.text.trimStart().startsWith('::browser-complete{')) return null;

  return (
    <article className="assistant-message">
      <div className="markdown-body">
        {splitVisualizationMessage(message.text).map((part, index) => {
          if ('text' in part) return <MarkdownBody key={index} text={part.text} threadId={threadId} turnId={message.turnId} messageId={message.id} workspaceRoot={workspaceRoot} theme={theme} streaming={message.status === 'running'} />;
          if (message.status === 'running' || message.role !== 'assistant') return null;
          const { path, title } = part.visualization;
          const query = new URLSearchParams({ messageId: message.id, src: path });
          const src = appPath(`/api/threads/${encodeURIComponent(threadId)}/visualization?${query}`);
          return <MessageVisualization key={src} src={src} title={title || path.split('/').at(-1) || '可视化'} />;
        })}
      </div>
      {message.status === 'running' && <div className="streaming-note"><span className="streaming-dot" />正在继续…</div>}
      <div className="message-actions"><CopyButton value={message.text} label="复制回复" />{message.status && message.status !== 'completed' && <span>{statusLabel(message.status)}</span>}</div>
    </article>
  );
}

function historyPageStart(messages: ChatMessage[], end: number, limit: number): number {
  let start = end;
  while (start > 0 && limit > 0) {
    if (messages[--start]!.role !== 'tool') limit--;
  }
  while (start > 0 && messages[start - 1]!.role === 'tool') start--;
  return start;
}

function SideHistory({ thread, theme, children }: { thread?: ThreadDetail; theme: Theme; children: React.ReactNode }) {
  const [limit, setLimit] = useState(MAX_VISIBLE_MESSAGES);
  const start = thread ? historyPageStart(thread.messages, thread.messages.length, limit) : 0;
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const previousHeight = useRef<number | null>(null);
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    if (previousHeight.current !== null) {
      node.scrollTop += node.scrollHeight - previousHeight.current;
      previousHeight.current = null;
    } else if (follow.current) node.scrollTop = node.scrollHeight;
  }, [thread, limit, children]);
  return <div className="side-history" role="log" aria-label="侧边聊天消息" ref={list} onScroll={({ currentTarget: node }) => {
    follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 64;
  }}>
    {start > 0 && <button className="secondary-button load-older-messages" onClick={() => {
      previousHeight.current = list.current?.scrollHeight ?? null;
      setLimit(limit + MAX_VISIBLE_MESSAGES);
    }}>加载更多</button>}
    {thread && <MessageList thread={thread} start={start} theme={theme} />}
    {children}
  </div>;
}

function PendingMessageView({ message }: { message: PendingSubmission }) {
  const label = message.status === 'sending' ? '发送中…' : message.status === 'failed' ? '发送失败，草稿已保留' : message.status === 'uncertain' ? '引导结果待确认' : message.completed || message.observedActive ? '已发送' : '已提交，正在同步';
  return (
    <div className={`user-message pending-message pending-${message.status}`}>
      {message.text && <p>{message.text}</p>}
      {message.attachments.length > 0 && <div className="message-attachments" aria-label="消息附件">{message.attachments.map((attachment) => <span className="message-attachment" key={attachment.id}>{attachment.kind === 'image' ? <ImageIcon size={14} /> : <FileIcon size={14} />}<span title={attachment.name}>{attachment.name}</span><small>{formatAttachmentSize(attachment.size)}</small></span>)}</div>}
      <small className="pending-message-status" role="status">{label}</small>
    </div>
  );
}

function pendingUserIndex(thread: ThreadDetail, pending: PendingSubmission) {
  const baseline = new Set(pending.baselineMessageIds);
  const attachmentIds = pending.attachments.map((item) => item.id).sort().join('\u0000');
  return thread.messages.findIndex((message) => message.role === 'user'
    && !baseline.has(message.id)
    && message.text === pending.text
    && (message.attachments || []).map((item) => item.id).sort().join('\u0000') === attachmentIds);
}

function ApprovalCard({ approval, busy, onDecision }: { approval: Approval; busy: boolean; onDecision: (id: string, decision: 'accept' | 'decline') => void }) {
  return (
    <section className="approval-card" aria-label="需要你确认的操作">
      <div className="approval-heading"><span className="approval-icon"><TerminalWindow size={17} /></span><div><strong>需要你确认</strong><span>{approval.kind === 'command' ? 'Codex 想要运行以下命令' : 'Codex 想要修改以下文件'}</span></div></div>
      <h3>{approval.title}</h3>
      {approval.description && <p>{approval.description}</p>}
      {approval.command && <pre className="approval-command"><code>{approval.command}</code></pre>}
      <div className="approval-actions">
        <button type="button" className="secondary-button" disabled={busy} onClick={() => onDecision(approval.id, 'decline')}>拒绝</button>
        <button type="button" className="primary-button" disabled={busy} onClick={() => onDecision(approval.id, 'accept')}>
          {busy ? <CircleNotch size={15} className="spin" /> : <Check size={15} />}允许这一次
        </button>
      </div>
      <p className="approval-footnote">仅授权这一次操作</p>
    </section>
  );
}

function SettingsDialog({
  status,
  defaultCwd,
  customDisplayName,
  onDisplayNameChange,
  themePreference,
  onThemePreferenceChange,
  onCwdChange,
  onConnect,
  onDisconnect,
  onLogout,
  onClose,
}: {
  status: ConnectionStatus | null;
  defaultCwd: string;
  customDisplayName: string;
  onDisplayNameChange: (name: string) => void;
  themePreference: ThemePreference;
  onThemePreferenceChange: (preference: ThemePreference) => void;
  onCwdChange: (path: string) => void;
  onConnect: () => Promise<void>;
  onDisconnect: () => Promise<void>;
  onLogout: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [connectionActionError, setConnectionActionError] = useState('');
  const [logoutError, setLogoutError] = useState('');
  const dialogRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { closeRef.current?.focus(); }, []);
  useEffect(() => {
    if (status?.connected && !status.error) setConnectionActionError('');
  }, [status]);
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); onClose(); }
      if (event.key === 'Tab' && dialogRef.current) {
        const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), summary, a[href], [tabindex]:not([tabindex="-1"])')]
          .sort((left, right) => {
            const position = left.compareDocumentPosition(right);
            if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
            if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1;
            return 0;
          });
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [onClose]);
  async function run(action: () => Promise<void>) {
    setBusy(true); setConnectionActionError('');
    try { await action(); } catch (reason) { setConnectionActionError(reason instanceof Error ? reason.message : '操作失败，请重试。'); }
    finally { setBusy(false); }
  }
  async function logout() {
    setLogoutBusy(true);
    setLogoutError('');
    try { await onLogout(); }
    catch (reason) { setLogoutError(reason instanceof Error ? reason.message : '退出登录失败。'); }
    finally { setLogoutBusy(false); }
  }
  return (
    <div className="dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title" ref={dialogRef}>
        <header className="dialog-header"><div><p className="eyebrow app-brand">{customDisplayName.trim() || DEFAULT_DISPLAY_NAME}</p><h2 id="settings-title">连接与设置</h2></div><button ref={closeRef} className="icon-button" aria-label="关闭设置" onClick={onClose}><X size={19} /></button></header>
        <section className="settings-section appearance-section" aria-labelledby="appearance-heading">
          <h3 id="appearance-heading">外观</h3>
          <p className="section-help">选择应用的显示主题。</p>
          <fieldset className="theme-choice-group">
            <legend className="sr-only">主题偏好</legend>
            {([
              ['light', '浅色'],
              ['dark', '深色'],
              ['system', '跟随系统'],
            ] as const).map(([value, label]) => (
              <label className="theme-choice" key={value}>
                <input type="radio" name="theme-preference" value={value} checked={themePreference === value} onChange={() => onThemePreferenceChange(value)} />
                <span>{label}</span>
              </label>
            ))}
          </fieldset>
          <div className="display-name-setting">
            <label className="field-label" htmlFor="display-name">显示名称</label>
            <div className="settings-input-wrap"><input id="display-name" value={customDisplayName} onChange={(event) => onDisplayNameChange(event.target.value)} placeholder={DEFAULT_DISPLAY_NAME} aria-describedby="display-name-help" /></div>
            <p id="display-name-help" className="section-help">自动保存在当前浏览器。留空恢复默认名称。</p>
          </div>
        </section>
        <section className="settings-section">
          <div className="settings-row-heading"><h3>Mac 连接</h3><span className={`status-pill ${status?.connected ? 'is-connected' : ''}`}><i />{status?.connected ? '已连接' : status?.state === 'connecting' ? '正在连接' : status?.state === 'error' ? '连接异常' : '未连接'}</span></div>
          <dl className="connection-facts">
            <div><dt>设备</dt><dd>{status?.label || '尚未连接'}</dd></div>
            <div><dt>方式</dt><dd>{status ? (status.transport === 'ssh' ? 'SSH' : '本机') : '—'}</dd></div>
            <div><dt>工作目录</dt><dd className="path-value">{status?.cwd || '等待服务端状态'}</dd></div>
          </dl>
          <p className="section-help">断开或重新连接可能中断正在运行的任务。</p>
          {status?.error && <p className="settings-error" role="alert">{status.error}</p>}
          {connectionActionError && <p className="settings-error" role="alert">{connectionActionError}</p>}
          <div className="connection-buttons">
            <button className="primary-button" disabled={busy || status?.state === 'connecting'} onClick={() => void run(async () => { if (status?.connected) await onDisconnect(); await onConnect(); })}>
              {busy ? <CircleNotch size={15} className="spin" /> : <ArrowClockwise size={15} />}{status?.connected ? '重新连接' : '连接 Mac'}
            </button>
            {status?.connected && <button className="secondary-button" disabled={busy} onClick={() => void run(onDisconnect)}>断开连接</button>}
          </div>
        </section>
        <section className="settings-section">
          <h3>新对话工作目录</h3>
          <p className="section-help">仅用于之后新建的对话。请填写 Mac 上真实存在的绝对路径。</p>
          <label className="sr-only" htmlFor="working-directory">新对话工作目录</label>
          <div className="settings-input-wrap"><FolderSimple size={17} /><input id="working-directory" className="path-value" value={defaultCwd} onChange={(event) => onCwdChange(event.target.value)} placeholder="/Users/you/Projects" autoCapitalize="off" spellCheck={false} /></div>
          {defaultCwd && !isAbsolutePath(defaultCwd) && <p className="form-error">请输入以 / 开头的绝对路径。</p>}
        </section>
        <details className="setup-help">
          <summary>如何配置 SSH 连接？</summary>
          <div><p>在服务端的 <code>.env</code> 中配置目标 Mac 与 Codex 工作目录：</p><pre>TRANSPORT=ssh<br />SSH_HOST=your-mac<br />SSH_USER=your-user<br />CODEX_CWD=/Users/you/Projects</pre><p>建议使用 SSH 密钥，并在服务端 Mac 的 <code>~/.ssh/config</code> 配置主机。不要把私钥或 SSH 密码粘贴到浏览器。</p></div>
        </details>
        {logoutError && <p className="settings-error" role="alert">{logoutError}</p>}
        <div className="logout-row"><button className="logout-button" disabled={logoutBusy} onClick={() => void logout()}>{logoutBusy && <CircleNotch size={13} className="spin" />}退出此浏览器</button><span>清除此设备的登录状态</span></div>
      </section>
    </div>
  );
}

function DeleteThreadDialog({
  thread,
  onCancel,
  onConfirm,
}: {
  thread: ThreadSummary;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const title = thread.title || '新对话';

  useEffect(() => { cancelRef.current?.focus(); }, []);
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
        return;
      }
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])')]
        .filter((item) => !item.hasAttribute('aria-hidden'));
      if (!focusable.length) { event.preventDefault(); return; }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (event.shiftKey && (document.activeElement === first || !dialogRef.current.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !dialogRef.current.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    }
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  }, [onCancel]);

  return (
    <div className="dialog-backdrop delete-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <section className="settings-dialog delete-thread-dialog" role="alertdialog" aria-modal="true" aria-labelledby="delete-thread-title" aria-describedby="delete-thread-description" ref={dialogRef}>
        <header className="dialog-header">
          <h2 id="delete-thread-title">永久删除对话？</h2>
          <button className="icon-button" type="button" aria-label="关闭删除确认" onClick={onCancel}><X size={19} /></button>
        </header>
        <div className="delete-dialog-copy" id="delete-thread-description">
          <p className="delete-dialog-thread-title">{title}</p>
          <p>这会从 Codex 中永久删除此对话及其派生的所有子对话。此操作无法撤销。</p>
        </div>
        <div className="delete-dialog-actions">
          <button ref={cancelRef} type="button" className="secondary-button" onClick={onCancel}>取消</button>
          <button type="button" className="primary-button delete-dialog-confirm" onClick={onConfirm}>删除对话</button>
        </div>
      </section>
    </div>
  );
}

function preserveKnownCompletion(summary: ThreadSummary, details: Record<string, ThreadDetail>): ThreadSummary {
  const detail = details[summary.id];
  if (!detail) return summary;
  return { ...summary, lastTurnStatus: detail.activeTurnId || detail.error ? undefined : detail.lastTurnStatus };
}

function isThreadSummary(value: unknown): value is ThreadSummary {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && typeof (value as ThreadSummary).id === 'string' && (value as ThreadSummary).id.length > 0);
}

function normalizeThreadList(value: unknown): ThreadList {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray((value as ThreadList).threads)) {
    throw new Error('服务端返回的对话列表格式无效。');
  }
  const list = value as ThreadList;
  return {
    // Be defensive about sparse arrays and null entries from a stale/malformed
    // successful response; one bad row must not take down the whole sidebar.
    threads: list.threads.filter(isThreadSummary),
    nextCursor: typeof list.nextCursor === 'string' && list.nextCursor ? list.nextCursor : null,
  };
}

function isThreadStatusSummary(value: unknown): value is ThreadStatusSummary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const summary = value as ThreadStatusSummary;
  return typeof summary.id === 'string' && summary.id.length > 0
    && (summary.activity === 'running' || summary.activity === 'idle' || summary.activity === 'unknown');
}

function isThreadDetail(value: unknown): value is ThreadDetail {
  if (!isThreadSummary(value)) return false;
  const thread = value as ThreadDetail;
  const hasIds = (items: unknown) => Array.isArray(items) && items.every((item) =>
    Boolean(item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string' && (item as { id: string }).id.length > 0));
  return hasIds(thread.messages) && hasIds(thread.approvals)
    && (thread.queuedMessages === undefined || hasIds(thread.queuedMessages));
}

function requireThreadDetail(value: unknown): ThreadDetail {
  if (!isThreadDetail(value)) throw new Error('服务端返回的对话详情格式无效。');
  return value;
}

function preserveSidebarSortAt(summary: ThreadSummary, previous?: ThreadSummary | ThreadDetail): ThreadSummary {
  const previousAnchor = typeof previous?.sortAt === 'number' && Number.isFinite(previous.sortAt)
    ? previous.sortAt
    : previous?.updatedAt;
  if (typeof summary.sortAt === 'number' && Number.isFinite(summary.sortAt)) {
    return typeof previousAnchor === 'number' && Number.isFinite(previousAnchor) && summary.sortAt < previousAnchor
      ? { ...summary, sortAt: previousAnchor }
      : summary;
  }
  if (typeof previousAnchor === 'number' && Number.isFinite(previousAnchor)) return { ...summary, sortAt: previousAnchor };
  return { ...summary, sortAt: summary.updatedAt };
}

function sortThreadsByRecentUpdate(threads: ThreadSummary[]): ThreadSummary[] {
  // Modern JS sorting is stable, so equal anchors retain their existing row order.
  return threads.sort((a, b) => (b.sortAt ?? b.updatedAt) - (a.sortAt ?? a.updatedAt));
}

const SIDEBAR_STATUS_POLL_INTERVAL_MS = 3_000;
const SIDEBAR_STATUS_BATCH_SIZE = 8;

function threadSummary(thread: ThreadDetail, previous?: ThreadSummary | ThreadDetail): ThreadSummary {
  return preserveSidebarSortAt({
    id: thread.id, title: thread.title, preview: thread.preview, cwd: thread.cwd,
    sideChat: thread.sideChat || previous?.sideChat,
    updatedAt: thread.updatedAt, sortAt: thread.sortAt, lastTurnStatus: thread.lastTurnStatus,
  }, previous);
}

export default function App() {
  const displayNameStorageKey = `mac-chat-display-name:${appBasePath()}`;
  const [customDisplayName, setCustomDisplayName] = useState(() => safelyGetStoredValue(displayNameStorageKey) ?? '');
  const displayName = customDisplayName.trim() || DEFAULT_DISPLAY_NAME;
  const [themePreference, setThemePreference] = useState<ThemePreference>(getThemePreference);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(getPermissionModePreference);
  const permissionModeRef = useRef(permissionMode);
  permissionModeRef.current = permissionMode;
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([]);
  const [modelLoadError, setModelLoadError] = useState('');
  const [modelLoading, setModelLoading] = useState(false);
  const [modelOverrides, setModelOverrides] = useState<Record<string, ModelPreference>>({});
  const modelLoadInitialized = useRef(false);
  const modelConnectionWasReady = useRef<boolean | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState<'main' | 'side' | null>(null);
  const [dictationActive, setDictationActive] = useState(false);
  const [dictationError, setDictationError] = useState('');
  const dictationRef = useRef<BrowserSpeechRecognition | null>(null);
  const [permissionMenuOpen, setPermissionMenuOpen] = useState(false);
  const [attachmentMenuOpen, setAttachmentMenuOpen] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [projectCreatePending, setProjectCreatePending] = useState(false);
  const [queueExpanded, setQueueExpanded] = useState(false);
  const [queueMenuId, setQueueMenuId] = useState<string | null>(null);
  const [steeringQueueIds, setSteeringQueueIds] = useState<Record<string, true>>({});
  const [interruptStates, setInterruptStates] = useState<Record<string, InterruptState>>({});
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState('');
  const [systemPrefersDark, setSystemPrefersDark] = useState(prefersDarkTheme);
  const [auth, setAuth] = useState<AuthState>('checking');
  const [bootError, setBootError] = useState('');
  const [status, setStatus] = useState<ConnectionStatus | null>(null);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [sideChatIds, setSideChatIds] = useState(storedSideChatIds);
  const historyThreads = useMemo(() => threads.filter((thread) => !thread.sideChat && !sideChatIds.has(thread.id)), [threads, sideChatIds]);
  const threadsRef = useRef<ThreadSummary[]>([]);
  threadsRef.current = historyThreads;
  const [sidebarStatuses, setSidebarStatuses] = useState<Record<string, ThreadStatusSummary>>({});
  const sidebarStatusesRef = useRef<Record<string, ThreadStatusSummary>>({});
  const sidebarStatusCursorRef = useRef(0);
  const sidebarStatusFenceRef = useRef<Record<string, number>>({});
  const sidebarConnectionEpochRef = useRef(0);
  const sidebarStatusPollWakeRef = useRef<(() => void) | null>(null);
  const sidebarStatusPollWakeRequestedRef = useRef(false);
  const sidebarStatusInFlightRef = useRef<{ controller: AbortController } | null>(null);
  const [openThreadRowId, setOpenThreadRowId] = useState<string | null>(null);
  const [deletingThreadId, setDeletingThreadId] = useState<string | null>(null);
  const [threadDeleteError, setThreadDeleteError] = useState<{ threadId: string; message: string } | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState<DeleteConfirmation | null>(null);
  const deleteConfirmationRef = useRef<DeleteConfirmation | null>(null);
  deleteConfirmationRef.current = deleteConfirmation;
  const deletingThreadIdsRef = useRef(new Map<string, symbol>());
  const deletedThreadIdsRef = useRef(new Map<string, number>());
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [threadMap, setThreadMap] = useState<Record<string, ThreadDetail>>({});
  const threadMapRef = useRef<Record<string, ThreadDetail>>({});
  const [pendingSubmissions, setPendingSubmissions] = useState<Record<string, PendingSubmission[]>>({});
  const pendingSubmissionsRef = useRef<Record<string, PendingSubmission[]>>({});
  const authGenerationRef = useRef(0);
  const threadVersions = useRef<Record<string, number>>({});
  const invalidatedThreadIdsRef = useRef(new Set<string>());
  const [invalidatedThreadIds, setInvalidatedThreadIds] = useState<Set<string>>(new Set());
  const historySyncRef = useRef<Promise<void> | null>(null);
  const historySyncGenerationRef = useRef<number | null>(null);
  const synchronizeHistoryRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const historySyncAgainRef = useRef(false);
  const historySyncTimerRef = useRef<number | null>(null);
  const historySyncStartedAtRef = useRef(0);
  const statusInvalidatedThreadsRef = useRef(false);
  const resyncNoticeRef = useRef<{ droppedEvents: number; droppedErrors: number; reportedErrors: number; recentErrors: string[] }>({ droppedEvents: 0, droppedErrors: 0, reportedErrors: 0, recentErrors: [] });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messageWindowStartIds, setMessageWindowStartIds] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({ __new__: '' });
  const [draftAttachments, setDraftAttachments] = useState<Record<string, DraftAttachment[]>>({});
  const draftAttachmentsRef = useRef<Record<string, DraftAttachment[]>>({});
  const [attachmentNotice, setAttachmentNotice] = useState<Record<string, string>>({});
  const sendLocksRef = useRef(new Set<string>());
  const steeringQueueLocksRef = useRef(new Map<string, symbol>());
  const interruptLocksRef = useRef(new Map<string, symbol>());
  const attachmentAttemptRef = useRef(0);
  const attachmentUploadControllersRef = useRef(new Map<string, { attempt: number; controller: AbortController }>());
  const isMountedRef = useRef(true);
  const attachmentUploadQueueRef = useRef<Array<{ draftKey: string; attachmentKey: string; attempt: number; file: File }>>([]);
  const activeAttachmentUploadsRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const pendingComposerSelectionRef = useRef<{ draftKey: string; position: number } | null>(null);
  const permissionTriggerRef = useRef<HTMLButtonElement>(null);
  const permissionPopupRef = useRef<HTMLDivElement>(null);
  const attachmentTriggerRef = useRef<HTMLButtonElement>(null);
  const attachmentPopupRef = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState('');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [narrowLayout, setNarrowLayout] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<PanelTab>('home');
  const [branches, setBranches] = useState<Record<string, { id?: string; error?: string; modelPreference?: ModelPreference }>>({});
  const parentKey = selectedId || '__new__';
  const branch = branches[parentKey];
  const sideId = branch?.id ?? null;
  const sideError = branch?.error;
  const setSideError = (error: string) => setBranches((current) => ({
    ...current, [parentKey]: { ...current[parentKey], error },
  }));
  const [workspaceOverlayLayout, setWorkspaceOverlayLayout] = useState(false);
  const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [defaultCwd, setDefaultCwd] = useState('');
  const [globalError, setGlobalError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [streamConnected, setStreamConnected] = useState(false);
  const statusVersion = useRef(0);
  const latestStatusRef = useRef<ConnectionStatus | null>(null);
  const selectionEpoch = useRef(0);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadingThreadId, setLoadingThreadId] = useState<string | null>(null);
  const [failedThreadId, setFailedThreadId] = useState<string | null>(null);
  const [sendBusy, setSendBusy] = useState<Record<string, boolean>>({});
  const [awaitingSnapshot, setAwaitingSnapshot] = useState<Record<string, string | null>>({});
  const statusSyncAttemptRef = useRef<Record<string, string>>({});
  const statusSyncLocksRef = useRef(new Set<string>());
  const [statusSyncBusy, setStatusSyncBusy] = useState<Record<string, boolean>>({});
  const [approvalBusy, setApprovalBusy] = useState<Record<string, boolean>>({});
  const [nearBottom, setNearBottom] = useState(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLElement>(null);
  const historyScrollAnchorRef = useRef<{ threadId: string; element: HTMLElement; top: number } | null>(null);
  const navButtonRef = useRef<HTMLButtonElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const layoutRef = useRef({ narrowLayout: false, mobileNavOpen: false, desktopSidebarCollapsed: false });
  const previousDeleteConfirmationRef = useRef<DeleteConfirmation | null>(null);
  const restoreDeleteFocusRef = useRef(false);
  const skipDrawerInitialFocusRef = useRef(false);
  const workspaceTriggerRef = useRef<HTMLButtonElement>(null);
  const workspacePanelRef = useRef<HTMLElement>(null);
  const restoreWorkspaceFocus = useRef(false);
  const streamRef = useRef<EventSource | null>(null);
  const authRef = useRef(auth);
  authRef.current = auth;
  layoutRef.current = { narrowLayout, mobileNavOpen, desktopSidebarCollapsed };
  const theme: Theme = themePreference === 'system' ? (systemPrefersDark ? 'dark' : 'light') : themePreference;

  function closeDeleteConfirmation(restoreFocus: boolean) {
    if (!deleteConfirmationRef.current) return;
    deleteConfirmationRef.current = null;
    setDeleteConfirmation(null);
    restoreDeleteFocusRef.current = restoreFocus;
    if (layoutRef.current.narrowLayout && layoutRef.current.mobileNavOpen) skipDrawerInitialFocusRef.current = true;
  }

  function requestDeleteConfirmation(thread: ThreadSummary, trigger: HTMLButtonElement) {
    if (deleteConfirmationRef.current || authRef.current !== 'signed-in' || deletingThreadIdsRef.current.has(thread.id) || deletedThreadIdsRef.current.has(thread.id)) return;
    setPermissionMenuOpen(false);
    setAttachmentMenuOpen(false);
    setModelPickerOpen(null);
    setProjectMenuOpen(false);
    setQueueMenuId(null);
    const confirmation = { thread, generation: authGenerationRef.current, trigger };
    deleteConfirmationRef.current = confirmation;
    restoreDeleteFocusRef.current = false;
    setDeleteConfirmation(confirmation);
  }

  function confirmDeleteThread() {
    const confirmation = deleteConfirmationRef.current;
    if (!confirmation) return;
    const isCurrent = confirmation.generation === authGenerationRef.current
      && authRef.current === 'signed-in'
      && !deletedThreadIdsRef.current.has(confirmation.thread.id)
      && threads.some((thread) => thread.id === confirmation.thread.id);
    closeDeleteConfirmation(true);
    if (!isCurrent) return;
    void deleteThread(confirmation.thread, confirmation.generation);
  }

  useLayoutEffect(() => {
    if (deleteConfirmation) {
      previousDeleteConfirmationRef.current = deleteConfirmation;
      return;
    }
    const previous = previousDeleteConfirmationRef.current;
    previousDeleteConfirmationRef.current = null;
    if (!previous || !restoreDeleteFocusRef.current) return;
    restoreDeleteFocusRef.current = false;
    const trigger = previous.trigger;
    const usable = (element: HTMLElement | null | undefined) => Boolean(element?.isConnected
      && !(element as HTMLButtonElement).disabled
      && element.getAttribute('aria-hidden') !== 'true'
      && !element.closest('[inert], [aria-hidden="true"]'));
    if (usable(trigger)) {
      trigger.focus();
      return;
    }
    if (layoutRef.current.narrowLayout && layoutRef.current.mobileNavOpen) {
      const replacement = sidebarRef.current?.querySelector<HTMLButtonElement>('.thread-item:not([aria-hidden="true"]), .sidebar-collapse');
      if (usable(replacement)) replacement?.focus();
      return;
    }
    if (layoutRef.current.narrowLayout) navButtonRef.current?.focus();
    else if (layoutRef.current.desktopSidebarCollapsed) sidebarRef.current?.querySelector<HTMLButtonElement>('.sidebar-collapse')?.focus();
    else sidebarRef.current?.querySelector<HTMLButtonElement>('.new-chat-button, .thread-item')?.focus();
  }, [deleteConfirmation]);

  useEffect(() => () => {
    const recognizer = dictationRef.current;
    if (!recognizer) return;
    recognizer.onresult = null;
    recognizer.onend = null;
    recognizer.onerror = null;
    try { recognizer.stop(); } catch { /* Recognition may already have ended. */ }
  }, []);

  function updateDraftAttachments(key: string, update: (current: DraftAttachment[]) => DraftAttachment[]) {
    if (!isMountedRef.current) return;
    const nextForKey = update(draftAttachmentsRef.current[key] || []);
    draftAttachmentsRef.current = { ...draftAttachmentsRef.current, [key]: nextForKey };
    setDraftAttachments((current) => ({ ...current, [key]: nextForKey }));
  }

  function clearAllDraftAttachments() {
    attachmentUploadQueueRef.current = [];
    for (const { controller } of attachmentUploadControllersRef.current.values()) controller.abort();
    for (const attachments of Object.values(draftAttachmentsRef.current)) {
      for (const attachment of attachments) {
        if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
        if (attachment.uploaded?.id) void fetch(appPath(`/api/attachments/${encodeURIComponent(attachment.uploaded.id)}`), { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
      }
    }
    draftAttachmentsRef.current = {};
    setDraftAttachments({});
    setAttachmentNotice({});
  }

  const discardDraftAttachmentsForKey = useCallback((key: string) => {
    const attachments = draftAttachmentsRef.current[key] || [];
    attachmentUploadQueueRef.current = attachmentUploadQueueRef.current.filter((item) => item.draftKey !== key);
    for (const attachment of attachments) {
      const upload = attachmentUploadControllersRef.current.get(attachment.key);
      if (upload) {
        upload.controller.abort();
        attachmentUploadControllersRef.current.delete(attachment.key);
      }
      if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
      if (attachment.uploaded?.id) void fetch(appPath(`/api/attachments/${encodeURIComponent(attachment.uploaded.id)}`), { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
    }
    const nextRef = { ...draftAttachmentsRef.current };
    delete nextRef[key];
    draftAttachmentsRef.current = nextRef;
    setDraftAttachments((current) => { const next = { ...current }; delete next[key]; return next; });
    setAttachmentNotice((current) => { const next = { ...current }; delete next[key]; return next; });
  }, []);

  function writePendingSubmissions(next: Record<string, PendingSubmission[]>) {
    pendingSubmissionsRef.current = next;
    setPendingSubmissions(next);
  }

  function updatePendingSubmission(id: string, update: (message: PendingSubmission) => PendingSubmission | null) {
    const next: Record<string, PendingSubmission[]> = {};
    for (const [key, messages] of Object.entries(pendingSubmissionsRef.current)) {
      const updated = messages.flatMap((message) => {
        if (message.id !== id) return [message];
        const value = update(message);
        return value ? [value] : [];
      });
      if (updated.length) next[key] = updated;
    }
    writePendingSubmissions(next);
  }

  function addPendingSubmission(key: string, message: PendingSubmission) {
    writePendingSubmissions({ ...pendingSubmissionsRef.current, [key]: [...(pendingSubmissionsRef.current[key] || []), message] });
  }

  function removeFailedPendingSubmission(threadId: string | null, text: string, attachments: UploadedAttachment[]) {
    const attachmentIds = attachments.map((item) => item.id).sort().join('\u0000');
    const next: Record<string, PendingSubmission[]> = {};
    for (const [key, messages] of Object.entries(pendingSubmissionsRef.current)) {
      const updated = messages.filter((pending) => pending.status !== 'failed'
        || pending.threadId !== threadId
        || pending.text !== text
        || pending.attachments.map((item) => item.id).sort().join('\u0000') !== attachmentIds);
      if (updated.length) next[key] = updated;
    }
    writePendingSubmissions(next);
  }

  function movePendingSubmission(id: string, key: string, thread: ThreadDetail) {
    const current = Object.values(pendingSubmissionsRef.current).flat().find((message) => message.id === id);
    if (!current) return;
    const next: Record<string, PendingSubmission[]> = {};
    for (const [existingKey, messages] of Object.entries(pendingSubmissionsRef.current)) {
      const rest = messages.filter((message) => message.id !== id);
      if (rest.length) next[existingKey] = rest;
    }
    const moved = { ...current, threadId: thread.id, baselineMessageIds: thread.messages.map((message) => message.id) };
    next[key] = [...(next[key] || []), moved];
    writePendingSubmissions(next);
  }

  function removePendingSubmission(id: string) {
    updatePendingSubmission(id, () => null);
  }

  function reconcilePendingSubmissions(thread: ThreadDetail) {
    let changed = false;
    let completedAny = false;
    const next: Record<string, PendingSubmission[]> = {};
    for (const [key, messages] of Object.entries(pendingSubmissionsRef.current)) {
      const updated = messages.flatMap((pending) => {
        if (pending.threadId !== thread.id) return [pending];
        const canonicalIndex = pendingUserIndex(thread, pending);
        const completed = !thread.activeTurnId && (pending.observedActive || (canonicalIndex >= 0 && Boolean(thread.error || thread.messages.slice(canonicalIndex + 1).some((message) => message.role === 'assistant' && message.status !== 'running'))));
        if (completed) completedAny = true;
        if (pending.status === 'uncertain') {
          const queueItem = pending.queueId ? thread.queuedMessages?.find((item) => item.id === pending.queueId) : undefined;
          if (canonicalIndex >= 0 || queueItem?.status === 'queued' || (queueItem?.status === 'failed' && queueItem.retryable !== false)) {
            changed = true;
            return [];
          }
        }
        const nextPending = {
          ...pending,
          confirmed: canonicalIndex >= 0,
          completed: pending.completed || completed,
          observedActive: pending.observedActive || Boolean(thread.activeTurnId),
        };
        if (nextPending.confirmed && (nextPending.observedActive || nextPending.completed) && (pending.status === 'sent' || pending.status === 'uncertain')) {
          changed = true;
          return [];
        }
        if (nextPending.confirmed !== pending.confirmed || nextPending.completed !== pending.completed || nextPending.observedActive !== pending.observedActive) changed = true;
        return [nextPending];
      });
      if (updated.length) next[key] = updated;
    }
    if (changed) writePendingSubmissions(next);
    return completedAny;
  }

  function invalidateReadyAttachments(message: string) {
    for (const [key, attachments] of Object.entries(draftAttachmentsRef.current)) {
      if (attachments.some((attachment) => attachment.status === 'ready' || attachment.status === 'uploading')) {
        for (const attachment of attachments) {
          if (attachment.status === 'uploading') attachmentUploadControllersRef.current.get(attachment.key)?.controller.abort();
          if (attachment.status === 'ready' && attachment.uploaded?.id) void fetch(appPath(`/api/attachments/${encodeURIComponent(attachment.uploaded.id)}`), { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
        }
        updateDraftAttachments(key, (current) => current.map((attachment) => attachment.status === 'ready' || attachment.status === 'uploading'
          ? { ...attachment, status: 'failed', attempt: attachment.attempt + 1, uploaded: undefined, error: message }
          : attachment));
      }
    }
  }

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      const existingAttachments = Object.values(draftAttachmentsRef.current);
      attachmentUploadQueueRef.current = [];
      for (const { controller } of attachmentUploadControllersRef.current.values()) controller.abort();
      draftAttachmentsRef.current = {};
      for (const attachments of existingAttachments) {
        for (const attachment of attachments) if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
      }
    };
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#171918' : '#ffffff');
  }, [theme]);

  useEffect(() => {
    if (themePreference !== 'system') return;
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!media) return;
    const update = () => setSystemPrefersDark(media.matches);
    update();
    if (media.addEventListener) {
      media.addEventListener('change', update);
      return () => media.removeEventListener('change', update);
    }
    media.addListener?.(update);
    return () => media.removeListener?.(update);
  }, [themePreference]);

  useEffect(() => { document.title = displayName; }, [displayName]);

  function changeDisplayName(name: string) {
    setCustomDisplayName(name);
    const trimmed = name.trim();
    if (trimmed) safelySetStoredValue(displayNameStorageKey, trimmed);
    else safelyRemoveStoredValue(displayNameStorageKey);
  }

  const chooseThemePreference = useCallback((preference: ThemePreference) => {
    setThemePreference(preference);
    safelySetStoredValue(THEME_STORAGE_KEY, preference);
  }, []);

  function isThreadReadOnly(threadId = selectedIdRef.current) {
    return Boolean(threadId && (invalidatedThreadIdsRef.current.has(threadId) || threadMapRef.current[threadId]?.readOnly));
  }

  const invalidateThreads = useCallback((threadIds: Iterable<string>, force = false) => {
    let changed = false;
    for (const id of threadIds) {
      if (!id) continue;
      const fresh = !invalidatedThreadIdsRef.current.has(id);
      if (!fresh && !force) continue;
      invalidatedThreadIdsRef.current.add(id);
      if (id === selectedIdRef.current) setFailedThreadId(null);
      threadVersions.current[id] = (threadVersions.current[id] || 0) + 1;
      changed ||= fresh;
    }
    if (changed) setInvalidatedThreadIds(new Set(invalidatedThreadIdsRef.current));
  }, []);

  const validateThread = useCallback((threadId: string) => {
    if (!invalidatedThreadIdsRef.current.delete(threadId)) return;
    setInvalidatedThreadIds(new Set(invalidatedThreadIdsRef.current));
  }, []);

  const choosePermissionMode = useCallback((mode: PermissionMode) => {
    if (isThreadReadOnly()) return;
    setPermissionMode(mode);
    safelySetStoredValue(PERMISSION_MODE_STORAGE_KEY, mode);
  }, []);

  const toggleTheme = useCallback(() => {
    chooseThemePreference(theme === 'dark' ? 'light' : 'dark');
  }, [chooseThemePreference, theme]);

  const updateThread = useCallback((thread: ThreadDetail, source: 'event' | 'response' = 'event', expectedVersion?: number) => {
    if (!isThreadDetail(thread)) {
      setGlobalError('服务端返回的对话详情格式无效，未更新当前内容。');
      return false;
    }
    if (deletedThreadIdsRef.current.has(thread.id)) return false;
    const previousDetail = threadMapRef.current[thread.id];
    if (thread.revision && previousDetail?.revision && thread.revision.epoch === previousDetail.revision.epoch) {
      const difference = thread.revision.sequence - previousDetail.revision.sequence;
      if (difference < 0 || (difference === 0 && source === 'event')) return false;
    }
    if (source === 'event') {
      threadVersions.current[thread.id] = (threadVersions.current[thread.id] || 0) + 1;
    } else if (expectedVersion !== undefined && (threadVersions.current[thread.id] || 0) !== expectedVersion) {
      return false;
    }
    sidebarStatusFenceRef.current[thread.id] = (sidebarStatusFenceRef.current[thread.id] || 0) + 1;
    if (sidebarStatusesRef.current[thread.id]) {
      const nextStatuses = { ...sidebarStatusesRef.current };
      delete nextStatuses[thread.id];
      sidebarStatusesRef.current = nextStatuses;
      setSidebarStatuses(nextStatuses);
    }
    // Legacy snapshots replay the last retry counter even after output resumes.
    // Only retryMessage carries live progress with a reliable end signal.
    if (isReconnectProgress(thread.error)) thread = { ...thread, error: undefined };
    validateThread(thread.id);
    const completedTurn = reconcilePendingSubmissions(thread);
    if (thread.activeTurnId || completedTurn) {
      setAwaitingSnapshot((current) => current[thread.id] ? { ...current, [thread.id]: null } : current);
    }
    threadMapRef.current = { ...threadMapRef.current, [thread.id]: thread };
    setThreadMap((current) => ({ ...current, [thread.id]: thread }));
    setThreads((current) => {
      const byId = new Map(current.map((item) => [item.id, item]));
      byId.set(thread.id, threadSummary(thread, byId.get(thread.id) ?? previousDetail));
      return sortThreadsByRecentUpdate([...byId.values()]);
    });
    return true;
  }, [validateThread]);

  const applyDeletedThread = useCallback((threadId: string) => {
    if (deletedThreadIdsRef.current.has(threadId)) return;
    deletedThreadIdsRef.current.delete(threadId);
    deletedThreadIdsRef.current.set(threadId, Date.now());
    setBranches((current) => Object.fromEntries(Object.entries(current)
      .filter(([parent, branch]) => parent !== threadId && branch.id !== threadId)));
    while (deletedThreadIdsRef.current.size > MAX_DELETED_THREAD_IDS) {
      const oldest = deletedThreadIdsRef.current.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      deletedThreadIdsRef.current.delete(oldest);
    }
    setOpenThreadRowId((current) => current === threadId ? null : current);
    if (deleteConfirmationRef.current?.thread.id === threadId) closeDeleteConfirmation(true);
    setThreadDeleteError((current) => current?.threadId === threadId ? null : current);
    for (const key of [...steeringQueueLocksRef.current.keys()]) {
      if (key.startsWith(`${threadId}:`)) steeringQueueLocksRef.current.delete(key);
    }
    setSteeringQueueIds((current) => {
      const next = { ...current };
      for (const key of Object.keys(next)) if (key.startsWith(`${threadId}:`)) delete next[key];
      return next;
    });
    setThreads((current) => current.filter((thread) => thread.id !== threadId));
    if (sidebarStatusesRef.current[threadId]) {
      const nextStatuses = { ...sidebarStatusesRef.current };
      delete nextStatuses[threadId];
      sidebarStatusesRef.current = nextStatuses;
      setSidebarStatuses(nextStatuses);
    }
    delete sidebarStatusFenceRef.current[threadId];
    const nextThreadMap = { ...threadMapRef.current };
    delete nextThreadMap[threadId];
    threadMapRef.current = nextThreadMap;
    setThreadMap(nextThreadMap);
    validateThread(threadId);
    setDrafts((current) => { const next = { ...current }; delete next[threadId]; return next; });
    discardDraftAttachmentsForKey(threadId);
    const pending = Object.fromEntries(Object.entries(pendingSubmissionsRef.current).flatMap(([key, messages]) => {
      const keep = messages.filter((message) => message.threadId !== threadId);
      return keep.length ? [[key, keep]] : [];
    }));
    pendingSubmissionsRef.current = pending;
    setPendingSubmissions(pending);
    setAwaitingSnapshot((current) => { const next = { ...current }; delete next[threadId]; return next; });
    setSendBusy((current) => { const next = { ...current }; delete next[threadId]; return next; });
    setStatusSyncBusy((current) => { const next = { ...current }; delete next[threadId]; return next; });
    setApprovalBusy((current) => { const next = { ...current }; delete next[threadId]; return next; });
    const syncMarker = statusSyncAttemptRef.current[threadId];
    if (syncMarker) statusSyncLocksRef.current.delete(syncMarker);
    delete statusSyncAttemptRef.current[threadId];
    delete threadVersions.current[threadId];
    sendLocksRef.current.delete(threadId);
    setModelOverrides((current) => { const next = { ...current }; delete next[threadId]; return next; });
    if (selectedIdRef.current === threadId) {
      selectionEpoch.current += 1;
      selectedIdRef.current = null;
      setSelectedId(null);
      setLoadingThreadId((current) => current === threadId ? null : current);
      safelyRemoveStoredValue('mac-chat-selected-thread');
    }
  }, [discardDraftAttachmentsForKey, validateThread]);

  const applyThreadTitle = useCallback((threadId: string, title: string) => {
    if (!title || deletedThreadIdsRef.current.has(threadId)) return;
    if (!threadMapRef.current[threadId] && !threadsRef.current.some((thread) => thread.id === threadId)) return;
    const detail = threadMapRef.current[threadId];
    threadVersions.current[threadId] = (threadVersions.current[threadId] || 0) + 1;
    if (detail && detail.title !== title) {
      const updated = { ...detail, title };
      threadMapRef.current = { ...threadMapRef.current, [threadId]: updated };
      setThreadMap((current) => ({ ...current, [threadId]: updated }));
    }
    setThreads((current) => current.map((thread) => thread.id === threadId ? { ...thread, title } : thread));
  }, []);

  async function renameThread(threadId: string, title: string) {
    const generation = authGenerationRef.current;
    const updated = await callApi<{ title: string }>(`/api/threads/${encodeURIComponent(threadId)}`, { method: 'PATCH', body: { title } });
    if (generation === authGenerationRef.current && authRef.current === 'signed-in') applyThreadTitle(threadId, updated.title);
  }

  async function deleteThread(thread: ThreadSummary, generation: number) {
    if (deletingThreadIdsRef.current.has(thread.id)) return;
    if (generation !== authGenerationRef.current || authRef.current !== 'signed-in' || deletedThreadIdsRef.current.has(thread.id)) return;
    const requestToken = Symbol(thread.id);
    setThreadDeleteError(null);
    deletingThreadIdsRef.current.set(thread.id, requestToken);
    setDeletingThreadId(thread.id);
    try {
      await callApi<{ ok: true }>(`/api/threads/${encodeURIComponent(thread.id)}`, { method: 'DELETE' });
      if (authGenerationRef.current !== generation || authRef.current !== 'signed-in') return;
      applyDeletedThread(thread.id);
    } catch (reason) {
      if (authGenerationRef.current === generation && authRef.current === 'signed-in' && !deletedThreadIdsRef.current.has(thread.id)) {
        setThreadDeleteError({ threadId: thread.id, message: reason instanceof Error ? reason.message : '删除对话失败，请重试。' });
      }
    } finally {
      if (deletingThreadIdsRef.current.get(thread.id) === requestToken) {
        deletingThreadIdsRef.current.delete(thread.id);
        if (authGenerationRef.current === generation) setDeletingThreadId((current) => current === thread.id ? null : current);
      }
    }
  }

  const handleUnauthorized = useCallback((code?: string) => {
    if (authRef.current !== 'signed-out') {
      authGenerationRef.current += 1;
      historySyncAgainRef.current = false;
      if (historySyncTimerRef.current !== null) window.clearTimeout(historySyncTimerRef.current);
      historySyncTimerRef.current = null;
      historySyncRef.current = null;
      historySyncGenerationRef.current = null;
      resyncNoticeRef.current = { droppedEvents: 0, droppedErrors: 0, reportedErrors: 0, recentErrors: [] };
      statusInvalidatedThreadsRef.current = false;
      authRef.current = 'signed-out';
      writePendingSubmissions({});
      setAwaitingSnapshot({});
      setSendBusy({});
      sendLocksRef.current.clear();
      steeringQueueLocksRef.current.clear();
      setSteeringQueueIds({});
      interruptLocksRef.current.clear();
      setInterruptStates({});
      setDrafts({ __new__: '' });
      setBranches({});
      setWorkspaceTab('home');
      setThreadMap({});
      threadMapRef.current = {};
      threadVersions.current = {};
      sidebarStatusesRef.current = {};
      setSidebarStatuses({});
      sidebarStatusFenceRef.current = {};
      sidebarStatusCursorRef.current = 0;
      sidebarConnectionEpochRef.current += 1;
      invalidatedThreadIdsRef.current.clear();
      setInvalidatedThreadIds(new Set());
      statusInvalidatedThreadsRef.current = false;
      deletedThreadIdsRef.current.clear();
      deletingThreadIdsRef.current.clear();
      setDeletingThreadId(null);
      setThreadDeleteError(null);
      closeDeleteConfirmation(false);
      setOpenThreadRowId(null);
      setThreads([]);
      selectedIdRef.current = null;
      setSelectedId(null);
      selectionEpoch.current += 1;
      safelyRemoveStoredValue('mac-chat-selected-thread');
      clearAllDraftAttachments();
      streamRef.current?.close();
      streamRef.current = null;
      setAuth('signed-out');
      setStatus(null);
      latestStatusRef.current = null;
      setConnectionError('');
      setStreamConnected(false);
      if (code === 'authentication_required' && isPortalAppPath()) window.location.replace('/portal/login/');
    }
  }, []);

  const callApi = useCallback(async <T,>(url: string, init?: ApiInit): Promise<T> => {
    const generation = authGenerationRef.current;
    try { return await request<T>(url, init); }
    catch (reason) {
      if ((reason as ApiError)?.status === 401 && authGenerationRef.current === generation) handleUnauthorized((reason as ApiError).code);
      throw reason;
    }
  }, [handleUnauthorized]);

  const callThreadDetail = useCallback(async (url: string, init?: ApiInit) =>
    requireThreadDetail(await callApi<unknown>(url, init)), [callApi]);

  const loadWorkspaceDirectory = useCallback((id: string, path: string, signal: AbortSignal) => {
    const query = new URLSearchParams();
    if (path) query.set('path', path);
    return callApi<WorkspaceDirectory>(`/api/threads/${encodeURIComponent(id)}/files${query.size ? `?${query}` : ''}`, { signal });
  }, [callApi]);
  const loadWorkspaceFile = useCallback((id: string, path: string, signal: AbortSignal) => {
    const query = new URLSearchParams({ path });
    return callApi<WorkspaceFile>(`/api/threads/${encodeURIComponent(id)}/file?${query}`, { signal });
  }, [callApi]);

  const synchronizeSubmittedThread = useCallback(async (threadId: string, marker: string) => {
    if (statusSyncLocksRef.current.has(marker)) return;
    statusSyncLocksRef.current.add(marker);
    const generation = authGenerationRef.current;
    const expectedVersion = threadVersions.current[threadId] || 0;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    setStatusSyncBusy((current) => ({ ...current, [threadId]: true }));
    try {
      // This read starts after POST acknowledgement. An idle pre-ack SSE alone
      // cannot establish completion: it may only contain the server placeholder.
      const thread = await callThreadDetail(`/api/threads/${encodeURIComponent(threadId)}?mode=${permissionModeRef.current}`, { signal: controller.signal });
      if (authGenerationRef.current !== generation || authRef.current !== 'signed-in' || controller.signal.aborted) return;
      if (!updateThread(thread, 'response', expectedVersion)) return;
      setAwaitingSnapshot((current) => current[threadId] === marker ? { ...current, [threadId]: null } : current);
      if (!thread.activeTurnId) {
        const next: Record<string, PendingSubmission[]> = {};
        for (const [key, messages] of Object.entries(pendingSubmissionsRef.current)) {
          const updated = messages.flatMap((pending) => {
            if (pending.threadId !== threadId || pending.status !== 'sent') return [pending];
            return pendingUserIndex(thread, pending) >= 0 ? [] : [{ ...pending, completed: true }];
          });
          if (updated.length) next[key] = updated;
        }
        writePendingSubmissions(next);
      }
    } catch (reason) {
      if (authGenerationRef.current === generation && authRef.current === 'signed-in' && (reason as ApiError)?.status !== 401) {
        setGlobalError(controller.signal.aborted ? '状态同步超时，消息不会自动重发，请重新同步。' : reason instanceof Error ? reason.message : '无法同步任务状态。');
      }
    } finally {
      window.clearTimeout(timeout);
      statusSyncLocksRef.current.delete(marker);
      if (authGenerationRef.current === generation) setStatusSyncBusy((current) => ({ ...current, [threadId]: false }));
    }
  }, [callThreadDetail, callApi, updateThread]);

  const loadModels = useCallback(async () => {
    setModelLoading(true);
    setModelLoadError('');
    try {
      const result = await callApi<{ models: ModelOption[] }>('/api/models');
      if (!Array.isArray(result?.models)) throw new Error('模型目录格式无法识别。');
      setModelOptions(result.models.filter((item) => typeof item?.id === 'string' && typeof item?.model === 'string' && typeof item?.displayName === 'string'));
    } catch (reason) {
      setModelOptions([]);
      setModelLoadError(reason instanceof Error ? reason.message : '无法读取模型目录。');
    } finally { setModelLoading(false); }
  }, [callApi]);

  useEffect(() => {
    if (auth !== 'signed-in') {
      modelLoadInitialized.current = false;
      modelConnectionWasReady.current = false;
      return;
    }
    const connected = Boolean(status?.connected);
    if (!modelLoadInitialized.current) {
      modelLoadInitialized.current = true;
      void loadModels();
    } else if (connected && modelConnectionWasReady.current === false) {
      void loadModels();
    }
    modelConnectionWasReady.current = connected;
  }, [auth, status?.connected, loadModels]);

  const applyStatus = useCallback((nextStatus: ConnectionStatus, expectedVersion?: number) => {
    if (expectedVersion !== undefined && statusVersion.current !== expectedVersion) return false;
    if (latestStatusRef.current?.connected !== nextStatus.connected) sidebarConnectionEpochRef.current += 1;
    if (!nextStatus.connected && Object.keys(sidebarStatusesRef.current).length) {
      sidebarStatusesRef.current = {};
      setSidebarStatuses({});
    }
    statusVersion.current += 1;
    latestStatusRef.current = nextStatus;
    setStatus(nextStatus);
    setConnectionError(nextStatus.error || '');
    if (!nextStatus.connected) invalidateReadyAttachments('Mac 连接已断开，请重新上传附件。');
    return true;
  }, []);

  useEffect(() => {
    if (auth !== 'signed-in' || !status?.connected) return;
    const generation = authGenerationRef.current;
    let active = true;
    let timer: number | null = null;

    const schedule = (delay = SIDEBAR_STATUS_POLL_INTERVAL_MS) => {
      if (!active || timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        void poll();
      }, delay);
    };

    const poll = async () => {
      if (!active || document.hidden || authGenerationRef.current !== generation || authRef.current !== 'signed-in'
        || !latestStatusRef.current?.connected) return;
      if (sidebarStatusInFlightRef.current) {
        sidebarStatusPollWakeRequestedRef.current = true;
        return;
      }

      const listedIds = threadsRef.current
        .map((thread) => isThreadSummary(thread) ? thread.id : '')
        .filter(Boolean)
        .filter((id) => !deletedThreadIdsRef.current.has(id) && !deletingThreadIdsRef.current.has(id));
      if (listedIds.length === 0) {
        schedule();
        return;
      }
      const start = sidebarStatusCursorRef.current % listedIds.length;
      const ids = Array.from({ length: Math.min(SIDEBAR_STATUS_BATCH_SIZE, listedIds.length) }, (_, index) => listedIds[(start + index) % listedIds.length]!);
      sidebarStatusCursorRef.current = (start + ids.length) % listedIds.length;
      const fences = Object.fromEntries(ids.map((id) => [id, sidebarStatusFenceRef.current[id] || 0]));
      const connectionEpoch = sidebarConnectionEpochRef.current;
      const controller = new AbortController();
      const flight = { controller };
      sidebarStatusInFlightRef.current = flight;
      try {
        const query = new URLSearchParams();
        for (const id of ids) query.append('id', id);
        const result = await callApi<ThreadStatusList>(`/api/threads/status?${query}`, { signal: controller.signal });
        if (!active || controller.signal.aborted || document.hidden || authGenerationRef.current !== generation
          || authRef.current !== 'signed-in' || !latestStatusRef.current?.connected
          || sidebarConnectionEpochRef.current !== connectionEpoch) return;

        const listedNow = new Set(threadsRef.current.filter(isThreadSummary).map((thread) => thread.id));
        const accepted = (Array.isArray(result?.statuses) ? result.statuses : []).filter(isThreadStatusSummary).filter((summary) => ids.includes(summary.id)
          && listedNow.has(summary.id)
          && !deletedThreadIdsRef.current.has(summary.id) && !deletingThreadIdsRef.current.has(summary.id)
          && (sidebarStatusFenceRef.current[summary.id] || 0) === fences[summary.id]);
        if (accepted.length) {
          const nextStatuses = { ...sidebarStatusesRef.current };
          for (const summary of accepted) nextStatuses[summary.id] = summary;
          sidebarStatusesRef.current = nextStatuses;
          setSidebarStatuses(nextStatuses);
          const byId = new Map(accepted.map((summary) => [summary.id, summary]));
          setThreads((current) => sortThreadsByRecentUpdate(current.map((thread) => {
            const summary = byId.get(thread.id);
            if (!summary) return thread;
            const incomingSortAt = summary.activity === 'idle' && Number.isFinite(summary.sortAt) ? summary.sortAt : undefined;
            const currentSortAt = thread.sortAt ?? thread.updatedAt;
            const sortAt = incomingSortAt !== undefined && incomingSortAt >= currentSortAt ? incomingSortAt : thread.sortAt;
            return sortAt !== undefined ? { ...thread, sortAt } : thread;
          })));
        }
      } catch {
        // Status polling is advisory; failures retry on the next bounded interval.
      } finally {
        if (sidebarStatusInFlightRef.current === flight) sidebarStatusInFlightRef.current = null;
        if (sidebarStatusPollWakeRequestedRef.current) {
          sidebarStatusPollWakeRequestedRef.current = false;
          sidebarStatusPollWakeRef.current?.();
        } else if (active && !document.hidden && authGenerationRef.current === generation
          && authRef.current === 'signed-in' && latestStatusRef.current?.connected) schedule();
      }
    };

    const wake = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      schedule(0);
    };
    sidebarStatusPollWakeRef.current = wake;
    const onVisibilityChange = () => {
      if (document.hidden) {
        if (timer !== null) window.clearTimeout(timer);
        timer = null;
        sidebarStatusInFlightRef.current?.controller.abort();
      } else schedule(0);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    schedule(0);
    return () => {
      active = false;
      if (sidebarStatusPollWakeRef.current === wake) sidebarStatusPollWakeRef.current = null;
      sidebarStatusPollWakeRequestedRef.current = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (timer !== null) window.clearTimeout(timer);
      sidebarStatusInFlightRef.current?.controller.abort();
    };
  }, [auth, callApi, status?.connected]);

  useEffect(() => {
    if (threads.length > 0 && auth === 'signed-in' && status?.connected) sidebarStatusPollWakeRef.current?.();
  }, [auth, status?.connected, threads.length]);

  const synchronizeHistory = useCallback(({ repeatIfRunning = false, foreground = false } = {}) => {
    if (historySyncRef.current && authGenerationRef.current !== historySyncGenerationRef.current) {
      historySyncAgainRef.current = false;
      historySyncRef.current = null;
    }
    if (historySyncRef.current) {
      if (repeatIfRunning) historySyncAgainRef.current = true;
      return historySyncRef.current;
    }
    const generation = authGenerationRef.current;
    historySyncGenerationRef.current = generation;
    let sync!: Promise<void>;
    let preserveCurrent = foreground;
    sync = (async () => {
      do {
        const recover = !preserveCurrent;
        preserveCurrent = false;
        historySyncAgainRef.current = false;
        historySyncStartedAtRef.current = Date.now();
        if (authGenerationRef.current !== generation || authRef.current !== 'signed-in') return;
        const knownIds = new Set([...threadsRef.current.map((thread) => thread.id), ...Object.keys(threadMapRef.current)]);
        if (selectedIdRef.current) knownIds.add(selectedIdRef.current);
        if (recover) invalidateThreads(knownIds, true);
        const syncSelection = selectedIdRef.current;
        const versionsAtStart = { ...threadVersions.current };
        const statusVersionAtStart = statusVersion.current;
        const notice = resyncNoticeRef.current;
        const unreportedErrors = notice.droppedErrors - notice.reportedErrors;
        try {
          const session = await callApi<{ authenticated: boolean }>('/api/session');
          if (authGenerationRef.current !== generation || authRef.current !== 'signed-in') return;
          if (!session.authenticated) { handleUnauthorized(); return; }
          const nextStatus = await callApi<ConnectionStatus>('/api/status');
          if (authGenerationRef.current !== generation || authRef.current !== 'signed-in') return;
          const applied = applyStatus(nextStatus, statusVersionAtStart);
          const currentStatus = applied ? nextStatus : latestStatusRef.current || nextStatus;
          if (applied) setDefaultCwd((current) => current || nextStatus.cwd || '');
          if (!currentStatus.connected) return;

          // Reconcile only the visible first page and the selected thread.
          // Older pages remain an on-demand history index; absence from the
          // first page is not proof of deletion (nor permission to erase drafts).
          const firstPage = normalizeThreadList(await callApi<unknown>('/api/threads'));
          const reconciledFirstPage = firstPage.threads.map((thread) => preserveKnownCompletion(thread, threadMapRef.current));
          const summaries = new Map(reconciledFirstPage.map((thread) => [thread.id, thread]));
          if (authGenerationRef.current !== generation || authRef.current !== 'signed-in') return;
          setThreads((current) => {
            const next = new Map(current.filter((summary) => !deletedThreadIdsRef.current.has(summary.id)).map((summary) => [summary.id, summary]));
            for (const summary of reconciledFirstPage) {
              if (!deletedThreadIdsRef.current.has(summary.id)) {
                next.set(summary.id, preserveSidebarSortAt(summary, next.get(summary.id) ?? threadMapRef.current[summary.id]));
              }
            }
            for (const previous of current) {
              if (deletedThreadIdsRef.current.has(previous.id)) continue;
              const live = summaries.get(previous.id);
              const eventVersionAdvanced = (threadVersions.current[previous.id] || 0) > (versionsAtStart[previous.id] || 0);
              if (eventVersionAdvanced) {
                const eventThread = threadMapRef.current[previous.id];
                next.set(previous.id, eventThread ? threadSummary(eventThread, next.get(previous.id) ?? previous) : previous);
              } else if (live) next.set(previous.id, preserveSidebarSortAt(live, next.get(previous.id) ?? previous));
              else next.set(previous.id, previous);
            }
            return sortThreadsByRecentUpdate([...next.values()]);
          });
          setNextCursor(firstPage.nextCursor);

          const selected = selectedIdRef.current;
          if (selected && currentStatus.connected && !deletedThreadIdsRef.current.has(selected)) {
            const expectedVersion = threadVersions.current[selected] || 0;
            if (recover) setLoadingThreadId(selected);
            try {
              const thread = await callThreadDetail(`/api/threads/${encodeURIComponent(selected)}?mode=${permissionModeRef.current}`);
              if (authGenerationRef.current !== generation || authRef.current !== 'signed-in') return;
              updateThread(thread, 'response', expectedVersion);
            } catch (reason) {
              if (authGenerationRef.current !== generation || authRef.current !== 'signed-in') return;
              if (Number((reason as ApiError)?.status) === 404 && (reason as Error).message === '该对话已被删除。'
                && (threadVersions.current[selected] || 0) === (expectedVersion || 0)
                && !deletedThreadIdsRef.current.has(selected)) applyDeletedThread(selected);
              else if (recover && (threadVersions.current[selected] || 0) === expectedVersion && selectedIdRef.current === selected) {
                setFailedThreadId(selected);
                throw reason;
              }
            } finally {
              if (recover && authGenerationRef.current === generation && selectedIdRef.current === selected) {
                setLoadingThreadId((current) => current === selected ? null : current);
              }
            }
          }
          if (authGenerationRef.current !== generation || authRef.current !== 'signed-in') return;
          notice.reportedErrors = notice.droppedErrors;
          if (unreportedErrors > 0) {
            const detail = notice.recentErrors.length ? notice.recentErrors.join('；') : '部分错误通知因实时流拥塞而无法恢复，请检查当前会话及 Codex 连接。';
            setGlobalError(`实时流中有 ${unreportedErrors} 个错误通知未能逐条送达；历史和当前会话已重新读取。${detail}`);
          }
        } catch (reason) {
          if (recover && authGenerationRef.current === generation && authRef.current === 'signed-in') {
            if (syncSelection && syncSelection === selectedIdRef.current
              && threadVersions.current[syncSelection] === versionsAtStart[syncSelection]) setFailedThreadId(syncSelection);
            if (Number((reason as ApiError)?.status) !== 401) setGlobalError(reason instanceof Error ? reason.message : '无法重新同步历史对话。');
          }
        }
      } while (historySyncAgainRef.current && authGenerationRef.current === generation && authRef.current === 'signed-in');
    })().finally(() => {
      if (historySyncRef.current === sync) historySyncRef.current = null;
      if (historySyncGenerationRef.current === generation && historySyncAgainRef.current && authGenerationRef.current === generation && authRef.current === 'signed-in') {
        historySyncAgainRef.current = false;
        void synchronizeHistoryRef.current();
      }
    });
    historySyncRef.current = sync;
    return sync;
  }, [applyDeletedThread, applyStatus, callApi, callThreadDetail, handleUnauthorized, invalidateThreads, updateThread]);

  synchronizeHistoryRef.current = synchronizeHistory;

  useEffect(() => {
    if (auth !== 'signed-in') return;
    let wasHidden = document.hidden;
    const onVisibilityChange = () => {
      if (document.hidden) wasHidden = true;
      else if (wasHidden) {
        wasHidden = false;
        void synchronizeHistory({ foreground: true });
      }
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && !document.hidden) void synchronizeHistory({ foreground: true });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [auth, synchronizeHistory]);

  const handleResyncEvent = useCallback((event: Extract<ServerEvent, { type: 'resync' }>) => {
    const current = resyncNoticeRef.current;
    resyncNoticeRef.current = {
      droppedEvents: Math.min(Number.MAX_SAFE_INTEGER, current.droppedEvents + (event.droppedEvents ?? 0)),
      droppedErrors: Math.min(Number.MAX_SAFE_INTEGER, current.droppedErrors + (event.droppedErrors ?? 0)),
      reportedErrors: current.reportedErrors,
      recentErrors: [...new Set([...current.recentErrors, ...(event.recentErrors ?? [])])].slice(-4),
    };
    for (const id of event.deletedThreadIds ?? []) applyDeletedThread(id);
    const knownIds = new Set([...threadsRef.current.map((thread) => thread.id), ...Object.keys(threadMapRef.current)]
      .filter((id) => !deletedThreadIdsRef.current.has(id)));
    if (selectedIdRef.current && !deletedThreadIdsRef.current.has(selectedIdRef.current)) knownIds.add(selectedIdRef.current);
    invalidateThreads(knownIds, true);
    const warnings: string[] = [];
    if ((event.droppedErrors ?? 0) > 0) {
      const details = event.recentErrors?.length ? event.recentErrors.join('；') : '请检查当前会话和 Codex 连接。';
      warnings.push(`实时流拥塞时有 ${event.droppedErrors} 个错误通知未能逐条送达，正在重新同步。${details}`);
    }
    if (event.deletedThreadIdsIncomplete) warnings.push('实时流拥塞时有较多会话删除通知，已同步可明确识别的删除；其他旧历史项会在按需打开并收到明确删除结果时移除。');
    if (warnings.length) setGlobalError(warnings.join(' '));
    if (historySyncTimerRef.current !== null) window.clearTimeout(historySyncTimerRef.current);
    const debounceMs = Math.max(150, 1000 - (Date.now() - historySyncStartedAtRef.current));
    historySyncTimerRef.current = window.setTimeout(() => {
      historySyncTimerRef.current = null;
      void synchronizeHistory({ repeatIfRunning: true });
    }, debounceMs);
  }, [applyDeletedThread, invalidateThreads, synchronizeHistory]);

  const refreshBootstrap = useCallback(async () => {
    setBootError('');
    const session = await callApi<{ authenticated: boolean; requiresToken: boolean }>('/api/session');
    if (!session.authenticated) { setAuth('signed-out'); return; }
    setAuth('signed-in');
    const versionsBeforeFetch = { ...threadVersions.current };
    const statusVersionBeforeFetch = statusVersion.current;
    let bridgeConnected = latestStatusRef.current?.connected || false;
    try {
      const nextStatus = await callApi<ConnectionStatus>('/api/status');
      const applied = applyStatus(nextStatus, statusVersionBeforeFetch);
      const currentStatus = applied ? nextStatus : latestStatusRef.current || nextStatus;
      bridgeConnected = currentStatus.connected;
      if (applied) setDefaultCwd((current) => current || nextStatus.cwd || '');
    } catch (reason) {
      if (statusVersion.current === statusVersionBeforeFetch) {
        setConnectionError(reason instanceof Error ? reason.message : '无法读取 Mac 连接状态。');
      }
    }
    let list: ThreadList | null = null;
    try {
      if (bridgeConnected) list = normalizeThreadList(await callApi<unknown>('/api/threads'));
      else list = { threads: [], nextCursor: null };
      const reconciledThreads = list.threads.map((thread) => preserveKnownCompletion(thread, threadMapRef.current));
      setThreads((current) => {
        const byId = new Map(current.filter((thread) => !deletedThreadIdsRef.current.has(thread.id)).map((thread) => [thread.id, thread]));
        for (const summary of reconciledThreads) {
          if (!deletedThreadIdsRef.current.has(summary.id)) {
            byId.set(summary.id, preserveSidebarSortAt(summary, byId.get(summary.id) ?? threadMapRef.current[summary.id]));
          }
        }
        for (const thread of current) {
          if (deletedThreadIdsRef.current.has(thread.id)) continue;
          if ((threadVersions.current[thread.id] || 0) > (versionsBeforeFetch[thread.id] || 0)) byId.set(thread.id, thread);
          else if (!byId.has(thread.id)) byId.set(thread.id, thread);
        }
        return sortThreadsByRecentUpdate([...byId.values()]);
      });
      setNextCursor(list.nextCursor);
    } catch (reason) {
      setGlobalError(reason instanceof Error ? reason.message : '无法读取对话历史。');
    }
    const remembered = safelyGetStoredValue('mac-chat-selected-thread');
    if (remembered && !deletedThreadIdsRef.current.has(remembered) && list?.threads.some((item) => item.id === remembered)) {
      setSelectedId(remembered);
      selectedIdRef.current = remembered;
      setNearBottom(true);
      setLoadingThreadId(remembered);
      setFailedThreadId(null);
      const version = threadVersions.current[remembered] || 0;
      try {
        const thread = await callThreadDetail(`/api/threads/${encodeURIComponent(remembered)}?mode=${permissionModeRef.current}`);
        updateThread(thread, 'response', version);
      } catch (reason) {
        if (selectedIdRef.current === remembered && (threadVersions.current[remembered] || 0) === version) {
          setFailedThreadId(remembered);
          setGlobalError(reason instanceof Error ? reason.message : '无法恢复对话。');
        }
      }
      finally { setLoadingThreadId((current) => current === remembered ? null : current); }
    }
  }, [applyStatus, callApi, callThreadDetail, updateThread]);

  useEffect(() => {
    let live = true;
    void refreshBootstrap().catch((reason) => {
      if (!live) return;
      if ((reason as ApiError)?.status !== 401) setBootError(reason instanceof Error ? reason.message : '无法连接服务。');
    });
    return () => { live = false; };
  }, [refreshBootstrap]);

  useEffect(() => {
    const media = window.matchMedia(COMPACT_LAYOUT_QUERY);
    let previous = narrowLayout;
    const update = () => {
      const next = media.matches;
      if (next !== previous) {
        previous = next;
        if (sidebarRef.current?.contains(document.activeElement)) navButtonRef.current?.focus();
        if (!next) setMobileNavOpen(false);
      }
      setNarrowLayout(next);
    };
    update();
    media.addEventListener?.('change', update);
    return () => media.removeEventListener?.('change', update);
  }, []);

  useEffect(() => {
    const media = window.matchMedia(WORKSPACE_OVERLAY_QUERY);
    let previous = media.matches;
    const update = () => {
      const next = media.matches;
      if (next !== previous) {
        previous = next;
        if (!next) setWorkspaceOpen(false);
      }
      setWorkspaceOverlayLayout(next);
    };
    update();
    media.addEventListener?.('change', update);
    return () => media.removeEventListener?.('change', update);
  }, []);

  useEffect(() => {
    if (mobileNavOpen || settingsOpen) setWorkspaceOpen(false);
  }, [mobileNavOpen, settingsOpen]);

  useEffect(() => {
    if (!openThreadRowId || deleteConfirmation) return;
    const closeIfOutside = (event: PointerEvent) => {
      if (deleteConfirmationRef.current) return;
      if (event.target instanceof Node) {
        const row = [...(sidebarRef.current?.querySelectorAll<HTMLElement>('.thread-row') || [])].find((candidate) => candidate.dataset.threadId === openThreadRowId);
        if (!row?.contains(event.target)) setOpenThreadRowId(null);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (deleteConfirmationRef.current) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        const row = [...(sidebarRef.current?.querySelectorAll<HTMLElement>('.thread-row') || [])].find((candidate) => candidate.dataset.threadId === openThreadRowId);
        row?.querySelector<HTMLButtonElement>('.thread-item')?.focus();
        setOpenThreadRowId(null);
      }
    };
    document.addEventListener('pointerdown', closeIfOutside);
    document.addEventListener('keydown', closeOnEscape, true);
    return () => { document.removeEventListener('pointerdown', closeIfOutside); document.removeEventListener('keydown', closeOnEscape, true); };
  }, [deleteConfirmation, openThreadRowId]);

  useEffect(() => { setOpenThreadRowId(null); }, [search, mobileNavOpen, narrowLayout]);

  useEffect(() => {
    if (auth !== 'signed-in') return;
    const generation = authGenerationRef.current;
    let initialOpen = true;
    let connectionLost = false;
    const source = new EventSource(appPath('/api/events'));
    streamRef.current = source;
    source.onopen = () => {
      if (authGenerationRef.current !== generation || authRef.current !== 'signed-in') return;
      setStreamConnected(true);
      if (initialOpen && !connectionLost) initialOpen = false;
      else void synchronizeHistory({ repeatIfRunning: true }).finally(() => { connectionLost = false; });
    };
    source.onerror = () => {
      if (authGenerationRef.current !== generation || authRef.current !== 'signed-in') return;
      setStreamConnected(false);
      if (!connectionLost) {
        connectionLost = true;
        const knownIds = new Set([...threadsRef.current.map((thread) => thread.id), ...Object.keys(threadMapRef.current)]);
        if (selectedIdRef.current) knownIds.add(selectedIdRef.current);
        invalidateThreads(knownIds, true);
      } else return;
      void callApi<{ authenticated: boolean }>('/api/session').then((session) => {
        if (authGenerationRef.current !== generation || authRef.current !== 'signed-in') return;
        if (!session.authenticated) handleUnauthorized();
      }).catch(() => {});
    };
    source.onmessage = (message) => {
      if (authGenerationRef.current !== generation || authRef.current !== 'signed-in') return;
      try {
        const event = JSON.parse(message.data) as ServerEvent;
        if (event.type === 'status') {
          applyStatus(event.status);
          setDefaultCwd((current) => current || event.status.cwd || '');
          if (!event.status.connected) {
            statusInvalidatedThreadsRef.current = true;
            const knownIds = new Set([...threadsRef.current.map((thread) => thread.id), ...Object.keys(threadMapRef.current)]);
            if (selectedIdRef.current) knownIds.add(selectedIdRef.current);
            invalidateThreads(knownIds, true);
          } else if (statusInvalidatedThreadsRef.current) {
            statusInvalidatedThreadsRef.current = false;
            void synchronizeHistory({ repeatIfRunning: true });
          }
        } else if (event.type === 'thread') {
          updateThread(event.thread, 'event');
        } else if (event.type === 'thread-deleted') {
          applyDeletedThread(event.threadId);
        } else if (event.type === 'thread-title') {
          applyThreadTitle(event.threadId, event.title);
        } else if (event.type === 'resync') {
          handleResyncEvent(event);
        } else if (event.type === 'error') {
          if (isReconnectProgress(event.message)) return;
          setGlobalError(event.message);
        }
      } catch { setGlobalError('收到无法识别的服务端事件。'); }
    };
    return () => {
      source.close();
      if (streamRef.current === source) streamRef.current = null;
      if (historySyncTimerRef.current !== null) window.clearTimeout(historySyncTimerRef.current);
      historySyncTimerRef.current = null;
    };
  }, [applyDeletedThread, applyStatus, applyThreadTitle, auth, callApi, handleResyncEvent, handleUnauthorized, invalidateThreads, synchronizeHistory, updateThread]);

  const selectedThread = selectedId && !invalidatedThreadIds.has(selectedId) ? threadMap[selectedId] : null;
  const defaultHistoryStart = selectedThread ? historyPageStart(selectedThread.messages, selectedThread.messages.length, MAX_VISIBLE_MESSAGES) : 0;
  const selectedHistoryStartId = selectedThread ? messageWindowStartIds[selectedThread.id] : undefined;
  const selectedHistoryStartIndex = selectedThread && selectedHistoryStartId
    ? selectedThread.messages.findIndex((message) => message.id === selectedHistoryStartId)
    : -1;
  const selectedHistoryStart = selectedHistoryStartIndex >= 0
    ? Math.min(selectedHistoryStartIndex, defaultHistoryStart)
    : defaultHistoryStart;
  const selectedThreadTitle = selectedThread?.title || (selectedId ? threads.find((thread) => thread.id === selectedId)?.title : null) || '工作';
  const confirmedReadOnly = Boolean(selectedThread?.readOnly && loadingThreadId !== selectedId);
  // Stale details block writes during resync, but only a fresh readOnly flag warrants a banner.
  const selectedReadOnly = Boolean(selectedId && invalidatedThreadIds.has(selectedId)) || Boolean(selectedThread?.readOnly);
  const loadFailed = Boolean(selectedId && failedThreadId === selectedId && loadingThreadId !== selectedId && !selectedThread);
  const selectedDraftKey = selectedId || '__new__';
  const draft = drafts[selectedDraftKey] || '';
  const selectedAttachments = draftAttachments[selectedDraftKey] || [];
  const selectedAwaiting = selectedId ? awaitingSnapshot[selectedId] : null;
  const selectedBusy = Boolean(sendBusy[selectedDraftKey] || (selectedId && sendBusy[selectedId]));
  const isTurnStateUnknown = Boolean(selectedAwaiting && !selectedThread?.activeTurnId);
  const isTurnActive = Boolean(selectedThread?.activeTurnId);
  const selectedPending = pendingSubmissions[selectedId || '__new__'] || [];
  const sideKey = sideId || '__side_new__:' + parentKey;
  const sideThread = sideId && !invalidatedThreadIds.has(sideId) ? threadMap[sideId] : undefined;
  const sideAwaiting = sideId ? awaitingSnapshot[sideId] : null;
  const sideBusy = Boolean(sendBusy[sideKey]);
  const sideBlocked = !status?.connected || sideBusy || !!sideAwaiting || !!sideThread?.activeTurnId
    || !!sideThread?.approvals.length || !!sideThread?.readOnly || (!!sideId && (!sideThread || sideId === selectedId))
    || (!sideId && !!selectedId && !selectedThread);
  const permissionModeLocked = selectedReadOnly || selectedBusy || Boolean(selectedThread?.approvals.length) || Boolean(selectedId && loadingThreadId === selectedId);
  const typedSelectedThread = selectedThread as ThreadWithComposer | null;
  const storedModelPreference = parseModelPreference();
  const defaultModel = modelOptions.find((option) => option.isDefault) || modelOptions[0];
  const threadModel = typedSelectedThread?.model ? modelOptions.find((option) => option.model === typedSelectedThread.model || option.id === typedSelectedThread.model) : undefined;
  const overridePreference = modelOverrides[selectedDraftKey];
  const storedModelOption = !selectedId && storedModelPreference ? modelOptions.find((option) => option.model === storedModelPreference.model || option.id === storedModelPreference.model) : undefined;
  const displayedUnknownModel = Boolean(typedSelectedThread?.model && !threadModel && !overridePreference);
  const preferredModel = displayedUnknownModel ? undefined : overridePreference
    ? modelOptions.find((option) => option.model === overridePreference.model || option.id === overridePreference.model)
    : threadModel || storedModelOption || defaultModel;
  const modelEffortOptions = preferredModel?.supportedReasoningEfforts || [];
  const preferredEffort = modelEffortOptions.some((item) => item.reasoningEffort === overridePreference?.effort)
    ? overridePreference!.effort
    : modelEffortOptions.some((item) => item.reasoningEffort === typedSelectedThread?.effort)
      ? typedSelectedThread!.effort!
      : modelEffortOptions.some((item) => item.reasoningEffort === storedModelPreference?.effort && storedModelOption?.model === preferredModel?.model)
        ? storedModelPreference!.effort
        : modelEffortOptions.some((item) => item.reasoningEffort === preferredModel?.defaultReasoningEffort)
          ? preferredModel!.defaultReasoningEffort
          : modelEffortOptions[0]?.reasoningEffort || '';
  const storedThreadTier = selectedId ? safelyGetStoredValue(`mac-chat-service-tier:${selectedId}`) : null;
  const preferredServiceTier = overridePreference?.serviceTierForTurn
    ?? (selectedId
      ? storedThreadTier === 'default' || storedThreadTier === 'priority' ? storedThreadTier : undefined
      : storedModelOption?.model === preferredModel?.model ? storedModelPreference?.serviceTierForTurn : undefined);
  const fastModeAvailable = supportsFastMode(preferredModel);
  const effectiveServiceTier = preferredServiceTier === 'priority' && !fastModeAvailable ? undefined : preferredServiceTier;
  const sidePreference = branch?.modelPreference;
  const sideModel = sidePreference ? modelOptions.find((option) => option.model === sidePreference.model) : preferredModel;
  const sideEffort = sidePreference ? sidePreference.effort : preferredEffort;
  const sideServiceTier = sidePreference ? sidePreference.serviceTierForTurn : preferredServiceTier;
  const effectiveSideServiceTier = sideServiceTier === 'priority' && !supportsFastMode(sideModel) ? undefined : sideServiceTier;
  const sideModelUnavailable = Boolean(sidePreference && !sideModel);
  const unavailableMainModel = displayedUnknownModel ? typedSelectedThread?.model : undefined;
  const sideModelLocked = !status?.connected || sideBusy || isThreadReadOnly(sideId) || Boolean(sideId && sideId === selectedId);
  const modelCatalog = { options: modelOptions, loading: modelLoading, loadError: modelLoadError, reload: loadModels };
  const inheritedModelLabel = `${preferredModel?.displayName || '默认模型'}（跟随主聊天）`;
  const selectedQueue = typedSelectedThread?.queuedMessages || [];
  const queueTurnId = typedSelectedThread?.activeTurnId || null;
  const closeModelMenu = useCallback(() => setModelPickerOpen(null), []);
  const closeSideModelMenu = useCallback(() => {
    setModelPickerOpen((current) => current === 'side' ? null : current);
  }, []);
  useEffect(() => {
    if (!workspaceOpen || workspaceTab !== 'side' || sideModelLocked) closeSideModelMenu();
  }, [workspaceOpen, workspaceTab, sideModelLocked, closeSideModelMenu]);
  const closeOtherComposerMenusForProjects = useCallback(() => {
    setModelPickerOpen(null);
    setPermissionMenuOpen(false);
    setAttachmentMenuOpen(false);
  }, []);
  const projectScopeKey = `${auth}:${selectedId || 'new'}:${status?.transport || 'local'}:${status?.connected ? 'connected' : 'disconnected'}`;
  const updateProjectCreatePending = useCallback((pending: boolean) => setProjectCreatePending(pending), []);
  usePopupDismissal(permissionMenuOpen, () => setPermissionMenuOpen(false), permissionTriggerRef, permissionPopupRef);
  usePopupDismissal(attachmentMenuOpen, () => setAttachmentMenuOpen(false), attachmentTriggerRef, attachmentPopupRef);
  useEffect(() => {
    const timers: number[] = [];
    for (const threadId of new Set([selectedId, sideId])) {
      const marker = threadId && awaitingSnapshot[threadId];
      if (!threadId || !marker || statusSyncAttemptRef.current[threadId] === marker) continue;
      timers.push(window.setTimeout(() => {
        statusSyncAttemptRef.current[threadId] = marker;
        void synchronizeSubmittedThread(threadId, marker);
      }, 1200));
    }
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [awaitingSnapshot, selectedId, sideId, synchronizeSubmittedThread]);
  useEffect(() => {
    if (!selectedThread?.readOnly) return;
    stopDictation();
    setPermissionMenuOpen(false);
    setAttachmentMenuOpen(false);
    setQueueMenuId(null);
    setEditingQueueId(null);
    closeModelMenu();
    const threadId = selectedThread.id;
    for (const [attachmentKey, upload] of attachmentUploadControllersRef.current) {
      if ((draftAttachmentsRef.current[threadId] || []).some((item) => item.key === attachmentKey && item.status === 'uploading')) upload.controller.abort();
    }
    updateDraftAttachments(threadId, (items) => items.map((item) => item.status === 'uploading'
      ? { ...item, status: 'failed', error: '该对话处于只读状态，附件尚未上传。' }
      : item));
  }, [selectedThread?.id, selectedThread?.readOnly, closeModelMenu]);
  const filteredThreads = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    if (!query) return historyThreads;
    return historyThreads.filter((thread) => `${thread.title}\n${thread.preview}\n${thread.cwd}`.toLocaleLowerCase().includes(query));
  }, [search, historyThreads]);

  const selectThread = useCallback(async (id: string) => {
    if (deletedThreadIdsRef.current.has(id)) return;
    if (threadMapRef.current[id]) invalidateThreads([id], true);
    stopDictation();
    setQueueExpanded(false);
    setQueueMenuId(null);
    setEditingQueueId(null);
    setPermissionMenuOpen(false);
    setAttachmentMenuOpen(false);
    setProjectMenuOpen(false);
    closeModelMenu();
    setOpenThreadRowId(null);
    selectionEpoch.current += 1;
    selectedIdRef.current = id;
    setSelectedId(id);
    setNearBottom(true);
    safelySetStoredValue('mac-chat-selected-thread', id);
    setMobileNavOpen(false);
    if (window.matchMedia(COMPACT_LAYOUT_QUERY).matches) navButtonRef.current?.focus();
    setLoadingThreadId(id);
    setFailedThreadId(null);
    const epoch = selectionEpoch.current;
    const version = threadVersions.current[id] || 0;
    try {
      const thread = await callThreadDetail(`/api/threads/${encodeURIComponent(id)}?mode=${permissionMode}`);
      updateThread(thread, 'response', version);
    } catch (reason) {
      if (epoch !== selectionEpoch.current || (threadVersions.current[id] || 0) !== version) return;
      if (Number((reason as ApiError)?.status) === 404 && (reason as Error).message === '该对话已被删除。'
        && !deletedThreadIdsRef.current.has(id)) applyDeletedThread(id);
      else if (!deletedThreadIdsRef.current.has(id)) {
        setFailedThreadId(id);
        setGlobalError(reason instanceof Error ? reason.message : '无法打开这条对话。');
      }
    } finally {
      if (epoch === selectionEpoch.current) setLoadingThreadId((current) => current === id ? null : current);
    }
  }, [callThreadDetail, closeModelMenu, invalidateThreads, permissionMode, updateThread]);

  const newChat = useCallback(() => {
    stopDictation();
    setQueueExpanded(false);
    setQueueMenuId(null);
    setEditingQueueId(null);
    setPermissionMenuOpen(false);
    setAttachmentMenuOpen(false);
    setProjectMenuOpen(false);
    closeModelMenu();
    setOpenThreadRowId(null);
    selectionEpoch.current += 1;
    selectedIdRef.current = null;
    setSelectedId(null);
    setNearBottom(true);
    setLoadingThreadId(null);
    safelyRemoveStoredValue('mac-chat-selected-thread');
    setMobileNavOpen(false);
    setGlobalError('');
    window.setTimeout(() => textareaRef.current?.focus(), 30);
  }, [closeModelMenu]);

  async function uploadAttachment(draftKey: string, attachmentKey: string, attempt: number, file: File, controller: AbortController) {
    try {
      const response = await fetch(appPath('/api/attachments'), {
        method: 'POST',
        credentials: 'same-origin',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent(file.name),
          'X-File-Type': file.type || 'application/octet-stream',
        },
        body: file,
      });
      const payload = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
      if (response.status === 401) {
        handleUnauthorized(typeof payload?.error === 'string' ? payload.error : undefined);
        return;
      }
      if (!response.ok) throw new Error(apiErrorMessage(typeof payload?.error === 'string' ? payload.error : undefined, `上传失败（${response.status}）`));
      const uploaded = payload as unknown as UploadedAttachment | undefined;
      if (!uploaded || typeof uploaded.id !== 'string' || typeof uploaded.name !== 'string' || (uploaded.kind !== 'image' && uploaded.kind !== 'file')) throw new Error('服务端返回了无法识别的附件信息。');
      const current = draftAttachmentsRef.current[draftKey] || [];
      if (!current.some((item) => item.key === attachmentKey && item.status === 'uploading' && item.attempt === attempt) || threadMapRef.current[draftKey]?.readOnly || !latestStatusRef.current?.connected || authRef.current !== 'signed-in') {
        await fetch(appPath(`/api/attachments/${encodeURIComponent(uploaded.id)}`), { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
        return;
      }
      updateDraftAttachments(draftKey, (items) => items.map((item) => item.key === attachmentKey && item.attempt === attempt
        ? { ...item, status: 'ready', uploaded, error: undefined }
        : item));
    } catch (reason) {
      if (authRef.current === 'signed-out') return;
      updateDraftAttachments(draftKey, (items) => items.map((item) => item.key === attachmentKey && item.attempt === attempt
        ? { ...item, status: 'failed', uploaded: undefined, error: reason instanceof Error ? reason.message : '上传失败，请重试。' }
        : item));
    } finally {
      if (attachmentUploadControllersRef.current.get(attachmentKey)?.attempt === attempt) attachmentUploadControllersRef.current.delete(attachmentKey);
      activeAttachmentUploadsRef.current -= 1;
      pumpAttachmentUploads();
    }
  }

  function pumpAttachmentUploads() {
    while (activeAttachmentUploadsRef.current < MAX_CONCURRENT_ATTACHMENT_UPLOADS && attachmentUploadQueueRef.current.length > 0) {
      const next = attachmentUploadQueueRef.current.shift()!;
      const current = (draftAttachmentsRef.current[next.draftKey] || []).find((item) => item.key === next.attachmentKey);
      if (!current || current.status !== 'uploading' || current.attempt !== next.attempt || !canAddAttachments(next.draftKey)) continue;
      activeAttachmentUploadsRef.current += 1;
      const controller = new AbortController();
      attachmentUploadControllersRef.current.set(next.attachmentKey, { attempt: next.attempt, controller });
      void uploadAttachment(next.draftKey, next.attachmentKey, next.attempt, next.file, controller);
    }
  }

  function queueAttachmentUpload(draftKey: string, attachment: DraftAttachment) {
    if (!canAddAttachments(draftKey)) return;
    attachmentUploadQueueRef.current.push({ draftKey, attachmentKey: attachment.key, attempt: attachment.attempt, file: attachment.file });
    pumpAttachmentUploads();
  }

  function canAddAttachments(draftKey: string) {
    return !(draftKey === selectedDraftKey && selectedReadOnly)
      && !(draftKey === selectedDraftKey && selectedBusy)
      && !threadMapRef.current[draftKey]?.readOnly
      && !sendLocksRef.current.has(draftKey)
      && !sendBusy[draftKey]
      && Boolean(status?.connected && latestStatusRef.current?.connected)
      && authRef.current === 'signed-in';
  }

  function chooseAttachments(files: FileList | File[] | null) {
    if (!files?.length || !canAddAttachments(selectedDraftKey)) return;
    const existing = draftAttachmentsRef.current[selectedDraftKey] || [];
    let total = existing.reduce((sum, item) => sum + item.file.size, 0);
    let remainingSlots = MAX_ATTACHMENTS_PER_MESSAGE - existing.length;
    const accepted: DraftAttachment[] = [];
    const notices: string[] = [];
    for (const file of Array.from(files)) {
      if (remainingSlots <= 0) { notices.push(`每条消息最多添加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件。`); break; }
      if (file.size > MAX_ATTACHMENT_BYTES) { notices.push(`${file.name} 超过单个附件 ${formatAttachmentSize(MAX_ATTACHMENT_BYTES)} 的限制。`); continue; }
      if (total + file.size > MAX_MESSAGE_ATTACHMENT_BYTES) { notices.push(`附件总大小不能超过 ${formatAttachmentSize(MAX_MESSAGE_ATTACHMENT_BYTES)}。`); continue; }
      let previewUrl: string | undefined;
      if (PREVIEWABLE_IMAGE_TYPES.has(file.type) && typeof URL.createObjectURL === 'function') {
        try { previewUrl = URL.createObjectURL(file); } catch { /* The file chip remains usable when previews are unavailable. */ }
      }
      accepted.push({ key: makeAttachmentKey(), attempt: ++attachmentAttemptRef.current, file, status: 'uploading', previewUrl });
      total += file.size;
      remainingSlots -= 1;
    }
    if (notices.length) setAttachmentNotice((current) => ({ ...current, [selectedDraftKey]: notices.join(' ') }));
    else setAttachmentNotice((current) => ({ ...current, [selectedDraftKey]: '' }));
    if (accepted.length) {
      updateDraftAttachments(selectedDraftKey, (current) => [...current, ...accepted]);
      for (const item of accepted) queueAttachmentUpload(selectedDraftKey, item);
    }
  }

  function pasteIntoComposer(event: React.ClipboardEvent<HTMLTextAreaElement>) {
    const clipboard = event.clipboardData;
    if (!clipboard) return;

    const itemImageFiles = Array.from(clipboard.items || [])
      .map((item) => item.kind === 'file' ? item.getAsFile() : null)
      .filter((file): file is File => file !== null && file.type.toLowerCase().startsWith('image/'));
    const imageFiles = (itemImageFiles.length ? itemImageFiles : Array.from(clipboard.files || []).filter((file) => file.type.toLowerCase().startsWith('image/')))
      .map((file) => {
        if (file.name) return file;
        const extensions: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg' };
        return new File([file.slice(0, file.size, file.type)], `pasted-image.${extensions[file.type.toLowerCase()] || 'img'}`, { type: file.type, lastModified: file.lastModified });
      });
    if (!imageFiles.length) return;

    event.preventDefault();
    const textarea = event.currentTarget;
    const pastedText = clipboard.getData('text/plain');
    if (pastedText) {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      textarea.setRangeText(pastedText, start, end, 'end');
      const nextDraft = textarea.value;
      const caret = start + pastedText.length;
      pendingComposerSelectionRef.current = { draftKey: selectedDraftKey, position: caret };
      setDraft(nextDraft);
      if (nextDraft === draft) {
        pendingComposerSelectionRef.current = null;
        textarea.setSelectionRange(caret, caret);
      }
      resizeComposer(textarea);
    }
    chooseAttachments(imageFiles);
  }

  function removeAttachment(draftKey: string, attachment: DraftAttachment) {
    if (sendLocksRef.current.has(draftKey)) return;
    attachmentUploadControllersRef.current.get(attachment.key)?.controller.abort();
    if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    updateDraftAttachments(draftKey, (current) => current.filter((item) => item.key !== attachment.key));
    if (attachment.uploaded) void fetch(appPath(`/api/attachments/${encodeURIComponent(attachment.uploaded.id)}`), { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
  }

  function retryAttachment(draftKey: string, attachment: DraftAttachment) {
    if (!canAddAttachments(draftKey)) return;
    const current = (draftAttachmentsRef.current[draftKey] || []).find((item) => item.key === attachment.key);
    if (!current || current.status !== 'failed') return;
    const attempt = ++attachmentAttemptRef.current;
    updateDraftAttachments(draftKey, (items) => items.map((item) => item.key === current.key && item.status === 'failed' ? { ...item, attempt, status: 'uploading', error: undefined } : item));
    queueAttachmentUpload(draftKey, { ...current, attempt, status: 'uploading', error: undefined });
  }

  const setDraft = (value: string) => setDrafts((current) => ({ ...current, [selectedDraftKey]: value }));
  const resizeComposer = (element: HTMLTextAreaElement | null) => {
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, 200)}px`;
  };

  useEffect(() => { resizeComposer(textareaRef.current); }, [draft, selectedId]);

  useLayoutEffect(() => {
    const pending = pendingComposerSelectionRef.current;
    if (!pending) return;
    pendingComposerSelectionRef.current = null;
    if (pending.draftKey !== selectedDraftKey) return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.setSelectionRange(pending.position, pending.position);
    resizeComposer(textarea);
  }, [draft, selectedDraftKey]);

  async function submitMessage(event?: React.FormEvent, side = false) {
    event?.preventDefault();
    const originatingDraftKey = side ? sideKey : selectedDraftKey;
    const target = side ? sideThread : selectedThread;
    let threadId = side ? sideId : selectedId;
    const submittedText = (drafts[originatingDraftKey] || '').trim();
    const submittedAttachments = side ? [] : draftAttachmentsRef.current[originatingDraftKey] || [];
    if (side ? sideBlocked || sideModelUnavailable : selectedReadOnly || selectedBusy || (!selectedId && projectCreatePending) || isTurnStateUnknown) return;
    if ((!submittedText && !submittedAttachments.length) || isThreadReadOnly(threadId) || sendLocksRef.current.has(originatingDraftKey) || !status?.connected) return;
    if (submittedAttachments.some((attachment) => attachment.status !== 'ready' || !attachment.uploaded?.id)) return;
    const reportError = side ? setSideError : setGlobalError;
    reportError('');
    const submitEpoch = selectionEpoch.current;
    const submittedAttachmentKeys = new Set(submittedAttachments.map((attachment) => attachment.key));
    const attachmentIds = submittedAttachments.map((attachment) => attachment.uploaded!.id);
    const queuedMode = permissionMode;
    const queuedModel = (side ? sideModel : preferredModel)?.model;
    const queuedEffort = (side ? sideEffort : preferredEffort) || undefined;
    const queuedServiceTier = side ? effectiveSideServiceTier : effectiveServiceTier;
    const enqueue = !side && isTurnActive && Boolean(selectedId);
    const authGeneration = authGenerationRef.current;
    const optimisticId = `pending-${Date.now()}-${++nextPendingSubmissionId}`;
    const uploadedAttachments = submittedAttachments.map((attachment) => attachment.uploaded!);
    if (!enqueue) {
      removeFailedPendingSubmission(threadId, submittedText, uploadedAttachments);
      addPendingSubmission(originatingDraftKey, {
        id: optimisticId,
        text: submittedText,
        attachments: uploadedAttachments,
        baselineMessageIds: target?.messages.map((message) => message.id) || [],
        threadId,
        status: 'sending',
        confirmed: false,
        completed: false,
        observedActive: false,
      });
      if (!side) setNearBottom(true);
    }
    let messageRequestStarted = false;
    sendLocksRef.current.add(originatingDraftKey);
    setSendBusy((current) => ({ ...current, [originatingDraftKey]: true }));
    try {
      if (enqueue && threadId) {
        const expectedVersion = threadVersions.current[threadId] || 0;
        messageRequestStarted = true;
        const response = await callApi<{ queuedMessage: QueuedMessage }>(`/api/threads/${encodeURIComponent(threadId)}/queue`, {
          method: 'POST',
          body: { text: submittedText, mode: queuedMode, ...(queuedModel ? { model: queuedModel } : {}), ...(queuedEffort ? { effort: queuedEffort } : {}), ...(queuedServiceTier ? { serviceTierForTurn: queuedServiceTier } : {}), ...(attachmentIds.length ? { attachmentIds } : {}) },
        });
        if (authGenerationRef.current !== authGeneration || authRef.current !== 'signed-in') return;
        if ((threadVersions.current[threadId] || 0) === expectedVersion && response?.queuedMessage?.id) {
          setThreadMap((current) => {
            const thread = current[threadId!] as ThreadWithComposer | undefined;
            if (!thread || (thread.queuedMessages || []).some((item) => item.id === response.queuedMessage.id)) return current;
            return { ...current, [threadId!]: { ...thread, queuedMessages: [...(thread.queuedMessages || []), response.queuedMessage] } };
          });
        }
        setDrafts((current) => { const next = { ...current }; if ((next[originatingDraftKey] || '').trim() === submittedText) delete next[originatingDraftKey]; return next; });
        for (const [key, attachments] of Object.entries(draftAttachmentsRef.current)) {
          const sent = attachments.filter((attachment) => submittedAttachmentKeys.has(attachment.key));
          if (!sent.length) continue;
          for (const attachment of sent) if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
          updateDraftAttachments(key, (current) => current.filter((attachment) => !submittedAttachmentKeys.has(attachment.key)));
        }
        return;
      }
      if (!threadId) {
        const cwd = side ? currentCwd : defaultCwd;
        if (cwd && !isAbsolutePath(cwd)) throw new Error('新对话工作目录需要是以 / 开头的绝对路径。');
        const created = side && selectedId
          ? await callThreadDetail(`/api/threads/${encodeURIComponent(selectedId)}/fork`, { method: 'POST', body: { mode: queuedMode } })
          : await callThreadDetail('/api/threads', { method: 'POST', body: { ...(side ? { sideChat: true } : {}), ...(cwd ? { cwd } : {}), mode: queuedMode, ...(queuedModel ? { model: queuedModel } : {}), ...(queuedEffort ? { effort: queuedEffort } : {}) } });
        if (authGenerationRef.current !== authGeneration || authRef.current !== 'signed-in') return;
        if (side && created.id === selectedId) throw new Error('无法创建独立分支，消息未发送。');
        if (side) {
          // Older bridges do not include the side-chat marker on history reload.
          const ids = storedSideChatIds();
          ids.add(created.id);
          safelySetStoredValue(SIDE_CHAT_IDS_KEY, JSON.stringify([...ids]));
          setSideChatIds((current) => new Set(current).add(created.id));
        }
        threadId = created.id;
        if (queuedServiceTier) safelySetStoredValue(`mac-chat-service-tier:${created.id}`, queuedServiceTier);
        sendLocksRef.current.add(created.id);
        updateThread(created, 'response', 0);
        movePendingSubmission(optimisticId, created.id, created);
        if (side) setBranches((current) => ({ ...current, [parentKey]: { ...current[parentKey], id: created.id } }));
        else if (selectionEpoch.current === submitEpoch && selectedIdRef.current === null) {
          setSelectedId(created.id);
          selectedIdRef.current = created.id;
          safelySetStoredValue('mac-chat-selected-thread', created.id);
        }
        setSendBusy((current) => ({ ...current, [created.id]: true }));
        setDrafts((current) => {
          const next = { ...current };
          const originalDraft = next[originatingDraftKey] || '';
          if (originalDraft.trim() === submittedText) delete next[originatingDraftKey];
          next[created.id] = originalDraft;
          return next;
        });
        if (originatingDraftKey !== created.id) {
          const moved = (draftAttachmentsRef.current[originatingDraftKey] || []).filter((item) => submittedAttachmentKeys.has(item.key));
          if (moved.length) {
            updateDraftAttachments(created.id, (target) => [...target, ...moved.filter((item) => !target.some((existing) => existing.key === item.key))]);
            updateDraftAttachments(originatingDraftKey, (current) => current.filter((item) => !submittedAttachmentKeys.has(item.key)));
          }
        }
      }
      messageRequestStarted = true;
      const response = await callApi<{ turnId: string }>(`/api/threads/${encodeURIComponent(threadId)}/messages`, { method: 'POST', body: { text: submittedText, mode: queuedMode, ...(queuedModel ? { model: queuedModel } : {}), ...(queuedEffort ? { effort: queuedEffort } : {}), ...(queuedServiceTier ? { serviceTierForTurn: queuedServiceTier } : {}), ...(attachmentIds.length ? { attachmentIds } : {}) } });
      if (authGenerationRef.current !== authGeneration || authRef.current !== 'signed-in') return;
      updatePendingSubmission(optimisticId, (pending) => ({ ...pending, status: 'sent' }));
      const latestPending = Object.values(pendingSubmissionsRef.current).flat().find((pending) => pending.id === optimisticId);
      const latestThread = threadMapRef.current[threadId];
      if (latestPending?.observedActive || latestPending?.completed || latestThread?.activeTurnId) {
        if (latestPending?.confirmed) removePendingSubmission(optimisticId);
      } else {
        setAwaitingSnapshot((current) => ({ ...current, [threadId!]: `${response.turnId}:${optimisticId}` }));
      }
      setDrafts((current) => {
        const targetKey = threadId!;
        const next = { ...current };
        if ((next[originatingDraftKey] || '').trim() === submittedText) delete next[originatingDraftKey];
        if ((next[targetKey] || '').trim() === submittedText) delete next[targetKey];
        return next;
      });
      for (const [key, attachments] of Object.entries(draftAttachmentsRef.current)) {
        const sent = attachments.filter((attachment) => submittedAttachmentKeys.has(attachment.key));
        if (!sent.length) continue;
        for (const attachment of sent) if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
        updateDraftAttachments(key, (current) => current.filter((attachment) => !submittedAttachmentKeys.has(attachment.key)));
      }
    } catch (reason) {
      if (authGenerationRef.current === authGeneration && messageRequestStarted && attachmentIds.length && ([404, 410].includes((reason as ApiError)?.status || 0))) {
        for (const [key, attachments] of Object.entries(draftAttachmentsRef.current)) {
          const stale = attachments.filter((attachment) => submittedAttachmentKeys.has(attachment.key));
          for (const attachment of stale) if (attachment.uploaded?.id) void fetch(appPath(`/api/attachments/${encodeURIComponent(attachment.uploaded.id)}`), { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
          if (stale.length) updateDraftAttachments(key, (current) => current.map((attachment) => submittedAttachmentKeys.has(attachment.key)
            ? { ...attachment, status: 'failed', uploaded: undefined, error: '附件已过期，请重新上传。' }
            : attachment));
        }
      }
      if (authGenerationRef.current === authGeneration && authRef.current === 'signed-in') {
        if (!enqueue) updatePendingSubmission(optimisticId, (pending) => ({ ...pending, status: 'failed' }));
        reportError(reason instanceof Error ? reason.message : '发送失败，请重试。');
      }
    } finally {
      if (authGenerationRef.current === authGeneration) {
        sendLocksRef.current.delete(originatingDraftKey);
        if (threadId) sendLocksRef.current.delete(threadId);
        setSendBusy((current) => {
          const next = { ...current };
          delete next[originatingDraftKey];
          if (threadId) delete next[threadId];
          return next;
        });
      }
    }
  }

  function chooseModel(option: ModelOption, effort: string) {
    if (selectedReadOnly || isThreadReadOnly()) return;
    const preference = { model: option.model, effort, ...(effectiveServiceTier ? { serviceTierForTurn: effectiveServiceTier } : {}) };
    setModelOverrides((current) => ({ ...current, [selectedDraftKey]: preference }));
    safelySetStoredValue(MODEL_PREFERENCE_STORAGE_KEY, JSON.stringify(preference));
  }

  function chooseSideModel(model?: ModelOption, effort = model ? defaultEffortForModel(model) : '', serviceTierForTurn = effectiveSideServiceTier) {
    if (sideModelLocked) return;
    const modelPreference = model && { model: model.model, effort, serviceTierForTurn };
    setBranches((current) => ({ ...current, [parentKey]: { ...current[parentKey], modelPreference } }));
  }

  function chooseEffort(option: ModelOption, effort: string) {
    if (selectedReadOnly || selectedBusy || isThreadReadOnly()) return;
    const preference = { model: option.model, effort, ...(effectiveServiceTier ? { serviceTierForTurn: effectiveServiceTier } : {}) };
    setModelOverrides((current) => ({ ...current, [selectedDraftKey]: preference }));
    safelySetStoredValue(MODEL_PREFERENCE_STORAGE_KEY, JSON.stringify(preference));
  }

  function chooseServiceTier(serviceTierForTurn: ServiceTierForTurn) {
    if (selectedReadOnly || selectedBusy || isThreadReadOnly() || (serviceTierForTurn === 'priority' && !fastModeAvailable)) return;
    const preference = { model: preferredModel?.model || storedModelPreference?.model || '', effort: preferredEffort || storedModelPreference?.effort || '', serviceTierForTurn };
    if (!preference.model) return;
    setModelOverrides((current) => ({ ...current, [selectedDraftKey]: preference }));
    if (selectedId) safelySetStoredValue(`mac-chat-service-tier:${selectedId}`, serviceTierForTurn);
    else safelySetStoredValue(MODEL_PREFERENCE_STORAGE_KEY, JSON.stringify(preference));
  }

  function toggleDictation() {
    if (selectedReadOnly || isThreadReadOnly()) return;
    const SpeechRecognitionConstructor = (window as unknown as { SpeechRecognition?: new () => BrowserSpeechRecognition; webkitSpeechRecognition?: new () => BrowserSpeechRecognition }).SpeechRecognition
      || (window as unknown as { webkitSpeechRecognition?: new () => BrowserSpeechRecognition }).webkitSpeechRecognition;
    if (!SpeechRecognitionConstructor || !speechSecure) return;
    if (dictationRef.current) { dictationRef.current.stop(); dictationRef.current = null; setDictationActive(false); return; }
    try {
      const recognizer = new SpeechRecognitionConstructor();
      recognizer.continuous = false;
      recognizer.interimResults = true;
      recognizer.lang = 'zh-CN';
      recognizer.onresult = (event) => {
        const transcript = Array.from(event.results).map((result) => result[0]?.transcript || '').join('');
        if (transcript) setDraft(`${(drafts[selectedDraftKey] || '').trimEnd()}${(drafts[selectedDraftKey] || '').trim() ? ' ' : ''}${transcript}`);
      };
      recognizer.onerror = (event) => {
        const messages: Record<string, string> = { 'not-allowed': '语音输入未获麦克风权限。', 'service-not-allowed': '浏览器语音服务不可用。', 'no-speech': '没有检测到语音。', network: '语音识别网络连接失败。' };
        setDictationError(messages[event.error || ''] || '语音输入暂时不可用。');
      };
      recognizer.onend = () => { dictationRef.current = null; setDictationActive(false); };
      dictationRef.current = recognizer;
      setDictationActive(true);
      setDictationError('');
      recognizer.start();
    } catch { dictationRef.current = null; setDictationActive(false); setGlobalError('浏览器未能启动语音输入。'); }
  }

  function stopDictation() {
    const recognizer = dictationRef.current;
    if (!recognizer) return;
    dictationRef.current = null;
    recognizer.onresult = null;
    recognizer.onend = null;
    recognizer.onerror = null;
    try { recognizer.stop(); } catch { /* The browser may already have ended recognition. */ }
    setDictationActive(false);
  }

  async function removeQueuedMessage(message: QueuedMessage) {
    if (!selectedId || selectedReadOnly || isThreadReadOnly(selectedId)) return;
    const threadId = selectedId;
    const expectedVersion = threadVersions.current[threadId] || 0;
    try {
      await callApi<{ ok: true }>(`/api/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(message.id)}`, { method: 'DELETE' });
      if ((threadVersions.current[threadId] || 0) === expectedVersion) setThreadMap((current) => {
        const thread = current[threadId] as ThreadWithComposer | undefined;
        return thread ? { ...current, [threadId]: { ...thread, queuedMessages: (thread.queuedMessages || []).filter((item) => item.id !== message.id) } } : current;
      });
      setQueueMenuId(null);
    } catch (reason) { setGlobalError(reason instanceof Error ? reason.message : '无法移除队列消息。'); }
  }

  async function saveQueuedMessage(message: QueuedMessage) {
    if (!selectedId || selectedReadOnly || isThreadReadOnly(selectedId) || !editingQueueText.trim()) return;
    const threadId = selectedId;
    const expectedVersion = threadVersions.current[threadId] || 0;
    try {
      const result = await callApi<{ queuedMessage: QueuedMessage }>(`/api/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(message.id)}`, { method: 'PATCH', body: { text: editingQueueText.trim() } });
      if ((threadVersions.current[threadId] || 0) === expectedVersion && result.queuedMessage) setThreadMap((current) => {
        const thread = current[threadId] as ThreadWithComposer | undefined;
        return thread ? { ...current, [threadId]: { ...thread, queuedMessages: (thread.queuedMessages || []).map((item) => item.id === message.id ? result.queuedMessage : item) } } : current;
      });
      setEditingQueueId(null);
      setEditingQueueText('');
      setQueueMenuId(null);
    } catch (reason) { setGlobalError(reason instanceof Error ? reason.message : '无法编辑队列消息。'); }
  }

  async function steerQueuedMessage(message: QueuedMessage) {
    if (!selectedId || selectedReadOnly || isThreadReadOnly(selectedId) || !queueTurnId || message.status !== 'queued') return;
    const threadId = selectedId;
    if (deletingThreadIdsRef.current.has(threadId) || deletedThreadIdsRef.current.has(threadId)) return;
    const thread = threadMapRef.current[threadId] as ThreadWithComposer | undefined;
    const firstQueuedMessage = thread?.queuedMessages?.[0];
    if (!thread || thread.activeTurnId !== queueTurnId || firstQueuedMessage?.id !== message.id) return;
    const lockId = `${threadId}:${message.id}`;
    if (steeringQueueLocksRef.current.has(lockId)) return;
    const requestToken = Symbol(lockId);
    steeringQueueLocksRef.current.set(lockId, requestToken);
    setSteeringQueueIds((current) => ({ ...current, [lockId]: true }));
    const authGeneration = authGenerationRef.current;
    const requestEpoch = selectionEpoch.current;
    const optimisticId = `pending-${Date.now()}-${++nextPendingSubmissionId}`;
    const attachments = message.attachments || [];
    addPendingSubmission(threadId, {
      id: optimisticId,
      queueId: message.id,
      text: message.text,
      attachments,
      baselineMessageIds: thread.messages.map((item) => item.id),
      threadId,
      status: 'sending',
      confirmed: false,
      completed: false,
      observedActive: false,
    });
    setNearBottom(true);
    setQueueMenuId(null);
    const patchThreadQueue = (update: (queue: QueuedMessage[]) => QueuedMessage[]) => {
      const current = threadMapRef.current[threadId] as ThreadWithComposer | undefined;
      if (!current || deletingThreadIdsRef.current.has(threadId) || deletedThreadIdsRef.current.has(threadId)) return;
      const nextThread = { ...current, queuedMessages: update(current.queuedMessages || []) };
      const nextMap = { ...threadMapRef.current, [threadId]: nextThread };
      threadMapRef.current = nextMap;
      setThreadMap(nextMap);
    };
    try {
      await callApi<{ turnId: string }>(`/api/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(message.id)}/steer`, { method: 'POST', body: { expectedTurnId: queueTurnId } });
      if (authGenerationRef.current !== authGeneration || authRef.current !== 'signed-in' || deletingThreadIdsRef.current.has(threadId) || deletedThreadIdsRef.current.has(threadId)) return;
      patchThreadQueue((queue) => queue.filter((item) => item.id !== message.id));
      updatePendingSubmission(optimisticId, (pending) => ({ ...pending, status: 'sent' }));
      const currentPending = Object.values(pendingSubmissionsRef.current).flat().find((pending) => pending.id === optimisticId);
      if (!currentPending || currentPending.confirmed) removePendingSubmission(optimisticId);
      else {
        const expectedVersion = threadVersions.current[threadId] || 0;
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 5000);
        try {
          const snapshot = await callThreadDetail(`/api/threads/${encodeURIComponent(threadId)}?mode=${permissionModeRef.current}&refresh=1`, { signal: controller.signal });
          if (authGenerationRef.current === authGeneration && authRef.current === 'signed-in' && !deletingThreadIdsRef.current.has(threadId) && !deletedThreadIdsRef.current.has(threadId) && !controller.signal.aborted) {
            if (updateThread(snapshot, 'response', expectedVersion)) {
              const afterRead = Object.values(pendingSubmissionsRef.current).flat().find((pending) => pending.id === optimisticId);
              if (afterRead?.confirmed) removePendingSubmission(optimisticId);
            }
          }
        } catch {
          if (authGenerationRef.current === authGeneration && authRef.current === 'signed-in' && !deletingThreadIdsRef.current.has(threadId) && !deletedThreadIdsRef.current.has(threadId)) {
            const unresolved = Object.values(pendingSubmissionsRef.current).flat().find((pending) => pending.id === optimisticId);
            if (unresolved && !unresolved.confirmed) {
              updatePendingSubmission(optimisticId, (pending) => ({ ...pending, status: 'uncertain' }));
              if (selectedIdRef.current === threadId && selectionEpoch.current === requestEpoch) setGlobalError('引导已接受，但状态同步未完成；不会自动重发，请重新同步对话。');
            }
          }
        } finally { window.clearTimeout(timeout); }
      }
    } catch (reason) {
      if (authGenerationRef.current !== authGeneration || authRef.current !== 'signed-in' || deletingThreadIdsRef.current.has(threadId) || deletedThreadIdsRef.current.has(threadId)) return;
      const statusCode = (reason as ApiError)?.status;
      if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
        removePendingSubmission(optimisticId);
        const expectedVersion = threadVersions.current[threadId] || 0;
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 5000);
        try {
          const snapshot = await callThreadDetail(`/api/threads/${encodeURIComponent(threadId)}?mode=${permissionModeRef.current}&refresh=1`, { signal: controller.signal });
          if (authGenerationRef.current === authGeneration && authRef.current === 'signed-in' && !deletingThreadIdsRef.current.has(threadId) && !deletedThreadIdsRef.current.has(threadId) && !controller.signal.aborted) {
            updateThread(snapshot, 'response', expectedVersion);
          }
        } catch { /* The local queue is already restored; a later event or manual refresh can reconcile it. */ }
        finally { window.clearTimeout(timeout); }
        if (authGenerationRef.current === authGeneration && authRef.current === 'signed-in' && !deletingThreadIdsRef.current.has(threadId) && !deletedThreadIdsRef.current.has(threadId) && selectedIdRef.current === threadId && selectionEpoch.current === requestEpoch) {
          setGlobalError(reason instanceof Error ? reason.message : '无法引导当前任务。');
        }
      } else {
        const currentThread = threadMapRef.current[threadId];
        const currentPending = pendingSubmissionsRef.current[threadId]?.find((pending) => pending.id === optimisticId);
        if (currentThread && currentPending && !currentThread.queuedMessages?.some((item) => item.id === message.id)
          && pendingUserIndex(currentThread, currentPending) >= 0) {
          removePendingSubmission(optimisticId);
          return;
        }
        updatePendingSubmission(optimisticId, (pending) => ({ ...pending, status: 'uncertain', confirmed: Boolean(currentThread && pendingUserIndex(currentThread, pending) >= 0) }));
        patchThreadQueue((queue) => queue.map((item) => item.id === message.id
          ? { ...item, status: 'failed', retryable: false, error: '引导结果待确认' }
          : item));
        if (selectedIdRef.current === threadId && selectionEpoch.current === requestEpoch) {
          setGlobalError('引导结果待确认；不会自动重试，请先同步对话状态。');
        }
      }
    } finally {
      if (steeringQueueLocksRef.current.get(lockId) === requestToken) {
        steeringQueueLocksRef.current.delete(lockId);
        setSteeringQueueIds((current) => {
          const next = { ...current };
          delete next[lockId];
          return next;
        });
      }
    }
  }

  async function retryQueuedMessage(message: QueuedMessage) {
    if (!selectedId || selectedReadOnly || isThreadReadOnly(selectedId) || message.status !== 'failed' || message.retryable === false) return;
    const threadId = selectedId;
    const expectedVersion = threadVersions.current[threadId] || 0;
    try {
      const result = await callApi<{ queuedMessage: QueuedMessage }>(`/api/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(message.id)}/retry`, { method: 'POST' });
      if ((threadVersions.current[threadId] || 0) === expectedVersion && result.queuedMessage) setThreadMap((current) => {
        const thread = current[threadId] as ThreadWithComposer | undefined;
        return thread ? { ...current, [threadId]: { ...thread, queuedMessages: (thread.queuedMessages || []).map((item) => item.id === message.id ? result.queuedMessage : item) } } : current;
      });
      setQueueMenuId(null);
    } catch (reason) { setGlobalError(reason instanceof Error ? reason.message : '无法重试队列消息。'); }
  }

  async function refreshActionThread(threadId: string, generation: number) {
    const version = threadVersions.current[threadId] || 0;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    try {
      const thread = await callThreadDetail(`/api/threads/${encodeURIComponent(threadId)}?refresh=1`, { signal: controller.signal });
      if (authGenerationRef.current === generation && authRef.current === 'signed-in' && !controller.signal.aborted
        && !deletedThreadIdsRef.current.has(threadId) && !deletingThreadIdsRef.current.has(threadId)) updateThread(thread, 'response', version);
    } finally { window.clearTimeout(timeout); }
  }

  async function interruptTurn(refreshOnly = false, threadId = selectedId) {
    const turnId = threadId && threadMapRef.current[threadId]?.activeTurnId;
    if (!threadId || isThreadReadOnly(threadId) || !turnId || interruptLocksRef.current.has(threadId)) return;
    if (!refreshOnly && interruptStates[threadId]?.turnId === turnId && interruptStates[threadId]?.status === 'waiting') return;
    const generation = authGenerationRef.current;
    const token = Symbol(threadId);
    interruptLocksRef.current.set(threadId, token);
    const current = () => authGenerationRef.current === generation && authRef.current === 'signed-in'
      && !deletedThreadIdsRef.current.has(threadId) && !deletingThreadIdsRef.current.has(threadId);
    const synchronize = async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (!current() || threadMapRef.current[threadId]?.activeTurnId !== turnId) return;
        await refreshActionThread(threadId, generation);
        if (!current() || threadMapRef.current[threadId]?.activeTurnId !== turnId || attempt === 2) return;
        await new Promise<void>((resolve) => window.setTimeout(resolve, 250 * (attempt + 1)));
      }
    };
    if (threadId === selectedId) setNearBottom(true);
    if (!refreshOnly) setInterruptStates((states) => ({ ...states, [threadId]: { turnId, status: 'sending' } }));
    try {
      if (!refreshOnly) {
        await callApi<{ ok: true }>(`/api/threads/${encodeURIComponent(threadId)}/interrupt`, { method: 'POST', body: { turnId } });
        if (!current()) return;
        setInterruptStates((states) => ({ ...states, [threadId]: { turnId, status: 'waiting' } }));
      }
      try { await synchronize(); }
      catch {
        if (current()) setInterruptStates((states) => ({ ...states, [threadId]: {
          turnId, status: states[threadId]?.status === 'failed' ? 'failed' : 'waiting', message: '任务状态暂未同步，请稍后重试同步。',
        } }));
      }
    } catch (reason) {
      if (!current()) return;
      const statusCode = (reason as ApiError)?.status;
      const definitive = statusCode !== undefined && statusCode >= 400 && statusCode < 500;
      setInterruptStates((states) => ({ ...states, [threadId]: {
        turnId, status: definitive ? 'failed' : 'waiting',
        message: definitive ? (reason instanceof Error ? reason.message : '停止任务失败。') : '停止结果待确认，请同步任务状态。',
      } }));
      try { await refreshActionThread(threadId, generation); } catch { /* Keep the action result visible. */ }
    } finally {
      if (interruptLocksRef.current.get(threadId) === token) interruptLocksRef.current.delete(threadId);
    }
  }

  async function decideApproval(id: string, decision: 'accept' | 'decline', threadId = selectedId) {
    if (!threadId || isThreadReadOnly(threadId)) return;
    setApprovalBusy((current) => ({ ...current, [id]: true }));
    try {
      await callApi<{ ok: true }>(`/api/approvals/${encodeURIComponent(id)}`, { method: 'POST', body: { decision } });
    } catch (reason) { (threadId === selectedId ? setGlobalError : setSideError)(reason instanceof Error ? reason.message : '审批操作失败。'); }
    finally { setApprovalBusy((current) => ({ ...current, [id]: false })); }
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    const versionsBeforeFetch = { ...threadVersions.current };
    try {
      const result = normalizeThreadList(await callApi<unknown>(`/api/threads?cursor=${encodeURIComponent(nextCursor)}`));
      setThreads((current) => {
        const byId = new Map(current.filter((thread) => !deletedThreadIdsRef.current.has(thread.id)).map((thread) => [thread.id, thread]));
        for (const thread of result.threads) {
          const reconciled = preserveSidebarSortAt(preserveKnownCompletion(thread, threadMapRef.current), byId.get(thread.id) ?? threadMapRef.current[thread.id]);
          if (!deletedThreadIdsRef.current.has(thread.id) && (threadVersions.current[thread.id] || 0) === (versionsBeforeFetch[thread.id] || 0)) byId.set(thread.id, reconciled);
        }
        return sortThreadsByRecentUpdate([...byId.values()]);
      });
      setNextCursor(result.nextCursor);
    } catch (reason) { setGlobalError(reason instanceof Error ? reason.message : '加载更多对话失败。'); }
    finally { setLoadingMore(false); }
  }

  async function connect() {
    const versionBeforeRequest = statusVersion.current;
    let nextStatus: ConnectionStatus;
    try { nextStatus = await callApi<ConnectionStatus>('/api/connect', { method: 'POST' }); }
    catch (reason) {
      const latestStatus = latestStatusRef.current;
      if (statusVersion.current !== versionBeforeRequest && latestStatus?.connected && !latestStatus.error) return;
      throw reason;
    }
    const applied = applyStatus(nextStatus, versionBeforeRequest);
    const currentStatus = applied ? nextStatus : latestStatusRef.current || nextStatus;
    if (currentStatus.error) throw new Error(currentStatus.error);
    await refreshBootstrap();
  }
  async function disconnect() {
    stopDictation();
    const versionBeforeRequest = statusVersion.current;
    const nextStatus = await callApi<ConnectionStatus>('/api/disconnect', { method: 'POST' });
    const applied = applyStatus(nextStatus, versionBeforeRequest);
    const currentStatus = applied ? nextStatus : latestStatusRef.current || nextStatus;
    if (currentStatus.error) throw new Error(currentStatus.error);
  }

  async function logout() {
    stopDictation();
    await callApi<{ ok: true }>('/api/logout', { method: 'POST' });
    if (historySyncTimerRef.current !== null) window.clearTimeout(historySyncTimerRef.current);
    historySyncTimerRef.current = null;
    historySyncAgainRef.current = false;
    historySyncRef.current = null;
    historySyncGenerationRef.current = null;
    resyncNoticeRef.current = { droppedEvents: 0, droppedErrors: 0, reportedErrors: 0, recentErrors: [] };
    statusInvalidatedThreadsRef.current = false;
    authGenerationRef.current += 1;
    authRef.current = 'signed-out';
    writePendingSubmissions({});
    sendLocksRef.current.clear();
    steeringQueueLocksRef.current.clear();
    setSteeringQueueIds({});
    interruptLocksRef.current.clear();
    setInterruptStates({});
    setStatusSyncBusy({});
    clearAllDraftAttachments();
    selectionEpoch.current += 1;
    safelyRemoveStoredValue('mac-chat-selected-thread');
    setSettingsOpen(false);
    setAuth('signed-out');
    setStatus(null);
    latestStatusRef.current = null;
    setConnectionError('');
    setThreads([]);
    setThreadMap({});
    threadMapRef.current = {};
    threadVersions.current = {};
    sidebarStatusesRef.current = {};
    setSidebarStatuses({});
    sidebarStatusFenceRef.current = {};
    sidebarStatusCursorRef.current = 0;
    sidebarConnectionEpochRef.current += 1;
    invalidatedThreadIdsRef.current.clear();
    setInvalidatedThreadIds(new Set());
    deletedThreadIdsRef.current.clear();
    deletingThreadIdsRef.current.clear();
    setDeletingThreadId(null);
    setThreadDeleteError(null);
    closeDeleteConfirmation(false);
    setOpenThreadRowId(null);
    statusVersion.current = 0;
    setDrafts({ __new__: '' });
    setBranches({});
    setWorkspaceTab('home');
    setDefaultCwd('');
    setSearch('');
    setGlobalError('');
    setAwaitingSnapshot({});
    setSendBusy({});
    setApprovalBusy({});
    setLoadingThreadId(null);
    selectedIdRef.current = null;
    setSelectedId(null);
  }

  const previousSettingsFocus = useRef<HTMLElement | null>(null);
  const openSettings = (event: React.MouseEvent<HTMLElement>) => {
    setWorkspaceOpen(false);
    setProjectMenuOpen(false);
    previousSettingsFocus.current = event.currentTarget;
    setSettingsOpen(true);
  };
  const closeWorkspace = useCallback(() => {
    restoreWorkspaceFocus.current = true;
    setProjectMenuOpen(false);
    setWorkspaceOpen(false);
  }, []);
  const continueInMain = useCallback((id: string) => {
    setWorkspaceOpen(false);
    if (id !== selectedId) void selectThread(id);
    window.setTimeout(() => textareaRef.current?.focus(), 30);
  }, [selectThread, selectedId]);
  useEffect(() => {
    if (settingsOpen) {
      if (!previousSettingsFocus.current) previousSettingsFocus.current = document.activeElement as HTMLElement;
    } else if (previousSettingsFocus.current) {
      const target = previousSettingsFocus.current;
      const sidebarTarget = target.closest('#history-panel');
      const hiddenSection = target.closest('.brand-button, .sidebar-new, .history-search, .history-heading, .thread-list, .mac-status-line');
      const hiddenByCollapsedSidebar = desktopSidebarCollapsed && Boolean(sidebarTarget && hiddenSection && sidebarTarget.contains(hiddenSection));
      const hiddenInDesktopSidebar = !narrowLayout && Boolean(target.closest('.sidebar-new'));
      const targetIsHidden = sidebarTarget && (narrowLayout ? !mobileNavOpen : hiddenByCollapsedSidebar || hiddenInDesktopSidebar);
      if (targetIsHidden) {
        if (narrowLayout) navButtonRef.current?.focus();
        else sidebarRef.current?.querySelector<HTMLButtonElement>('.sidebar-collapse')?.focus();
      }
      else target.focus();
      previousSettingsFocus.current = null;
    }
  }, [settingsOpen, desktopSidebarCollapsed, mobileNavOpen, narrowLayout]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    if (nearBottom) element.scrollTop = element.scrollHeight;
  }, [selectedId, selectedThread?.messages.length, selectedThread?.messages.at(-1)?.text, selectedPending.length, nearBottom]);

  useLayoutEffect(() => {
    const anchor = historyScrollAnchorRef.current;
    if (!anchor) return;
    historyScrollAnchorRef.current = null;
    const container = scrollRef.current;
    if (!container || selectedId !== anchor.threadId || !anchor.element.isConnected) return;
    const offset = anchor.element.getBoundingClientRect().top - anchor.top;
    if (offset === 0) return;
    const previousBehavior = container.style.scrollBehavior;
    container.style.scrollBehavior = 'auto';
    container.scrollTop += offset;
    container.style.scrollBehavior = previousBehavior;
  }, [selectedHistoryStart, selectedId]);

  const onDrawer = narrowLayout && mobileNavOpen;
  const collapsedSidebar = !narrowLayout && desktopSidebarCollapsed;
  const workspaceModalOpen = workspaceOpen && workspaceOverlayLayout;
  const sidebarUnavailable = (narrowLayout && !onDrawer) || settingsOpen || workspaceModalOpen;

  useLayoutEffect(() => {
    if (!workspaceOpen && restoreWorkspaceFocus.current) {
      restoreWorkspaceFocus.current = false;
      workspaceTriggerRef.current?.focus();
    }
  }, [workspaceOpen]);

  useEffect(() => {
    if (!onDrawer || settingsOpen || deleteConfirmation) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    const focusable = document.querySelector<HTMLElement>('.mobile-drawer button:not(:disabled)');
    if (skipDrawerInitialFocusRef.current) skipDrawerInitialFocusRef.current = false;
    else focusable?.focus();
    function handleKey(event: KeyboardEvent) {
      if (deleteConfirmationRef.current) return;
      if (event.key === 'Escape') { event.preventDefault(); setMobileNavOpen(false); navButtonRef.current?.focus(); }
      if (event.key === 'Tab') {
        const items = [...document.querySelectorAll<HTMLElement>('.mobile-drawer button:not(:disabled), .mobile-drawer input:not(:disabled), .mobile-drawer a[href]')];
        if (!items.length) return;
        if (event.shiftKey && document.activeElement === items[0]) { event.preventDefault(); items.at(-1)?.focus(); }
        else if (!event.shiftKey && document.activeElement === items.at(-1)) { event.preventDefault(); items[0].focus(); }
      }
    }
    window.addEventListener('keydown', handleKey);
    return () => { window.removeEventListener('keydown', handleKey); if (previousFocus && !document.contains(previousFocus)) previousFocus.blur(); };
  }, [deleteConfirmation, onDrawer, settingsOpen]);

  const scrollMessages = () => {
    const element = scrollRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    const closeToEnd = distance < 100;
    setNearBottom(closeToEnd);
  };

  const loadOlderMessages = () => {
    if (!selectedThread || selectedHistoryStart <= 0) return;
    const container = scrollRef.current;
    const messages = container?.querySelectorAll<HTMLElement>('.message-column > .user-message:not(.pending-message), .message-column > .assistant-message, .message-column > .tool-card');
    const containerRect = container?.getBoundingClientRect();
    const anchor = messages && containerRect
      ? [...messages].find((message) => {
        const rect = message.getBoundingClientRect();
        return rect.bottom > containerRect.top && rect.top < containerRect.bottom;
      }) || messages[0]
      : messages?.[0];
    if (anchor) historyScrollAnchorRef.current = { threadId: selectedThread.id, element: anchor, top: anchor.getBoundingClientRect().top };
    const nextStart = historyPageStart(selectedThread.messages, selectedHistoryStart, MAX_VISIBLE_MESSAGES);
    const nextStartId = selectedThread.messages[nextStart]?.id;
    if (nextStartId) setMessageWindowStartIds((startIds) => ({ ...startIds, [selectedThread.id]: nextStartId }));
  };

  useEffect(() => { stopDictation(); }, [selectedId]);

  if (auth === 'checking') {
    return <main className="boot-screen">{bootError ? <section className="boot-error"><p role="alert">{bootError}</p><button className="secondary-button" onClick={() => void refreshBootstrap().catch((reason) => setBootError(reason instanceof Error ? reason.message : '无法连接服务。'))}><ArrowClockwise size={16} />重试连接</button></section> : <><CircleNotch size={20} className="spin" /><span>正在连接 {displayName}…</span></>}<ThemeToggle theme={theme} onToggle={toggleTheme} className="login-theme-toggle" /></main>;
  }
  if (auth === 'signed-out' && isPortalAppPath()) {
    return <main className="boot-screen">
      <section className="boot-error">
        <p role="alert">{bootError || `${displayName} 未能建立门户会话。`}</p>
        <button className="secondary-button" onClick={() => void refreshBootstrap().catch((reason) => setBootError(reason instanceof Error ? reason.message : '无法连接服务。'))}>重试连接</button>{' '}
        <a href="/portal/login/">返回门户登录</a>
      </section>
      <ThemeToggle theme={theme} onToggle={toggleTheme} className="login-theme-toggle" />
    </main>;
  }
  if (auth === 'signed-out') return <div className="signed-out-shell"><ThemeToggle theme={theme} onToggle={toggleTheme} className="login-theme-toggle" /><Login displayName={displayName} onLogin={async (token) => {
    await callApi<{ ok: true }>('/api/login', { method: 'POST', body: { token } });
    await refreshBootstrap();
  }} /></div>;

  const currentCwd = selectedThread?.cwd || (selectedId ? threadMap[selectedId]?.cwd : '') || defaultCwd || status?.cwd || '';
  const sideDraft = drafts[sideKey] || '';
  const sideInterrupt = sideId && interruptStates[sideId]?.turnId === sideThread?.activeTurnId ? interruptStates[sideId] : null;
  const visiblePending = selectedPending.filter((message) => !message.confirmed);
  const queueVisible = Boolean(selectedId && selectedQueue.length > 0);
  const speechRecognition = (window as unknown as { SpeechRecognition?: new () => BrowserSpeechRecognition; webkitSpeechRecognition?: new () => BrowserSpeechRecognition }).SpeechRecognition
    || (window as unknown as { webkitSpeechRecognition?: new () => BrowserSpeechRecognition }).webkitSpeechRecognition;
  const speechSupported = Boolean(speechRecognition);
  const speechSecure = window.isSecureContext !== false || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  return (
    <>
    <OutputImageProvider scopeKey={`${auth}:${selectedId || 'new'}`}>
    <div className={`app-shell ${collapsedSidebar ? 'has-collapsed-sidebar' : ''}`} inert={Boolean(deleteConfirmation)} aria-hidden={deleteConfirmation ? true : undefined}>
      <div className={`drawer-backdrop ${onDrawer ? 'is-open' : ''}`} aria-hidden={!onDrawer} onMouseDown={(event) => { if (event.target === event.currentTarget) { setMobileNavOpen(false); navButtonRef.current?.focus(); } }} />
      <aside ref={sidebarRef} id="history-panel" className={`sidebar ${collapsedSidebar ? 'is-desktop-collapsed' : ''} ${onDrawer ? 'mobile-drawer is-open' : ''}`} aria-label="对话历史" role={onDrawer && !settingsOpen ? 'dialog' : undefined} aria-modal={onDrawer && !settingsOpen ? 'true' : undefined} aria-hidden={sidebarUnavailable} inert={sidebarUnavailable}>
        <div className="sidebar-top">
          <button className="brand-button" title={displayName} aria-hidden={collapsedSidebar} inert={collapsedSidebar} onClick={newChat}><span className="brand-mark"><ChatCircleDots size={19} weight="fill" /></span><span className="brand-name">{displayName}</span></button>
          <button className="icon-button sidebar-collapse" aria-label={narrowLayout ? '关闭侧边栏' : collapsedSidebar ? '展开侧边栏' : '收起侧边栏'} title={narrowLayout ? '关闭侧边栏' : collapsedSidebar ? '展开侧边栏' : '收起侧边栏'} onClick={() => {
            if (narrowLayout) { setMobileNavOpen(false); navButtonRef.current?.focus(); }
            else setDesktopSidebarCollapsed((value) => !value);
          }}><SidebarSimple size={19} /></button>
          <button className="icon-button sidebar-new" aria-label="新建对话" aria-hidden={!narrowLayout || collapsedSidebar} inert={!narrowLayout || collapsedSidebar} onClick={newChat}><Plus size={20} /></button>
        </div>
        <button className="new-chat-button" aria-label="新建对话" title="新建对话" onClick={newChat}><Plus size={17} />新对话</button>
        <label className="history-search" aria-hidden={collapsedSidebar} inert={collapsedSidebar}><MagnifyingGlass size={16} /><span className="sr-only">搜索对话</span><input type="search" placeholder="搜索对话" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        <div className="history-heading" aria-hidden={collapsedSidebar} inert={collapsedSidebar}><span>最近</span>{historyThreads.length > 0 && <span>{historyThreads.length}</span>}</div>
        <nav className="thread-list" aria-label="最近对话" aria-hidden={collapsedSidebar} inert={collapsedSidebar}>
          {filteredThreads.map((thread) => {
            const detail = threadMap[thread.id];
            const sidebarStatus = sidebarStatuses[thread.id];
            const hasFreshSidebarStatus = Boolean(sidebarStatus);
            const pendingGreen = Boolean(sendBusy[thread.id] || awaitingSnapshot[thread.id] || pendingSubmissions[thread.id]?.length
              || detail?.queuedMessages?.some((message) => message.status === 'queued' || message.status === 'sending'));
            const running = Boolean(status?.connected && (hasFreshSidebarStatus
              ? sidebarStatus?.activity === 'running'
              : detail?.activeTurnId && !detail.error && !detail.readOnly && !invalidatedThreadIds.has(thread.id)));
            const lastTurnStatus = hasFreshSidebarStatus
              ? sidebarStatus?.activity === 'idle' && !pendingGreen ? sidebarStatus.lastTurnStatus : undefined
              : detail?.activeTurnId || detail?.error || pendingGreen
                ? undefined
                : thread.lastTurnStatus;
            return <SwipeableThreadRow
              key={thread.id}
              thread={{
                ...thread,
                lastTurnStatus,
              }}
              running={running}
              selected={selectedId === thread.id}
              open={openThreadRowId === thread.id}
              narrowLayout={narrowLayout}
              deleting={deletingThreadId === thread.id}
              error={threadDeleteError?.threadId === thread.id ? threadDeleteError.message : undefined}
              onOpenChange={setOpenThreadRowId}
              onSelect={(id) => void selectThread(id)}
              onDelete={requestDeleteConfirmation}
              onRename={renameThread}
              formatDate={formatDate}
            />;
          })}
          {filteredThreads.length === 0 && <p className="no-threads">{search ? '没有找到匹配的对话。' : '对话会显示在这里。'}</p>}
          {!search && nextCursor && <button className="load-more" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? '正在加载…' : '加载更多'}</button>}
        </nav>
        <div className="sidebar-bottom">
          <div className="mac-status-line" aria-hidden={collapsedSidebar}><span className={`status-light ${status?.connected ? 'connected' : status?.state === 'connecting' ? 'connecting' : ''}`} /><span><strong>{status?.label || 'Mac 未连接'}</strong><small>{status?.connected ? status.transport === 'ssh' ? 'SSH 连接正常' : '本机连接正常' : status?.state === 'connecting' ? '正在连接…' : '等待连接'}</small></span></div>
          <button className="settings-button" aria-label="连接与设置" title="连接与设置" onClick={openSettings}><GearSix size={18} />连接与设置</button>
          {collapsedSidebar && <ThemeToggle theme={theme} onToggle={toggleTheme} className="sidebar-theme" />}
        </div>
      </aside>

      <main className="chat-panel" aria-hidden={workspaceModalOpen || settingsOpen} inert={workspaceModalOpen || settingsOpen}>
        <header className="topbar">
          <button ref={navButtonRef} className="icon-button menu-button" aria-label={narrowLayout ? (onDrawer ? '关闭对话历史' : '打开对话历史') : (collapsedSidebar ? '展开对话历史侧栏' : '收起对话历史侧栏')} aria-expanded={narrowLayout ? onDrawer : !collapsedSidebar} aria-controls="history-panel" onClick={() => {
            if (narrowLayout) { setWorkspaceOpen(false); setProjectMenuOpen(false); setMobileNavOpen((value) => !value); }
            else setDesktopSidebarCollapsed((value) => !value);
          }}><List size={21} /></button>
          <div className="topbar-title"><span className="topbar-title-text">{selectedThreadTitle}</span><span className="codex-badge">CODEX</span><span className="connection-indicator" aria-label={status?.connected ? 'Mac 已连接' : 'Mac 未连接'}><i className={status?.connected ? 'connected' : ''} /></span></div>
          <div className="topbar-actions">
            <button ref={workspaceTriggerRef} className="icon-button workspace-trigger" type="button" aria-label={workspaceOpen ? '关闭侧面板' : '打开侧面板'} title={workspaceOpen ? '关闭侧面板' : '打开侧面板'} aria-expanded={workspaceOpen} aria-controls="workspace-panel" onClick={() => {
              if (workspaceOpen) closeWorkspace();
              else { setMobileNavOpen(false); setProjectMenuOpen(false); setWorkspaceOpen(true); }
            }}><SidebarSimple size={19} /></button>
            <ThemeToggle theme={theme} onToggle={toggleTheme} className="topbar-theme" />
            <button className="icon-button topbar-new" aria-label="新建对话" title="新建对话" onClick={newChat}><Plus className="desktop-new-icon" size={21} /><PencilSimple className="phone-new-icon" size={21} aria-hidden="true" /></button>
            <button className="icon-button topbar-phone-settings" type="button" aria-label="更多对话选项" title="连接与设置" onClick={openSettings}><DotsThree size={23} weight="bold" /></button>
          </div>
        </header>
        {(connectionError || globalError) && <div className="global-error" role="alert"><span>{connectionError || globalError}</span><button className="global-retry" onClick={() => void refreshBootstrap().catch((reason) => setGlobalError(reason instanceof Error ? reason.message : '重新同步失败。'))}>重新同步</button><button className="icon-button" aria-label="关闭提示" onClick={() => { if (connectionError) setConnectionError(''); else setGlobalError(''); }}><X size={16} /></button></div>}
        <MainConversation title={selectedThread?.title || '对话'} scrollRef={scrollRef} onScroll={scrollMessages}
          showWidthControl={Boolean(selectedThread || (!selectedId && visiblePending.length > 0))} nearBottom={nearBottom}>
          {!selectedId && visiblePending.length === 0 ? (
            <div className="welcome-state">
              <div className="welcome-symbol"><Code size={23} /></div>
              <p className="eyebrow">你的 Mac · 你的代码</p>
              <h1>今天想在 Mac 上<br className="mobile-break" />做什么？</h1>
              <p className="welcome-copy">用自然语言交代，Codex 在你的 Mac 上完成。</p>
              <div className="suggestion-grid">
                <button className="suggestion-card" onClick={() => setDraft('帮我梳理这个项目的结构，并指出最值得先看的几个文件。')}><span className="suggestion-icon"><FolderSimple size={17} /></span><span><strong>了解一个项目</strong><small>梳理仓库结构与关键入口</small></span><ArrowUp size={15} /></button>
                <button className="suggestion-card" onClick={() => setDraft('检查这个项目当前的测试，并帮我运行一遍；如果有失败，解释原因。')}><span className="suggestion-icon"><TerminalWindow size={17} /></span><span><strong>运行测试</strong><small>检查结果并解释失败原因</small></span><ArrowUp size={15} /></button>
              </div>
            </div>
          ) : !selectedId ? (
            <div className="message-column" id="main-conversation-messages" role="log" aria-label="对话消息" aria-live="polite" aria-relevant="additions text">
              <div className="conversation-context"><span>新对话</span><span className="context-dot">·</span><code>{currentCwd}</code></div>
              {visiblePending.map((message) => <PendingMessageView key={message.id} message={message} />)}
            </div>
          ) : !selectedThread ? (
            <div className="thread-loading" role="status">
              {loadFailed ? <>暂时无法载入这条对话。<button className="secondary-button" onClick={() => void selectThread(selectedId)}>重试</button></>
                : <><span className="working-orbit" />{status?.connected ? '正在打开对话…' : '等待连接…'}</>}
            </div>
          ) : (
            <div className="message-column" id="main-conversation-messages" role="log" aria-label="对话消息" aria-live="polite" aria-relevant="additions text">
              <div className="conversation-context"><span>{selectedThread.title || '新对话'}</span><span className="context-dot">·</span><code>{selectedThread.cwd}</code></div>
              {selectedHistoryStart > 0 && <button type="button" className="secondary-button load-older-messages" onClick={loadOlderMessages}>加载更多</button>}
              <MessageList thread={selectedThread} start={selectedHistoryStart} theme={theme} />
              {visiblePending.map((message) => <PendingMessageView key={message.id} message={message} />)}
              {interruptStates[selectedId] && <div className="assistant-working" role="status">
                {selectedThread.activeTurnId !== interruptStates[selectedId].turnId ? '任务已结束。'
                  : interruptStates[selectedId].message || (interruptStates[selectedId].status === 'sending' ? '正在请求停止任务…' : '已请求停止，正在等待任务结束…')}
                {selectedThread.activeTurnId === interruptStates[selectedId].turnId && interruptStates[selectedId].status !== 'sending'
                  && <button type="button" className="pending-sync-button" onClick={() => void interruptTurn(true)}>同步任务状态</button>}
              </div>}
              {selectedThread.activeTurnId && <div className="assistant-working" role="status"><span className="working-orbit" />Codex 正在工作…</div>}
              {!selectedThread.activeTurnId && selectedAwaiting && <div className="assistant-working" role="status"><span className="working-orbit" />正在同步任务状态…<button type="button" className="pending-sync-button" disabled={statusSyncBusy[selectedId]} onClick={() => void synchronizeSubmittedThread(selectedId, selectedAwaiting)}>重新同步</button></div>}
              {selectedThread.approvals.map((approval: Approval) => <ApprovalCard key={approval.id} approval={approval} busy={selectedReadOnly || Boolean(approvalBusy[approval.id])} onDecision={(id, decision) => void decideApproval(id, decision)} />)}
              {selectedThread.error && <div className="thread-error" role="alert">{selectedThread.error}</div>}
              {selectedThread.activeTurnId && selectedThread.retryMessage && <div className="thread-error" role="status">{selectedThread.retryMessage}</div>}
            </div>
          )}
        </MainConversation>
        {!nearBottom && selectedId && <button className="jump-latest" aria-label="跳到最新消息" onClick={() => { setNearBottom(true); if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight; }}><ArrowDown size={17} /></button>}
        <div className="composer-area">
          {status?.connected ? null : <div className="disconnected-banner"><span className="status-light" />Mac 尚未连接。<button onClick={openSettings}>打开连接设置</button></div>}
          {confirmedReadOnly && <div className="read-only-banner" role="status">
            <span><strong>此对话暂为只读</strong><small>另一 Codex 客户端正在使用它。你可以继续编辑本地草稿；发送、附件上传和队列操作已暂停。</small></span>
            <button type="button" className="secondary-button" onClick={() => { if (selectedId) void selectThread(selectedId); }}>重新检查</button>
          </div>}
          {queueVisible && <section className={`queue-bar ${queueExpanded ? 'is-expanded' : ''}`} aria-label="队列消息">
            <div className="queue-bar-header">
              <button type="button" className="queue-summary" onClick={() => setQueueExpanded((value) => !value)} aria-expanded={queueExpanded}>
                <QueueIcon size={15} /><span>队列消息</span>{selectedQueue.length > 0 && <span className="queue-count">{selectedQueue.length}</span>}
              </button>
              <div className="queue-quick-actions">
                <button type="button" className="queue-icon-button queue-guide-button" onClick={() => selectedQueue[0] && void steerQueuedMessage(selectedQueue[0])} disabled={selectedReadOnly || !selectedQueue[0] || !queueTurnId || selectedQueue[0].status !== 'queued' || steeringQueueIds[`${selectedId}:${selectedQueue[0]?.id}`]} aria-label="引导第一条队列消息" title={queueTurnId ? '引导当前任务' : '等待当前任务'}><ArrowBendUpLeft size={14} />引导</button>
                <button type="button" className="queue-icon-button" onClick={() => selectedQueue[0] && void removeQueuedMessage(selectedQueue[0])} disabled={selectedReadOnly || !selectedQueue[0] || selectedQueue[0].status === 'sending'} aria-label="删除第一条队列消息" title="删除"><Trash size={14} /></button>
                <button type="button" className="queue-icon-button" onClick={() => selectedQueue[0] && setQueueMenuId((current) => current === selectedQueue[0].id ? null : selectedQueue[0].id)} disabled={selectedReadOnly || !selectedQueue[0] || selectedQueue[0].status === 'sending' || (selectedQueue[0].status === 'failed' && selectedQueue[0].retryable === false)} aria-label="第一条队列消息更多操作" aria-expanded={Boolean(selectedQueue[0] && queueMenuId === selectedQueue[0].id)} title="更多"><DotsThree size={17} /></button>
                {selectedQueue[0] && queueMenuId === selectedQueue[0].id && <div className="queue-more-menu" role="menu">
                  {selectedQueue[0].status === 'queued' && <button type="button" role="menuitem" onClick={() => { setEditingQueueId(selectedQueue[0].id); setEditingQueueText(selectedQueue[0].text); setQueueMenuId(null); setQueueExpanded(true); }}><PencilSimple size={14} />编辑文字</button>}
                  {selectedQueue[0].status === 'failed' && selectedQueue[0].retryable !== false && <button type="button" role="menuitem" onClick={() => void retryQueuedMessage(selectedQueue[0])}><ArrowClockwise size={14} />重试/继续发送</button>}
                </div>}
              </div>
            </div>
            {queueExpanded && <div className="queue-list">{selectedQueue.length === 0 ? <p className="queue-empty">当前任务完成后，可在这里继续发送。</p> : selectedQueue.map((message) => <article className={`queue-item queue-${message.status}`} key={message.id}>
              {editingQueueId === message.id ? <div className="queue-edit"><textarea value={editingQueueText} onChange={(event) => setEditingQueueText(event.target.value)} aria-label="编辑队列消息" rows={2} disabled={selectedReadOnly} /><div><button type="button" className="queue-edit-cancel" onClick={() => { setEditingQueueId(null); setEditingQueueText(''); }}>取消</button><button type="button" className="queue-edit-save" onClick={() => void saveQueuedMessage(message)} disabled={selectedReadOnly || !editingQueueText.trim()}>保存</button></div></div> : <>
                <p>{message.text || '（仅附件）'}</p><div className="queue-item-meta"><span>{message.status === 'sending' ? '正在发送…' : message.status === 'failed' ? message.retryable === false ? '结果待确认' : message.error || '发送失败' : `${formatEffort(message.effort || '')} · ${message.mode === 'full-access' ? '完全访问' : '按需授权'}`}</span><div><button type="button" className="queue-icon-button" onClick={() => void steerQueuedMessage(message)} disabled={selectedReadOnly || !queueTurnId || message.status !== 'queued' || message.id !== selectedQueue[0]?.id || steeringQueueIds[`${selectedId}:${message.id}`]} aria-label={`引导队列消息 ${message.text || '附件'}`}><ArrowBendUpLeft size={13} /></button><button type="button" className="queue-icon-button" onClick={() => void removeQueuedMessage(message)} disabled={selectedReadOnly || message.status === 'sending'} aria-label={`删除队列消息 ${message.text || '附件'}`}><Trash size={14} /></button>{(message.status === 'queued' || (message.status === 'failed' && message.retryable !== false)) && <button type="button" className="queue-icon-button" onClick={() => setQueueMenuId((current) => current === message.id ? null : message.id)} disabled={selectedReadOnly} aria-label={`更多队列操作 ${message.text || '附件'}`}><DotsThree size={16} /></button>}</div></div>
                {queueMenuId === message.id && <div className="queue-more-menu queue-item-menu" role="menu">{message.status === 'queued' && <button type="button" role="menuitem" onClick={() => { setEditingQueueId(message.id); setEditingQueueText(message.text); setQueueMenuId(null); }}><PencilSimple size={14} />编辑文字</button>}{message.status === 'failed' && message.retryable !== false && <button type="button" role="menuitem" onClick={() => void retryQueuedMessage(message)}><ArrowClockwise size={14} />重试/继续发送</button>}</div>}
              </>}
            </article>)}</div>}
          </section>}
          {!selectedId && <ProjectPicker
            value={defaultCwd}
            onChange={setDefaultCwd}
            transport={status?.transport || 'local'}
            open={projectMenuOpen}
            onOpenChange={setProjectMenuOpen}
            onOpening={closeOtherComposerMenusForProjects}
            onPendingChange={updateProjectCreatePending}
            scopeKey={projectScopeKey}
            disabled={selectedBusy}
            api={callApi}
          />}
          <form className="composer" onSubmit={(event) => void submitMessage(event)}>
            <label className="sr-only" htmlFor="message-input">给 Codex 发消息</label>
            <textarea
              ref={textareaRef}
              id="message-input"
              value={draft}
              rows={1}
              placeholder={confirmedReadOnly ? '对话只读，可先编辑本地草稿' : status?.connected ? '和 Codex 一起工作' : '连接 Mac 后开始对话'}
              disabled={!status?.connected}
              onChange={(event) => { setDraft(event.target.value); resizeComposer(event.currentTarget); }}
              onPaste={pasteIntoComposer}
              onCompositionStart={(event) => { event.currentTarget.dataset.composing = 'true'; }}
              onCompositionEnd={(event) => { event.currentTarget.dataset.composing = 'false'; }}
              onKeyDown={(event) => {
                const usesTouchKeyboard = typeof window.matchMedia === 'function' && window.matchMedia(TOUCH_KEYBOARD_QUERY).matches;
                const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.currentTarget.dataset.composing === 'true';
                if (event.key === 'ArrowUp' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
                  && !composing && draft === '' && selectedAttachments.length === 0) {
                  const previousPrompt = [...(selectedThread?.messages || [])].reverse().find((message) =>
                    message.role === 'user' && message.status !== 'failed' && message.text.trim().length > 0,
                  );
                  if (previousPrompt) {
                    event.preventDefault();
                    setDraft(previousPrompt.text);
                  }
                  return;
                }
                if (!usesTouchKeyboard && event.key === 'Enter' && !event.shiftKey && !composing) {
                  event.preventDefault(); void submitMessage();
                }
              }}
            />
            <p id="permission-mode-description" className="sr-only">{permissionMode === 'full-access' ? '可执行命令、修改 Mac 文件并联网；Codex 不再逐项请求确认。意外审批仍会显示，绝不会自动批准。' : '使用 workspace-write 沙箱；需要审批的命令和文件操作由你逐项决定。'}{permissionModeLocked && ' 当前发送正在进行，授权选项已锁定。'}</p>
            {selectedAttachments.length > 0 && <div className="attachment-list" aria-label="待发送附件">
              {selectedAttachments.map((attachment) => <div className={`attachment-chip ${attachment.status}`} key={attachment.key}>
                {attachment.previewUrl ? <img src={attachment.previewUrl} alt={`${attachment.file.name} 预览`} /> : <span className="attachment-file-icon" aria-hidden="true">{attachment.uploaded?.kind === 'image' ? <ImageIcon size={16} /> : <FileIcon size={16} />}</span>}
                <span className="attachment-copy"><span className="attachment-name" title={attachment.file.name}>{attachment.file.name}</span><small>{attachment.status === 'uploading' ? '正在上传…' : attachment.status === 'failed' ? attachment.error || '上传失败' : formatAttachmentSize(attachment.file.size)}</small></span>
                {attachment.status === 'failed' && <button type="button" className="attachment-retry" onClick={() => retryAttachment(selectedDraftKey, attachment)} disabled={!status?.connected || selectedBusy} aria-label={`重试上传 ${attachment.file.name}`}>重试</button>}
                <button type="button" className="attachment-remove" onClick={() => removeAttachment(selectedDraftKey, attachment)} disabled={selectedBusy} aria-label={`移除附件 ${attachment.file.name}`} title="移除附件"><X size={14} /></button>
              </div>)}
            </div>}
            {attachmentNotice[selectedDraftKey] && <p className="attachment-notice" role="alert">{attachmentNotice[selectedDraftKey]}</p>}
            <div className="composer-bottom"><div className="composer-leading">
              <div className="composer-popup-wrap"><button ref={attachmentTriggerRef} type="button" className="attachment-add" aria-label="添加附件" title="添加文件和照片" onClick={() => { setProjectMenuOpen(false); setAttachmentMenuOpen((value) => !value); }} disabled={!status?.connected || selectedReadOnly || selectedBusy} aria-expanded={attachmentMenuOpen}><Plus size={19} /></button>{attachmentMenuOpen && <div ref={attachmentPopupRef} className="composer-popup attachment-menu" role="menu"><button type="button" role="menuitem" onClick={() => { setAttachmentMenuOpen(false); fileInputRef.current?.click(); }}><Paperclip size={16} /><span><strong>添加文件和照片</strong><small>选择一个或多个文件</small></span></button><button type="button" role="menuitem" onClick={() => { setAttachmentMenuOpen(false); imageInputRef.current?.click(); }}><ImageSquare size={16} /><span><strong>添加图片</strong><small>PNG、JPEG、GIF 或 WebP</small></span></button></div>}</div>
              <input ref={fileInputRef} className="attachment-input" type="file" aria-label="选择附件" tabIndex={-1} multiple onChange={(event) => { chooseAttachments(event.currentTarget.files); event.currentTarget.value = ''; }} /><input ref={imageInputRef} className="attachment-input" type="file" aria-label="选择图片" accept="image/*" tabIndex={-1} multiple onChange={(event) => { chooseAttachments(event.currentTarget.files); event.currentTarget.value = ''; }} />
              <div className="composer-popup-wrap"><button ref={permissionTriggerRef} type="button" className={`permission-trigger ${permissionMode === 'full-access' ? 'is-full' : ''}`} aria-label="选择授权模式" aria-describedby="permission-mode-description" title={permissionMode === 'full-access' ? '完全访问' : '按需授权'} onClick={() => { setProjectMenuOpen(false); setPermissionMenuOpen((value) => !value); }} disabled={permissionModeLocked} aria-expanded={permissionMenuOpen}><ShieldCheck size={16} weight="fill" /><span>{permissionMode === 'full-access' ? '完全访问' : '按需授权'}</span></button>{permissionMenuOpen && <div ref={permissionPopupRef} className="composer-popup permission-menu" role="menu"><button type="button" role="menuitemradio" aria-checked={permissionMode === 'full-access'} onClick={() => { choosePermissionMode('full-access'); setPermissionMenuOpen(false); }}><ShieldCheck size={16} /><span><strong>完全访问</strong><small>允许 Codex 执行命令、修改文件并联网；意外审批仍会停下来等待你确认。</small></span>{permissionMode === 'full-access' && <Check size={15} />}</button><button type="button" role="menuitemradio" aria-checked={permissionMode === 'on-request'} onClick={() => { choosePermissionMode('on-request'); setPermissionMenuOpen(false); }}><ShieldCheck size={16} /><span><strong>按需授权</strong><small>需要时逐项请求命令和文件操作。</small></span>{permissionMode === 'on-request' && <Check size={15} />}</button></div>}</div>
            </div>
              <div className="composer-trailing">
                <ModelPicker
                  open={modelPickerOpen === 'main'}
                  onToggle={() => {
                    setProjectMenuOpen(false);
                    setModelPickerOpen((current) => current === 'main' ? null : 'main');
                  }}
                  onClose={closeModelMenu}
                  title="模型与推理强度"
                  dialogLabel="选择模型与推理强度"
                  triggerLabel={`模型与推理强度：${unavailableMainModel ? `不可用模型 ${unavailableMainModel}` : preferredModel?.displayName || '默认模型'}，${preferredEffort ? formatEffort(preferredEffort) : '默认强度'}，${effectiveServiceTier === 'priority' ? 'Fast' : effectiveServiceTier === 'default' ? 'Standard' : '继承服务速度'}`}
                  {...modelCatalog}
                  selectedModel={preferredModel}
                  unavailableModel={unavailableMainModel}
                  effort={preferredEffort}
                  disabled={selectedReadOnly || selectedBusy}
                  onSelect={(option) => chooseModel(option, defaultEffortForModel(option))}
                  serviceTier={preferredServiceTier}
                  onServiceTierChange={chooseServiceTier}
                  onEffortChange={(effort) => { if (preferredModel) chooseEffort(preferredModel, effort); }}
                />
                <button type="button" className="dictation-button" aria-label={speechSupported && speechSecure ? (dictationActive ? '停止语音输入' : '开始语音输入') : '语音输入不可用'} title={!speechSupported ? '此浏览器不支持语音输入' : !speechSecure ? '语音输入需要安全连接' : dictationError || '语音输入'} disabled={!speechSupported || !speechSecure || selectedReadOnly || selectedBusy || !status?.connected} onClick={toggleDictation}>{dictationActive ? <CircleNotch size={16} className="spin" /> : <Microphone size={16} />}</button>
              </div>
              <div className="composer-actions">
                {isTurnActive && <button className="send-button stop-button composer-stop" type="button" onClick={() => void interruptTurn()} disabled={selectedReadOnly || Boolean(selectedId && interruptStates[selectedId]?.turnId === selectedThread?.activeTurnId && interruptStates[selectedId]?.status !== 'failed')} aria-label="停止任务" title="停止当前任务"><Stop size={17} weight="fill" /></button>}
                {(!isTurnActive || draft.trim() || selectedAttachments.length > 0) && <button className={`send-button ${isTurnActive ? 'queue-send-button' : ''}`} type="submit" aria-label={isTurnActive ? '加入队列' : '发送消息'} title={isTurnStateUnknown ? '正在同步任务状态' : isTurnActive ? '加入队列' : confirmedReadOnly ? '对话暂时只读' : '发送消息'} disabled={(!draft.trim() && selectedAttachments.length === 0) || selectedReadOnly || selectedAttachments.some((attachment) => attachment.status !== 'ready') || selectedBusy || (!selectedId && projectCreatePending) || isTurnStateUnknown || !status?.connected}><ArrowUp size={19} weight="bold" /></button>}
              </div>
            </div>
          </form>
          <p className="composer-footnote sr-only"><span className="desktop-keyboard-hint">Enter 发送 · Shift+Enter 换行 · </span>任务在你的 Mac 上运行</p>
        </div>
      </main>
      {workspaceOpen && <WorkspacePanel
        tab={workspaceTab}
        setTab={setWorkspaceTab}
        sideChat={<>
          <SideHistory key={sideKey} thread={sideThread} theme={theme}>
            {!sideId && !sideBusy && <p className="workspace-empty-state">{selectedId ? '侧边聊天只执行在此发送的任务。主对话已完成的历史可作为参考。' : '还没有主对话。发送消息将创建独立聊天。'}</p>}
            {pendingSubmissions[sideKey]?.filter((item) => !item.confirmed).map((item) => <PendingMessageView key={item.id} message={item} />)}
            {sideThread?.approvals.map((approval) => <ApprovalCard key={approval.id} approval={approval} busy={!!sideThread.readOnly || !!approvalBusy[approval.id] || !status?.connected} onDecision={(id, decision) => void decideApproval(id, decision, sideId)} />)}
            {sideThread?.activeTurnId && <div className="assistant-working" role="status"><span className="working-orbit" />{sideInterrupt?.message || sideThread.retryMessage || (sideInterrupt ? '正在停止…' : '正在回复…')}</div>}
            {sideId && sideAwaiting && <button className="secondary-button" disabled={statusSyncBusy[sideId]} onClick={() => void synchronizeSubmittedThread(sideId, sideAwaiting)}>同步任务状态</button>}
            {sideId && !sideThread && status?.connected && <button className="secondary-button" onClick={() => void refreshActionThread(sideId, authGenerationRef.current).catch(() => setSideError('同步失败，请重试。'))}>重新同步侧边聊天</button>}
            {(sideError || sideThread?.error) && <div className="thread-error" role="alert">{sideError || sideThread?.error}</div>}
          </SideHistory>
          <form className="side-composer" onSubmit={(event) => void submitMessage(event, true)}>
            <textarea rows={2} aria-label="侧边聊天消息输入" placeholder={!status?.connected ? '等待连接…' : sideThread?.readOnly ? '此对话暂为只读' : sideId && sideId === selectedId ? '此对话已在主窗口打开' : '发送侧边消息…'}
              value={sideDraft} readOnly={sideBusy || (!!sideId && sideId === selectedId)}
              onChange={(event) => { const value = event.target.value; setDrafts((current) => ({ ...current, [sideKey]: value })); }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229 && !narrowLayout) {
                  event.preventDefault();
                  void submitMessage(undefined, true);
                }
              }} />
            <div className="side-composer-footer">
              <small className="side-composer-permission">{permissionMode === 'full-access' ? '完全访问' : '按需授权'}</small>
              <div className="side-composer-actions">
                <ModelPicker
                  key={parentKey}
                  open={modelPickerOpen === 'side'}
                  onToggle={() => setModelPickerOpen((current) => current === 'side' ? null : 'side')}
                  onClose={closeSideModelMenu}
                  title="模型与推理强度"
                  dialogLabel="选择侧边聊天模型"
                  triggerLabel={`侧边聊天模型：${sidePreference ? sideModel?.displayName ?? sidePreference.model : inheritedModelLabel}`}
                  {...modelCatalog}
                  selectedModel={sideModel}
                  unavailableModel={sideModelUnavailable ? sidePreference?.model : undefined}
                  effort={sideEffort}
                  disabled={sideModelLocked}
                  serviceTier={sideServiceTier}
                  onSelect={chooseSideModel}
                  onEffortChange={(effort) => { if (sideModel) chooseSideModel(sideModel, effort); }}
                  onServiceTierChange={(tier) => { if (sideModel) chooseSideModel(sideModel, sideEffort, tier); }}
                  follow={{
                    active: !sidePreference,
                    description: preferredModel?.displayName || '默认模型',
                    onSelect: () => chooseSideModel(),
                  }}
                />
                {sideId && <>
                  <button type="button" className="icon-button" aria-label="新建侧边聊天" title="新建侧边聊天" disabled={sideBusy} onClick={() => setBranches((current) => ({ ...current, [parentKey]: {} }))}><Plus size={18} /></button>
                  <button type="button" className="icon-button" aria-label="在主窗口继续" title="在主窗口继续" onClick={() => continueInMain(sideId)}><ArrowUpRight size={18} /></button>
                </>}
                {sideThread?.activeTurnId ? <button type="button" className="send-button stop-button" aria-label="停止侧边任务" disabled={!status?.connected || sideThread.readOnly || sideInterrupt?.status === 'sending'} onClick={() => void interruptTurn(sideInterrupt?.status === 'waiting', sideId)}><Stop size={16} weight="fill" /></button>
                  : <button type="submit" className="send-button" aria-label="发送侧边消息" disabled={sideBlocked || sideModelUnavailable || !sideDraft.trim()}><ArrowUp size={18} weight="bold" /></button>}
              </div>
            </div>
          </form>
        </>}
        selectedId={selectedId}
        selectedThread={selectedThread}
        status={status}
        theme={theme}
        overlay={workspaceModalOpen}
        panelRef={workspacePanelRef}
        onClose={closeWorkspace}
        loadDirectory={loadWorkspaceDirectory}
        loadFile={loadWorkspaceFile}
      />}
      {settingsOpen && <SettingsDialog status={status} defaultCwd={defaultCwd} customDisplayName={customDisplayName} onDisplayNameChange={changeDisplayName} themePreference={themePreference} onThemePreferenceChange={chooseThemePreference} onCwdChange={setDefaultCwd} onConnect={connect} onDisconnect={disconnect} onLogout={logout} onClose={() => setSettingsOpen(false)} />}
    </div>
    {deleteConfirmation && <DeleteThreadDialog thread={deleteConfirmation.thread} onCancel={() => closeDeleteConfirmation(true)} onConfirm={confirmDeleteThread} />}
    </OutputImageProvider>
    </>
  );
}
