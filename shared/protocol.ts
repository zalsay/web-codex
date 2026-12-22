export type ConnectionStatus = {
  state: 'disconnected' | 'connecting' | 'connected' | 'error';
  connected: boolean;
  transport: 'ssh' | 'local';
  label: string;
  cwd: string;
  error?: string;
};

export const PERMISSION_MODES = ['full-access', 'on-request'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export const DEFAULT_PERMISSION_MODE: PermissionMode = 'full-access';

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_MESSAGE_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export type UploadedAttachment = {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  kind: 'image' | 'file';
};

export type ModelOption = {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
  serviceTiers?: { id: string; name: string; description: string }[];
  inputModalities?: string[];
};

export type ServiceTierForTurn = 'default' | 'priority';

export type QueuedMessage = {
  id: string;
  text: string;
  attachments?: UploadedAttachment[];
  mode: PermissionMode;
  model?: string;
  effort?: string;
  serviceTierForTurn?: ServiceTierForTurn;
  status: 'queued' | 'sending' | 'failed';
  error?: string;
  /** Whether retrying a failed delivery is known to be safe. */
  retryable?: boolean;
  createdAt: number;
};

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === 'full-access' || value === 'on-request';
}

export type ChatMessage = {
  id: string;
  turnId?: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  status?: 'running' | 'completed' | 'failed' | 'interrupted';
  title?: string;
  activityCount?: number;
  command?: string;
  exitCode?: number | null;
  attachments?: UploadedAttachment[];
};

export function isTurnActivity(message: ChatMessage): boolean {
  return message.role === 'tool' && (Boolean(message.command) || message.title === '命令' || message.title === '文件更改');
}

export type Approval = {
  id: string;
  threadId: string;
  turnId?: string;
  kind: 'command' | 'file';
  title: string;
  description: string;
  command?: string;
};

export type ThreadSummary = {
  id: string;
  sideChat?: boolean;
  title: string;
  preview: string;
  cwd: string;
  updatedAt: number;
  /** Sidebar ordering anchor; advanced only by an observed terminal turn event. */
  sortAt?: number;
  /** Fresh read-only sidebar activity; unlike ThreadDetail, this grants no writer authority. */
  activity?: 'running' | 'idle' | 'unknown';
  /** Set only when the latest turn completed normally and produced an assistant item. */
  lastTurnStatus?: 'completed';
};

export const MAX_THREAD_TITLE_LENGTH = 160;

export type ThreadDetail = ThreadSummary & {
  messages: ChatMessage[];
  activeTurnId: string | null;
  approvals: Approval[];
  /** Orders HTTP and SSE snapshots from the same Web backend process. */
  revision?: { epoch: string; sequence: number };
  /** True when another Codex client owns the active writer; this snapshot is read-only. */
  readOnly?: boolean;
  /** Permission selected for the next turn; absent on older or external snapshots. */
  permissionMode?: PermissionMode;
  /** Model/effort selected for the next turn, when known. */
  model?: string;
  effort?: string;
  queuedMessages?: QueuedMessage[];
  retryMessage?: string;
  error?: string;
};

// Older app-servers send retry progress without a willRetry flag.
export function isReconnectProgress(message?: string): boolean {
  return /^reconnecting(?:\.{3}|…)?(?:\s+\d+\s*\/\s*\d+)?(?:\s*[:：].*)?$/i.test(message?.trim() ?? '');
}

export type ServerEvent =
  | { type: 'status'; status: ConnectionStatus }
  | { type: 'thread'; threadId: string; thread: ThreadDetail }
  | { type: 'thread-deleted'; threadId: string }
  | { type: 'thread-title'; threadId: string; title: string }
  /** A bounded live stream dropped or intentionally omitted snapshots; refresh authoritative history/details. */
  | { type: 'resync'; scope: 'all'; droppedEvents?: number; droppedErrors?: number; recentErrors?: string[]; deletedThreadIds?: string[]; deletedThreadIdsIncomplete?: boolean }
  | { type: 'error'; message: string };

export type ThreadList = { threads: ThreadSummary[]; nextCursor: string | null };
export type ThreadStatusSummary = {
  id: string;
  activity: 'running' | 'idle' | 'unknown';
  lastTurnStatus?: 'completed';
  sortAt?: number;
};
export type ThreadStatusList = { statuses: ThreadStatusSummary[] };

export type WorkspaceEntry = { name: string; path: string; kind: 'directory' | 'file'; size?: number };
export type WorkspaceDirectory = { path: string; entries: WorkspaceEntry[]; truncated: boolean };
export type WorkspaceFile = { path: string; content: string; size: number };

export type Project = { name: string; path: string };
export type ProjectList = { root: string; defaultPath: string; projects: Project[]; truncated: boolean };
