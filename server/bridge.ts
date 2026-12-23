import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { InitializationError, JsonRpcPeer, NO_RPC_RESPONSE, ProcessExitError, ProcessSpawnError, RpcError, RpcTransportError, SharedCodexConnectionError, connectCodex, type ChildFactory, type ChildLike, type RpcMessage } from './rpc.js';
import type { ServerConfig } from './config.js';
import type { StagedAttachment } from './attachment-store.js';
import { isReconnectProgress, isTurnActivity, MAX_THREAD_TITLE_LENGTH } from '../shared/protocol.js';
import { DEFAULT_PERMISSION_MODE, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE, type Approval, type ChatMessage, type ConnectionStatus, type ModelOption, type PermissionMode, type QueuedMessage, type ServerEvent, type ServiceTierForTurn, type ThreadDetail, type ThreadList, type ThreadStatusList, type ThreadStatusSummary, type ThreadSummary, type UploadedAttachment } from '../shared/protocol.js';
import { appendDisplayText, enforceDisplayLimits, HISTORY_NOTICE_ID, limitDisplayText, markHistoryOmitted, MAX_THREAD_MESSAGES, TEXT_TRUNCATION_NOTICE, turnActivitySummary, webThreadSnapshot } from './display-limits.js';

type AnyRecord = Record<string, any>;
type PendingApproval = { requestId: string | number; threadId: string; kind: 'command' | 'file'; turnId?: string; itemId: string; approval: Approval; shared: boolean; resolve(decision: 'accept' | 'decline' | typeof NO_RPC_RESPONSE): void };
type HydrationNotification = { method: string; params: AnyRecord };
type HydrationBuffer = { events: HydrationNotification[]; snapshots: Map<string, { eventIndex: number; text: string }>; bytes: number; overflow: boolean };
type ThreadLoad = { generation: number; promise: Promise<ThreadDetail> };
type SidebarStatusSnapshot = ThreadStatusSummary;
const MAX_THREADS = 40;
const SIDE_CHAT_SOURCE = 'mac_chat_side';
const SIDE_CHAT_BOUNDARY = 'This is an independent side conversation. Everything before this message belongs to the parent conversation and is historical reference. Do not continue or redo any request, plan, tool action, or unfinished work from the parent conversation unless a new user message in this side conversation explicitly asks for it. Respond only to requests made after this boundary.';
// Together with the 40 cached threads, replay stays below the SSE pending-frame limit.
const MAX_DELETED_THREADS = 64;
const MAX_TEXT = 4_000;
const MAX_PAGES = 100;
const MAX_APPROVALS = 16;
const MAX_APPROVAL_ACTION_CHARS = 8_000;
const MAX_HISTORY_ITEM_PAGES = 200;
const MAX_SOURCE_ITEM_PAGES = 30;
const MAX_TURN_SOURCE_URLS = 50;
const MAX_ATTACHMENT_RPC_BYTES = MAX_ATTACHMENT_BYTES * 2 + 256 * 1024;
const MAX_MODEL_PAGES = 50;
const MAX_QUEUED_MESSAGES = 10;
const MAX_QUEUED_TEXT_CHARS = 80_000;
const MAX_HYDRATION_NOTIFICATIONS = 2_000;
const MAX_HYDRATION_NOTIFICATION_BYTES = 2 * 1024 * 1024;
const MAX_SIDEBAR_STATUS_BATCH = 8;
const MAX_SIDEBAR_STATUS_CONCURRENCY = 4;
const MAX_SIDEBAR_STATUS_CACHE = 128;
const MAX_MODEL_ID = 200;
const MAX_EFFORT = 80;
const MIN_DELTA_INTERVAL_MS = 250;
const STREAM_SNAPSHOT_BYTES_PER_SECOND = 512 * 1024;
const THREAD_WRITER_CONFLICT_CODE = -32600;
const THREAD_WRITER_CONFLICT_MESSAGE = '此对话正由另一个 Codex 客户端使用。请稍后重新检查，再继续操作。';

export type ComposerOptions = { model?: string; effort?: string; serviceTierForTurn?: ServiceTierForTurn };
export type QueuedInput = ComposerOptions & { mode: PermissionMode; owner: string };
type BridgeQueueEntry = QueuedMessage & { owner: string; stagedAttachments: StagedAttachment[]; retryable: boolean; cancelRequested: boolean; submissionStarted: boolean };
type QueueSubmissionControl = { canSubmit(): boolean; onSubmit(): void };
type QueueAttachmentGate = { acquire(): boolean; release(): void };

const asRecord = (value: unknown): AnyRecord => value && typeof value === 'object' ? value as AnyRecord : {};
const safeText = (value: unknown, limit = MAX_TEXT): string => typeof value === 'string' ? value.slice(0, limit) : '';
const textValue = (value: unknown): string => typeof value === 'string' ? value : '';
const clip = (value: string, max = 800) => value.length > max ? `${value.slice(0, max)}…` : value;

function suffixPrefixOverlap(text: string, pattern: string): number {
  if (!text || !pattern) return 0;
  const prefix = new Uint32Array(pattern.length);
  for (let index = 1, matched = 0; index < pattern.length; index++) {
    while (matched > 0 && pattern[index] !== pattern[matched]) matched = prefix[matched - 1]!;
    if (pattern[index] === pattern[matched]) matched += 1;
    prefix[index] = matched;
  }
  let matched = 0;
  const tail = text.slice(-pattern.length);
  for (let index = 0; index < tail.length; index++) {
    while (matched > 0 && tail[index] !== pattern[matched]) matched = prefix[matched - 1]!;
    if (tail[index] === pattern[matched]) matched += 1;
    if (matched === pattern.length && index < tail.length - 1) matched = prefix[matched - 1]!;
  }
  return matched;
}

function isThreadWriterConflict(error: unknown, threadId: string): error is RpcError {
  return error instanceof RpcError
    && error.code === THREAD_WRITER_CONFLICT_CODE
    && error.message === `thread ${threadId} already has an active writer`;
}

function isMissingThreadRollout(error: unknown, threadId: string): error is RpcError {
  return error instanceof RpcError && error.message === `no rollout found for thread id ${threadId}`;
}

function isConnectionFailure(error: unknown): error is ProcessSpawnError | ProcessExitError | RpcTransportError | SharedCodexConnectionError {
  return error instanceof ProcessSpawnError || error instanceof ProcessExitError || error instanceof RpcTransportError || error instanceof SharedCodexConnectionError;
}

function threadWriterConflictHttpError(): Error & { statusCode: number } {
  return Object.assign(new Error(THREAD_WRITER_CONFLICT_MESSAGE), { statusCode: 409 });
}

// Forks can retain turn IDs from the source, including its still-running turn.
function turnKey(threadId: string, turnId: string) {
  return JSON.stringify([threadId, turnId]);
}

function threadPolicy(mode: PermissionMode) {
  return mode === 'full-access'
    ? { approvalPolicy: 'never' as const, sandbox: 'danger-full-access' as const }
    : { approvalPolicy: 'on-request' as const, approvalsReviewer: 'user' as const, sandbox: 'workspace-write' as const };
}

function turnPolicy(mode: PermissionMode) {
  return mode === 'full-access'
    ? { approvalPolicy: 'never' as const, sandboxPolicy: { type: 'dangerFullAccess' as const } }
    : { approvalPolicy: 'on-request' as const, approvalsReviewer: 'user' as const, sandboxPolicy: { type: 'workspaceWrite' as const } };
}

export type BridgeOptions = { childFactory?: ChildFactory; rpcTimeoutMs?: number };

export class CodexBridge extends EventEmitter {
  private child?: ChildLike;
  private peer?: JsonRpcPeer;
  private connecting?: Promise<ConnectionStatus>;
  private status: ConnectionStatus;
  private readonly threads = new Map<string, ThreadDetail>();
  private readonly savedMessageIds = new WeakMap<ThreadDetail, ReadonlySet<string>>();
  private readonly pendingDeltaSnapshots = new Map<string, NodeJS.Timeout>();
  private readonly snapshotEpoch = randomBytes(12).toString('hex');
  private snapshotSequence = 0;
  private readonly sidebarStatusSnapshots = new Map<string, SidebarStatusSnapshot>();
  private readonly sidebarStatusReadIds = new Set<string>();
  private readonly sidebarStatusChangedIds = new Set<string>();
  private sidebarStatusBatchActive = false;
  private readonly deletedThreads = new Set<string>();
  private readonly deletingThreads = new Map<string, { peer: JsonRpcPeer; generation: number }>();
  private readonly loadedWorkspaceCwds = new Map<string, string>();
  private readonly threadPeers = new Map<string, JsonRpcPeer>();
  // `thread/start` subscribes the originating app-server connection. Keep
  // that fact separate from notification-derived cache entries: a shared
  // `thread/started` event received by another client is not a subscription.
  private readonly locallyStartedThreadPeers = new Map<string, JsonRpcPeer>();
  private readonly approvals = new Map<string, PendingApproval>();
  private readonly busyThreads = new Set<string>();
  private readonly loadingThreads = new Set<string>();
  private readonly threadLoads = new Map<string, ThreadLoad>();
  private readonly completedTurns = new Set<string>();
  private readonly successfulTurns = new Set<string>();
  private readonly hydrationNotifications = new Map<string, HydrationBuffer>();
  private readonly messageTurnIds = new Map<string, Map<string, string>>();
  private readonly completedAssistantItemIds = new Map<string, Set<string>>();
  private readonly unresolvedSharedActivity = new Set<string>();
  private readonly sharedApprovalThreadsToRefresh = new Set<string>();
  private readonly modelCatalog = new Map<string, ModelOption>();
  private readonly queueOwners = new Map<string, BridgeQueueEntry[]>();
  private readonly pumpingThreads = new Set<string>();
  private readonly queuePumpEligible = new Set<string>();
  private queueAttachmentGate?: QueueAttachmentGate;
  private readonly pendingAttachmentsByThread = new Map<string, { id: string; text: string; attachments: UploadedAttachment[] }>();
  private connectedPeer?: JsonRpcPeer;
  private sharedConnection = false;
  private connectionGeneration = 0;
  private activeThreadPreviews = 0;
  private sshFailureKind?: 'host-key' | 'resolve' | 'auth' | 'timeout';

  constructor(private readonly config: ServerConfig, private readonly options: BridgeOptions = {}) {
    super();
    this.status = this.makeStatus('disconnected');
  }

  getStatus(): ConnectionStatus { return { ...this.status }; }

  /** Returns only an explicitly known cwd belonging to a loaded thread; never falls back to config.cwd. */
  getThreadWorkspace(threadId: string): string | undefined {
    this.assertId(threadId, 'thread id');
    if (this.deletedThreads.has(threadId) || this.deletingThreads.has(threadId)) return undefined;
    return this.threads.has(threadId) ? this.loadedWorkspaceCwds.get(threadId) : undefined;
  }

  setQueueAttachmentGate(gate: QueueAttachmentGate): void { this.queueAttachmentGate = gate; }

  resumeQueuedMessages(): void {
    for (const threadId of this.queueOwners.keys()) {
      const thread = this.threads.get(threadId);
      if (thread && !thread.activeTurnId && !thread.approvals.length && !this.unresolvedSharedActivity.has(threadId)) this.queuePumpEligible.add(threadId);
      this.scheduleQueuePump(threadId);
    }
  }

  async listModels(): Promise<{ models: ModelOption[] }> {
    const models: ModelOption[] = [];
    const seenModels = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_MODEL_PAGES; page++) {
      const response = asRecord(await this.rpc().request('model/list', { cursor, limit: 100, includeHidden: false }));
      if (!Array.isArray(response.data)) throw Object.assign(new Error('Codex returned an invalid model catalog page'), { statusCode: 502 });
      for (const value of response.data) {
        const raw = asRecord(value);
        if (raw.hidden === true || typeof raw.id !== 'string' || !raw.id || raw.id.length > MAX_MODEL_ID || /[\0\r\n]/.test(raw.id)
          || typeof raw.model !== 'string' || !raw.model || raw.model.length > MAX_MODEL_ID || /[\0\r\n]/.test(raw.model)) continue;
        const efforts = Array.isArray(raw.supportedReasoningEfforts) ? raw.supportedReasoningEfforts.slice(0, 20).flatMap((entry: unknown) => {
          const option = asRecord(entry);
          return typeof option.reasoningEffort === 'string' && option.reasoningEffort.length > 0 && option.reasoningEffort.length <= MAX_EFFORT && !/[\0\r\n]/.test(option.reasoningEffort)
            ? [{ reasoningEffort: option.reasoningEffort, description: safeText(option.description, 500) }] : [];
        }) : [];
        const model: ModelOption = {
          id: raw.id, model: raw.model,
          displayName: safeText(raw.displayName, 200) || raw.model,
          description: safeText(raw.description, 1000),
          isDefault: raw.isDefault === true,
          defaultReasoningEffort: safeText(raw.defaultReasoningEffort, MAX_EFFORT),
          supportedReasoningEfforts: efforts,
          ...(Array.isArray(raw.serviceTiers) ? { serviceTiers: raw.serviceTiers.slice(0, 20).flatMap((entry: unknown) => {
            const tier = asRecord(entry);
            return typeof tier.id === 'string' && tier.id.length > 0 && tier.id.length <= 80 && !/[\0\r\n]/.test(tier.id)
              ? [{ id: tier.id, name: safeText(tier.name, 100), description: safeText(tier.description, 500) }] : [];
          }) } : {}),
          ...(Array.isArray(raw.inputModalities) ? { inputModalities: raw.inputModalities.filter((item: unknown) => item === 'text' || item === 'image' || item === 'audio').slice(0, 3) } : {}),
        };
        if (!seenModels.has(model.model)) { models.push(model); seenModels.add(model.model); }
      }
      const next = typeof response.nextCursor === 'string' && response.nextCursor ? response.nextCursor : null;
      if (!next) break;
      if (cursors.has(next)) throw Object.assign(new Error('Codex returned a repeated model catalog cursor'), { statusCode: 502 });
      cursors.add(next);
      cursor = next;
      if (page === MAX_MODEL_PAGES - 1) throw Object.assign(new Error('Codex model catalog exceeded the page limit'), { statusCode: 502 });
    }
    this.modelCatalog.clear();
    for (const model of models) this.modelCatalog.set(model.model, model);
    return { models };
  }

  private async validatedSelection(selection: ComposerOptions, fallback?: ThreadDetail): Promise<ComposerOptions> {
    if (selection.model !== undefined && (typeof selection.model !== 'string' || !selection.model.trim() || selection.model.length > MAX_MODEL_ID || /[\0\r\n]/.test(selection.model))) {
      throw Object.assign(new Error('model must be a valid catalog model id'), { statusCode: 400 });
    }
    if (selection.effort !== undefined && (typeof selection.effort !== 'string' || !selection.effort.trim() || selection.effort.length > MAX_EFFORT || /[\0\r\n]/.test(selection.effort))) {
      throw Object.assign(new Error('effort must be a valid reasoning effort'), { statusCode: 400 });
    }
    if (selection.serviceTierForTurn !== undefined && selection.serviceTierForTurn !== 'default' && selection.serviceTierForTurn !== 'priority') {
      throw Object.assign(new Error('serviceTierForTurn must be default or priority'), { statusCode: 400 });
    }
    const modelName = selection.model ?? fallback?.model;
    if ((selection.model !== undefined || selection.serviceTierForTurn === 'priority') && !this.modelCatalog.size) await this.listModels();
    if (selection.model !== undefined && !this.modelCatalog.has(selection.model)) {
      throw Object.assign(new Error('Selected model is not in the current Codex model catalog'), { statusCode: 400 });
    }
    if (selection.serviceTierForTurn === 'priority') {
      const model = modelName ? this.modelCatalog.get(modelName) : [...this.modelCatalog.values()].find((entry) => entry.isDefault);
      if (!model || !model.serviceTiers?.some((tier) => tier.id === 'priority')) {
        throw Object.assign(new Error('Fast mode is not available for the selected model'), { statusCode: 400 });
      }
    }
    if (selection.effort !== undefined) {
      if (!this.modelCatalog.size) await this.listModels();
      const model = (modelName ? this.modelCatalog.get(modelName) : undefined) ?? [...this.modelCatalog.values()].find((entry) => entry.isDefault);
      if (!model || !model.supportedReasoningEfforts.some((entry) => entry.reasoningEffort === selection.effort)) {
        throw Object.assign(new Error('Selected reasoning effort is not supported by the selected model'), { statusCode: 400 });
      }
    }
    if (selection.model !== undefined && selection.effort === undefined && fallback?.effort) {
      const model = this.modelCatalog.get(selection.model);
      if (model?.supportedReasoningEfforts.length && !model.supportedReasoningEfforts.some((entry) => entry.reasoningEffort === fallback.effort)) {
        throw Object.assign(new Error('The selected model does not support the thread reasoning effort; choose a supported effort.'), { statusCode: 400 });
      }
    }
    return {
      ...(selection.model !== undefined ? { model: selection.model } : {}),
      ...(selection.effort !== undefined ? { effort: selection.effort } : {}),
      ...(selection.serviceTierForTurn !== undefined ? { serviceTierForTurn: selection.serviceTierForTurn } : {}),
    };
  }

  async validateComposerSelection(selection: ComposerOptions, fallback?: ThreadDetail, hasImage = false): Promise<ComposerOptions> {
    const validated = await this.validatedSelection(selection, fallback);
    if (hasImage) {
      const modelName = validated.model ?? fallback?.model;
      // An unselected/legacy app-server may not expose model/list. Enforce
      // image capability only when the catalog is already known; explicit
      // model selection has already required a valid catalog above.
      const model = modelName ? this.modelCatalog.get(modelName) : [...this.modelCatalog.values()].find((entry) => entry.isDefault);
      if (model?.inputModalities?.length && !model.inputModalities.includes('image')) {
        throw Object.assign(new Error('The selected model does not accept image attachments'), { statusCode: 400 });
      }
    }
    return validated;
  }

  snapshotEvents(): ServerEvent[] {
    return [
      { type: 'status', status: this.getStatus() },
      ...[...this.threads.values()].map((thread) => ({ type: 'thread' as const, threadId: thread.id, thread: webThreadSnapshot(thread) })),
      ...[...this.deletedThreads].map((threadId) => ({ type: 'thread-deleted' as const, threadId })),
    ];
  }

  async connect(): Promise<ConnectionStatus> {
    if (this.status.state === 'connected') return this.getStatus();
    if (this.connecting) return this.connecting;
    this.setStatus('connecting');
    this.connecting = this.doConnect();
    try { return await this.connecting; }
    catch (error) {
      if (this.status.state !== 'disconnected') this.setStatus('error', this.safeConnectionError(error));
      throw new Error(this.status.error ?? this.safeConnectionError(error));
    } finally { this.connecting = undefined; }
  }

  async disconnect(): Promise<ConnectionStatus> {
    this.pauseQueuedMessages('Queue paused because the Codex connection was disconnected.');
    this.cancelDeltaSnapshots();
    this.connectionGeneration += 1;
    for (const thread of this.threads.values()) thread.activity = 'unknown';
    for (const [threadId, snapshot] of this.sidebarStatusSnapshots) {
      this.sidebarStatusSnapshots.set(threadId, { id: threadId, activity: 'unknown', ...(snapshot.sortAt !== undefined ? { sortAt: snapshot.sortAt } : {}) });
    }
    this.loadingThreads.clear();
    this.threadLoads.clear();
    this.hydrationNotifications.clear();
    this.threadPeers.clear();
    this.locallyStartedThreadPeers.clear();
    this.loadedWorkspaceCwds.clear();
    const peer = this.peer;
    const child = this.child;
    const shared = child?.shared === true;
    const pendingThreadIds = new Set([...this.approvals.values()].map((entry) => entry.threadId));
    this.peer = undefined;
    this.child = undefined;
    this.connectedPeer = undefined;
    peer?.close(new Error('Disconnected by user'));
    if (child) {
      child.kill('SIGTERM');
      if (!shared) {
        const force = setTimeout(() => child.kill('SIGKILL'), 1500);
        force.unref?.();
      }
    }
    this.releasePendingApprovals(shared);
    if (!shared) for (const threadId of pendingThreadIds) {
      const thread = this.threads.get(threadId);
      if (thread) this.failThread(thread, 'SSH/app-server 已断开，待处理的审批无法继续。');
    }
    this.sharedConnection = false;
    this.setStatus('disconnected');
    return this.getStatus();
  }

  async listThreads(cursor?: string): Promise<ThreadList> {
    const response = asRecord(await this.rpc().request('thread/list', {
      cursor: cursor || null, limit: 50, sortKey: 'updated_at', sortDirection: 'desc',
      // Include this Web client's own app-server sessions after a service/browser restart.
      sourceKinds: ['cli', 'vscode', 'appServer'],
    }));
    const items = Array.isArray(response.data) ? response.data : [];
    const summaries = items.map((item: unknown) => this.toSummary(asRecord(item), this.config.cwd, false)).filter((thread: ThreadSummary) => !this.deletedThreads.has(thread.id));
    return { threads: summaries, nextCursor: typeof response.nextCursor === 'string' ? response.nextCursor : null };
  }

  /** Bounded sidebar-only status reads. These never resume or hydrate writable threads. */
  async listThreadStatuses(threadIds: string[]): Promise<ThreadStatusList> {
    if (!Array.isArray(threadIds) || threadIds.length < 1 || threadIds.length > MAX_SIDEBAR_STATUS_BATCH
      || threadIds.some((id) => typeof id !== 'string')) {
      throw Object.assign(new Error(`Provide 1–${MAX_SIDEBAR_STATUS_BATCH} thread ids`), { statusCode: 400 });
    }
    const ids = [...new Set(threadIds)];
    for (const id of ids) this.assertId(id, 'thread id');
    if (this.sidebarStatusBatchActive) {
      throw Object.assign(new Error('Sidebar status refresh is already in progress'), { statusCode: 429 });
    }
    const peer = this.rpc();
    if (this.status.state !== 'connected' || this.connectedPeer !== peer || peer.isClosed) {
      throw Object.assign(new Error('Codex is not connected'), { statusCode: 503 });
    }
    const generation = this.connectionGeneration;
    this.sidebarStatusBatchActive = true;
    const snapshots: ThreadStatusSummary[] = new Array(ids.length);
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < ids.length) {
        const index = nextIndex++;
        const threadId = ids[index]!;
        try { snapshots[index] = await this.readSidebarStatus(threadId, peer, generation); }
        catch { snapshots[index] = { id: threadId, activity: 'unknown' }; }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(MAX_SIDEBAR_STATUS_CONCURRENCY, ids.length) }, worker));
      this.assertCurrentConnection(peer, generation);
      return { statuses: snapshots };
    } finally { this.sidebarStatusBatchActive = false; }
  }

  private async readSidebarStatus(threadId: string, peer: JsonRpcPeer, generation: number): Promise<ThreadStatusSummary> {
    if (this.deletedThreads.has(threadId) || this.deletingThreads.has(threadId)) return { id: threadId, activity: 'unknown' };
    this.sidebarStatusReadIds.add(threadId);
    this.sidebarStatusChangedIds.delete(threadId);
    try {
      const read = asRecord(await peer.request('thread/read', { threadId, includeTurns: false }, 4000));
      this.assertCurrentConnection(peer, generation);
      const raw = asRecord(read.thread);
      if (raw.id !== threadId || this.deletedThreads.has(threadId) || this.deletingThreads.has(threadId)
        || this.sidebarStatusChangedIds.has(threadId)) return { id: threadId, activity: 'unknown' };
      const runtime = safeText(asRecord(raw.status).type, 40);
      if (runtime === 'active') return this.saveSidebarStatus(threadId, 'running');
      const turnsResponse = asRecord(await peer.request('thread/turns/list', {
        threadId, cursor: null, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
      }, 4000));
      this.assertCurrentConnection(peer, generation);
      if (!Array.isArray(turnsResponse.data) || this.sidebarStatusChangedIds.has(threadId)
        || this.deletedThreads.has(threadId) || this.deletingThreads.has(threadId)) return { id: threadId, activity: 'unknown' };
      const turn = asRecord(turnsResponse.data[0]);
      const turnId = safeText(turn.id, 160);
      const turnState = typeof turn.status === 'string' ? turn.status : safeText(asRecord(turn.status).type, 40);
      const unconfirmedRunning = ['inProgress', 'running'].includes(turnState);
      let completed = false;
      if (!unconfirmedRunning && ['completed', 'complete'].includes(turnState) && turnId) {
        const itemsResponse = asRecord(await peer.request('thread/items/list', {
          threadId, turnId, cursor: null, limit: 5, sortDirection: 'desc',
        }, 4000));
        this.assertCurrentConnection(peer, generation);
        if (!Array.isArray(itemsResponse.data) || this.sidebarStatusChangedIds.has(threadId)
          || this.deletedThreads.has(threadId) || this.deletingThreads.has(threadId)) return { id: threadId, activity: 'unknown' };
        completed = itemsResponse.data.some((entry: unknown) => {
          const item = asRecord(asRecord(entry).item);
          const state = typeof item.status === 'string' ? item.status : safeText(asRecord(item.status).type, 40);
          return item.type === 'agentMessage' && (!state || state === 'completed' || state === 'complete');
        });
      }
      const terminal = ['completed', 'complete', 'failed', 'interrupted', 'cancelled', 'canceled'].includes(turnState);
      const activity: ThreadStatusSummary['activity'] = unconfirmedRunning ? 'unknown'
        : ['idle', 'notLoaded'].includes(runtime) && (!turnId || terminal) ? 'idle' : 'unknown';
      return this.saveSidebarStatus(threadId, activity, completed && activity === 'idle', Boolean(turnId) && terminal);
    } finally {
      this.sidebarStatusReadIds.delete(threadId);
      this.sidebarStatusChangedIds.delete(threadId);
    }
  }

  private saveSidebarStatus(threadId: string, activity: ThreadStatusSummary['activity'], completed = false, terminal = false): ThreadStatusSummary {
    const cached = this.threads.get(threadId);
    const expected = this.sidebarStatusSnapshots.get(threadId);
    const priorActivity = cached?.activity ?? expected?.activity;
    const anchors = [cached?.sortAt, expected?.sortAt].filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    let sortAt = anchors.length ? Math.max(...anchors) : undefined;
    if (priorActivity === 'running' && activity === 'idle' && terminal) {
      sortAt = Math.max(Date.now(), (sortAt ?? cached?.updatedAt ?? Date.now()) + 1);
    }
    const snapshot: SidebarStatusSnapshot = {
      id: threadId, activity,
      ...(completed ? { lastTurnStatus: 'completed' as const } : {}),
      ...(sortAt !== undefined ? { sortAt } : {}),
    };
    this.sidebarStatusSnapshots.delete(threadId);
    this.sidebarStatusSnapshots.set(threadId, snapshot);
    while (this.sidebarStatusSnapshots.size > MAX_SIDEBAR_STATUS_CACHE) this.sidebarStatusSnapshots.delete(this.sidebarStatusSnapshots.keys().next().value!);
    return { ...snapshot };
  }

  async renameThread(threadId: string, value: unknown): Promise<{ title: string }> {
    this.assertId(threadId, 'thread id');
    const title = typeof value === 'string' ? value.trim() : '';
    if (!title || title.length > MAX_THREAD_TITLE_LENGTH || /[\p{Cc}\u2028\u2029]/u.test(title)) {
      throw Object.assign(new Error(`请输入 1–${MAX_THREAD_TITLE_LENGTH} 字的单行会话名称。`), { statusCode: 400 });
    }
    this.assertThreadAvailable(threadId);
    const peer = this.rpc();
    const generation = this.connectionGeneration;
    try {
      await peer.request('thread/name/set', { threadId, name: title });
    } catch (error) {
      if (error instanceof RpcError && error.code === -32601) {
        throw Object.assign(new Error('当前 Codex 版本不支持重命名会话。'), { statusCode: 409 });
      }
      throw error;
    }
    this.assertCurrentConnection(peer, generation);
    this.assertThreadAvailable(threadId);
    this.updateThreadTitle(threadId, title);
    return { title };
  }

  private updateThreadTitle(threadId: string, title: string): void {
    const thread = this.threads.get(threadId);
    if (thread) thread.title = title;
    this.emitEvent({ type: 'thread-title', threadId, title });
  }

  /** Permanently delete only an explicitly confirmed, currently idle conversation. */
  async deleteThread(threadId: string): Promise<{ ok: true }> {
    this.assertId(threadId, 'thread id');
    this.assertThreadAvailable(threadId);
    if (this.status.state !== 'connected' || !this.peer || this.connectedPeer !== this.peer || this.peer.isClosed) {
      throw Object.assign(new Error('Codex 未连接，无法删除对话。'), { statusCode: 409 });
    }
    this.assertThreadCanDelete(threadId);
    const peer = this.peer;
    const generation = this.connectionGeneration;
    const operation = { peer, generation };
    this.deletingThreads.set(threadId, operation);
    try {
      // Never resume a thread (or take over its writer) just to check whether deletion is safe.
      const response = asRecord(await peer.request('thread/read', { threadId, includeTurns: false }));
      this.assertCurrentConnection(peer, generation);
      if (this.deletedThreads.has(threadId)) return { ok: true };
      const raw = asRecord(response.thread);
      if (raw.id !== threadId) throw Object.assign(new Error('Codex 返回的会话不匹配。'), { statusCode: 409 });
      const runtime = safeText(asRecord(raw.status).type, 40);
      const hasRunningTurn = Array.isArray(raw.turns) && raw.turns.some((turn: unknown) => {
        const value = asRecord(turn).status;
        return ['inProgress', 'running'].includes(typeof value === 'string' ? value : safeText(asRecord(value).type, 40));
      });
      if (!['idle', 'notLoaded'].includes(runtime) || hasRunningTurn || raw.ephemeral === true) {
        throw Object.assign(new Error('该对话正在运行、状态未知或尚未保存，暂时不能删除。请任务结束后重试。'), { statusCode: 409 });
      }
      // A local event may have changed the state while thread/read was pending.
      this.assertThreadCanDelete(threadId);
      try { await peer.request('thread/delete', { threadId }); }
      catch (error) {
        if (this.deletedThreads.has(threadId)) return { ok: true };
        if (error instanceof RpcError && error.code === -32601) {
          throw Object.assign(new Error('当前 Codex 版本不支持删除对话，请更新 Codex 后重试。'), { statusCode: 409 });
        }
        throw error;
      }
      this.assertCurrentConnection(peer, generation);
      this.forgetDeletedThread(threadId);
      return { ok: true };
    } finally {
      if (this.deletingThreads.get(threadId) === operation) this.deletingThreads.delete(threadId);
    }
  }

  private assertThreadCanDelete(threadId: string): void {
    const thread = this.threads.get(threadId);
    if (this.busyThreads.has(threadId) || this.loadingThreads.has(threadId) || this.pumpingThreads.has(threadId)
      || this.unresolvedSharedActivity.has(threadId) || this.queueOwners.get(threadId)?.length
      || thread?.activeTurnId || thread?.approvals.length || thread?.queuedMessages?.length
      || thread?.messages.some((message) => message.status === 'running')
      || [...this.approvals.values()].some((pending) => pending.threadId === threadId)) {
      throw Object.assign(new Error('该对话有运行中的任务、待发送消息或审批，暂时不能删除。'), { statusCode: 409 });
    }
  }

  private assertThreadAvailable(threadId: string): void {
    if (this.deletedThreads.has(threadId)) throw Object.assign(new Error('该对话已被删除。'), { statusCode: 404 });
    if (this.deletingThreads.has(threadId)) throw Object.assign(new Error('该对话正在删除，请稍后重试。'), { statusCode: 409 });
  }

  private forgetDeletedThread(threadId: string): void {
    if (this.deletedThreads.has(threadId)) return;
    this.deletedThreads.add(threadId);
    this.sidebarStatusSnapshots.delete(threadId);
    if (this.sidebarStatusReadIds.has(threadId)) this.sidebarStatusChangedIds.add(threadId);
    else this.sidebarStatusChangedIds.delete(threadId);
    while (this.deletedThreads.size > MAX_DELETED_THREADS) this.deletedThreads.delete(this.deletedThreads.values().next().value!);
    // Mark the tombstone before settling queues: their cleanup can otherwise publish an old snapshot.
    for (const item of [...(this.queueOwners.get(threadId) || [])]) this.removeQueueEntry(threadId, item, item.submissionStarted ? 'commit' : 'release');
    this.queueOwners.delete(threadId);
    this.queuePumpEligible.delete(threadId);
    for (const [id, pending] of this.approvals) {
      if (pending.threadId !== threadId) continue;
      this.approvals.delete(id);
      pending.resolve(NO_RPC_RESPONSE);
    }
    this.threads.delete(threadId);
    this.cancelDeltaSnapshot(threadId);
    this.loadedWorkspaceCwds.delete(threadId);
    this.threadPeers.delete(threadId);
    this.locallyStartedThreadPeers.delete(threadId);
    this.messageTurnIds.delete(threadId);
    this.completedAssistantItemIds.delete(threadId);
    this.unresolvedSharedActivity.delete(threadId);
    this.sharedApprovalThreadsToRefresh.delete(threadId);
    this.pendingAttachmentsByThread.delete(threadId);
    this.hydrationNotifications.delete(threadId);
    this.emitEvent({ type: 'thread-deleted', threadId });
  }

  async createThread(cwd?: string, permissionMode: PermissionMode = DEFAULT_PERMISSION_MODE, selection: ComposerOptions = {}, sideChat = false): Promise<ThreadDetail> {
    const workingDirectory = cwd ?? this.config.cwd;
    this.assertAbsolutePath(workingDirectory, 'cwd');
    if (selection.serviceTierForTurn !== undefined) throw Object.assign(new Error('serviceTierForTurn applies to a new turn, not thread/start'), { statusCode: 400 });
    const selected = await this.validatedSelection(selection);
    const response = asRecord(await this.rpc().request('thread/start', {
      cwd: workingDirectory,
      ...(sideChat ? { threadSource: SIDE_CHAT_SOURCE } : {}),
      ...(selected.model ? { model: selected.model } : {}),
      ...threadPolicy(permissionMode),
    }));
    const raw = asRecord(response.thread);
    if (typeof raw.id !== 'string') throw new Error('Codex returned an invalid thread response');
    const thread = this.emptyThread(raw, workingDirectory);
    if (sideChat) thread.sideChat = true;
    this.loadedWorkspaceCwds.set(thread.id, typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : workingDirectory);
    thread.permissionMode = permissionMode;
    thread.model = selected.model ?? (typeof response.model === 'string' ? response.model : typeof raw.model === 'string' ? raw.model : undefined);
    thread.effort = selected.effort ?? (typeof response.reasoningEffort === 'string' ? response.reasoningEffort : undefined);
    this.remember(thread);
    this.saveSidebarStatus(thread.id, thread.activity ?? 'unknown', thread.lastTurnStatus === 'completed');
    if (this.peer) {
      this.threadPeers.set(thread.id, this.peer);
      if (this.sharedConnection) this.locallyStartedThreadPeers.set(thread.id, this.peer);
    }
    this.publish(thread);
    return structuredClone(thread);
  }

  async forkThread(threadId: string, permissionMode: PermissionMode = 'on-request'): Promise<ThreadDetail> {
    this.assertId(threadId, 'thread id');
    this.assertThreadAvailable(threadId);
    const peer = this.rpc();
    const generation = this.connectionGeneration;
    const lastTurnId = await this.lastCompletedSourceTurn(threadId, peer, generation);
    if (!lastTurnId) {
      const source = asRecord(asRecord(await peer.request('thread/read', { threadId, includeTurns: false })).thread);
      this.assertCurrentConnection(peer, generation);
      this.assertThreadAvailable(threadId);
      if (source.id !== threadId || typeof source.cwd !== 'string' || !source.cwd) {
        throw new Error('Codex returned invalid source thread metadata');
      }
      // There is no completed context to copy. Start in the same project.
      return this.createThread(source.cwd, permissionMode, {}, true);
    }
    // Pin the native history to a completed turn even if another client starts
    // a new turn between the history read and the fork.
    const response = asRecord(await peer.request('thread/fork', {
      threadId, lastTurnId, threadSource: SIDE_CHAT_SOURCE, excludeTurns: true, ...threadPolicy(permissionMode),
    }));
    this.assertCurrentConnection(peer, generation);
    const raw = asRecord(response.thread);
    if (typeof raw.id !== 'string' || raw.id === threadId || (raw.forkedFromId != null && raw.forkedFromId !== threadId)) {
      throw new Error('Codex returned an invalid fork');
    }
    this.assertId(raw.id, 'fork id');
    this.assertThreadAvailable(raw.id);
    await peer.request('thread/inject_items', {
      threadId: raw.id,
      items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: SIDE_CHAT_BOUNDARY }] }],
    });
    this.assertCurrentConnection(peer, generation);
    const thread = this.emptyThread(raw, response.cwd ?? this.config.cwd);
    thread.sideChat = true;
    this.assertAbsolutePath(thread.cwd, 'cwd');
    thread.permissionMode = permissionMode;
    thread.model = response.model ?? thread.model;
    thread.effort = response.reasoningEffort ?? thread.effort;
    await this.hydrateHistory(thread, raw, peer, generation, null);
    this.assertCurrentConnection(peer, generation);
    this.assertThreadAvailable(thread.id);
    this.remember(thread);
    this.loadedWorkspaceCwds.set(thread.id, thread.cwd);
    this.threadPeers.set(thread.id, peer);
    this.saveSidebarStatus(thread.id, thread.activity ?? 'unknown', thread.lastTurnStatus === 'completed');
    this.publish(thread);
    return webThreadSnapshot(thread);
  }

  private async lastCompletedSourceTurn(threadId: string, peer: JsonRpcPeer, generation: number): Promise<string | undefined> {
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page++) {
      let value: unknown;
      try {
        value = await peer.request('thread/turns/list', { threadId, cursor, limit: 10, sortDirection: 'desc', itemsView: 'notLoaded' });
      } catch (error) {
        if (!cursor && isMissingThreadRollout(error, threadId)) return undefined;
        this.throwSafeHistoryError(error);
      }
      this.assertCurrentConnection(peer, generation);
      this.assertThreadAvailable(threadId);
      const response = asRecord(value);
      if (!Array.isArray(response.data)) throw new Error('Codex returned an invalid thread history page');
      for (const entry of response.data) {
        const turn = asRecord(entry);
        const state = typeof turn.status === 'string' ? turn.status : asRecord(turn.status).type;
        if (state !== 'completed' && state !== 'complete') continue;
        if (typeof turn.id !== 'string' || !turn.id) throw new Error('Codex returned an invalid completed turn');
        return turn.id;
      }
      cursor = typeof response.nextCursor === 'string' && response.nextCursor ? response.nextCursor : null;
      if (!cursor) return undefined;
      if (seenCursors.has(cursor)) throw new Error('Codex returned a repeated turn cursor');
      seenCursors.add(cursor);
    }
    throw new Error('Could not find a completed source turn within the history limit');
  }

  async getThread(threadId: string, requestedMode?: PermissionMode, refreshActivity = false): Promise<ThreadDetail> {
    if (refreshActivity && this.threads.has(threadId)) {
      await this.refreshThreadActivity(threadId);
      return webThreadSnapshot(this.requireThread(threadId));
    }
    const cached = this.threads.get(threadId);
    const refreshSharedSubscription = this.sharedConnection && Boolean(cached) && this.threadPeers.get(threadId) !== this.peer;
    return webThreadSnapshot(await this.loadThread(threadId, requestedMode, false, refreshSharedSubscription));
  }

  async getTurnSources(threadId: string, turnId: string, messageId: string): Promise<{ urls: string[]; truncated: boolean }> {
    this.assertId(threadId, 'thread id');
    this.assertId(turnId, 'turn id');
    this.assertId(messageId, 'message id');
    const thread = this.requireThread(threadId);
    if (!thread.messages.some((message) => message.id === messageId && message.turnId === turnId
      && message.role === 'assistant' && message.text.includes('cite'))) {
      throw Object.assign(new Error('未找到带引用的助手消息。'), { statusCode: 404 });
    }
    const peer = this.rpc();
    const generation = this.connectionGeneration;
    const urls = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_SOURCE_ITEM_PAGES; page++) {
      let value: unknown;
      try {
        value = await peer.request('thread/items/list', { threadId, turnId, cursor, limit: 100, sortDirection: 'desc' });
      } catch (error) { this.throwSafeHistoryError(error); }
      this.assertCurrentConnection(peer, generation);
      this.assertThreadAvailable(threadId);
      const result = asRecord(value);
      if (!Array.isArray(result.data)) throw new Error('Codex returned an invalid source history page');
      for (const entry of result.data) {
        const item = asRecord(asRecord(entry).item);
        if (item.type !== 'webSearch') continue;
        const action = asRecord(item.action);
        const candidates = [action.url, ...(Array.isArray(item.results) ? item.results.map((result: unknown) => asRecord(result).url) : [])];
        for (const candidate of candidates) {
          if (typeof candidate !== 'string' || candidate.length > 4096) continue;
          try {
            const url = new URL(candidate);
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
            urls.add(url.href);
            if (urls.size >= MAX_TURN_SOURCE_URLS) return { urls: [...urls], truncated: true };
          } catch { /* Ignore invalid URLs returned by the source tool. */ }
        }
      }
      const next = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
      if (!next) return { urls: [...urls], truncated: false };
      if (cursors.has(next)) throw new Error('Codex returned a repeated source history cursor');
      cursors.add(next);
      cursor = next;
    }
    return { urls: [...urls], truncated: true };
  }

  /** Recheck the latest turn without resuming a session or submitting work. */
  private async refreshThreadActivity(threadId: string): Promise<void> {
    this.assertId(threadId, 'thread id');
    const thread = this.requireThread(threadId);
    const expectedTurnId = thread.activeTurnId;
    if (!expectedTurnId || thread.readOnly) return;
    const peer = this.rpc();
    const generation = this.connectionGeneration;
    const response = asRecord(await peer.request('thread/turns/list', {
      threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
    }, 4000));
    this.assertCurrentConnection(peer, generation);
    this.assertThreadAvailable(threadId);
    // A newer notification or hydration owns the canonical state.
    if (this.threads.get(threadId) !== thread || thread.activeTurnId !== expectedTurnId) return;
    if (!Array.isArray(response.data)) throw new Error('Codex returned an invalid turn state');
    const turn = asRecord(response.data[0]);
    if (typeof turn.id !== 'string' || !turn.id) return;
    const state = typeof turn.status === 'string' ? turn.status : safeText(asRecord(turn.status).type, 40);
    if (turn.id === expectedTurnId && ['completed', 'complete', 'interrupted', 'failed', 'cancelled'].includes(state)) {
      this.applyNotification('turn/completed', { threadId, turn });
    } else if (['inProgress', 'running'].includes(state) && !this.completedTurns.has(turnKey(threadId, turn.id))) {
      this.applyNotification('turn/started', { threadId, turn });
    }
  }

  /** A bounded snapshot read that never resumes, subscribes, caches, publishes, or pumps a thread. */
  async getThreadPreview(threadId: string): Promise<ThreadDetail> {
    this.assertId(threadId, 'thread id');
    this.assertThreadAvailable(threadId);
    if (this.status.state !== 'connected' || !this.peer || this.connectedPeer !== this.peer || this.peer.isClosed) {
      throw Object.assign(new Error('Codex 未连接，无法读取只读会话预览。'), { statusCode: 409 });
    }
    const cached = this.threads.get(threadId);
    const peer = this.peer;
    if (cached && this.threadPeers.get(threadId) === peer) return { ...webThreadSnapshot(cached), readOnly: true };
    if (this.activeThreadPreviews >= 4) throw Object.assign(new Error('只读会话预览请求过多，请稍后重试。'), { statusCode: 429 });
    this.activeThreadPreviews += 1;
    const generation = this.connectionGeneration;
    try {
      let response: AnyRecord;
      try { response = asRecord(await peer.request('thread/read', { threadId })); }
      catch (error) {
        if (isMissingThreadRollout(error, threadId)) throw Object.assign(new Error('该会话尚无可读取的只读快照。'), { statusCode: 404 });
        throw error;
      }
      this.assertCurrentConnection(peer, generation);
      const raw = asRecord(response.thread);
      if (raw.id !== threadId) throw Object.assign(new Error('Codex 返回的会话不匹配。'), { statusCode: 502 });
      if (typeof raw.cwd !== 'string' || !raw.cwd) throw Object.assign(new Error('该会话没有可信的工作目录。'), { statusCode: 409 });
      this.assertAbsolutePath(raw.cwd, 'cwd');
      const thread = this.emptyThread(raw, raw.cwd);
      thread.readOnly = true;
      if (typeof response.model === 'string') thread.model = response.model;
      if (typeof response.reasoningEffort === 'string') thread.effort = response.reasoningEffort;
      await this.hydrateHistory(thread, raw, peer, generation, null, true);
      this.assertCurrentConnection(peer, generation);
      this.assertThreadAvailable(threadId);
      return webThreadSnapshot(thread);
    } finally { this.activeThreadPreviews -= 1; }
  }

  private async loadThread(threadId: string, requestedMode: PermissionMode | undefined, fromSend: boolean, forceRefresh = false): Promise<ThreadDetail> {
    this.assertId(threadId, 'thread id');
    this.assertThreadAvailable(threadId);
    const cached = this.threads.get(threadId);
    const generation = this.connectionGeneration;
    const inFlight = this.threadLoads.get(threadId);
    // Internal subscription refreshes and public history reads can overlap.
    // Join the current epoch's read before taking the cached active-thread
    // shortcut, so callers wait for the full hydration result.
    if (!fromSend && inFlight?.generation === generation) {
      if (this.busyThreads.has(threadId)) throw Object.assign(new Error('This thread is already being submitted'), { statusCode: 409 });
      return structuredClone(await inFlight.promise);
    }
    if (!forceRefresh && cached && !cached.readOnly && (cached.activeTurnId || cached.approvals.length || (cached.queuedMessages?.length ?? 0) > 0)) return structuredClone(cached);
    if (!fromSend && this.busyThreads.has(threadId)) throw Object.assign(new Error('This thread is already being submitted'), { statusCode: 409 });
    if (fromSend && this.loadingThreads.has(threadId)) throw Object.assign(new Error('This thread is already being loaded or submitted'), { statusCode: 409 });
    // History reads must not silently rewrite a known thread mode. The mode
    // query only selects policy for a thread not yet cached in this bridge.
    const permissionMode = cached?.permissionMode ?? requestedMode ?? DEFAULT_PERMISSION_MODE;
    const peer = this.rpc();
    let resolveLoad!: (thread: ThreadDetail) => void;
    let rejectLoad!: (error: unknown) => void;
    const promise = new Promise<ThreadDetail>((resolve, reject) => { resolveLoad = resolve; rejectLoad = reject; });
    const load: ThreadLoad = { generation, promise };
    this.threadLoads.set(threadId, load);
    this.loadingThreads.add(threadId);
    this.hydrationNotifications.set(threadId, { events: [], snapshots: new Map(), bytes: 0, overflow: false });
    void this.performThreadLoad(threadId, cached, permissionMode, fromSend, generation, peer, load).then(resolveLoad, rejectLoad);
    return structuredClone(await load.promise);
  }

  private async performThreadLoad(threadId: string, cached: ThreadDetail | undefined, permissionMode: PermissionMode, fromSend: boolean, generation: number, peer: JsonRpcPeer, load: ThreadLoad): Promise<ThreadDetail> {
    let loaded = false;
    try {
    let response: AnyRecord;
    let readOnly = false;
    let metadataOnly = false;
    try {
      response = asRecord(await peer.request('thread/resume', {
        threadId, ...(peer === this.peer && this.sharedConnection ? {} : threadPolicy(permissionMode)), excludeTurns: true,
      }));
      this.assertCurrentConnection(peer, generation);
    } catch (error) {
      const mayReadUnmaterializedLocalThread = this.sharedConnection
        && peer === this.peer
        && this.locallyStartedThreadPeers.get(threadId) === peer
        && this.threadPeers.get(threadId) === peer
        && cached !== undefined
        && !cached.readOnly
        && cached.messages.length === 0
        && !cached.activeTurnId
        && cached.approvals.length === 0;
      if (isMissingThreadRollout(error, threadId) && mayReadUnmaterializedLocalThread) {
        response = asRecord(await peer.request('thread/read', { threadId }));
        this.assertCurrentConnection(peer, generation);
        const metadata = asRecord(response.thread);
        if (metadata.id !== threadId) throw new Error('Codex returned the wrong thread');
        if (safeText(asRecord(metadata.status).type, 40) !== 'idle') {
          this.locallyStartedThreadPeers.delete(threadId);
          throw Object.assign(new Error('The newly created shared thread is no longer idle; refresh and try again'), { statusCode: 409 });
        }
        metadataOnly = true;
      } else if (isThreadWriterConflict(error, threadId)) {
        if (fromSend) throw threadWriterConflictHttpError();
        readOnly = true;
        response = asRecord(await peer.request('thread/read', { threadId }));
        this.assertCurrentConnection(peer, generation);
      } else throw error;
    }
    const raw = asRecord(response.thread);
    this.assertThreadAvailable(threadId);
    if (raw.id !== threadId) throw new Error('Codex returned the wrong thread');
    const thread = this.emptyThread(raw, this.config.cwd, false);
    if (readOnly) thread.readOnly = true;
    thread.permissionMode = permissionMode;
    thread.model = typeof response.model === 'string' ? response.model : thread.model;
    thread.effort = typeof response.reasoningEffort === 'string' ? response.reasoningEffort : thread.effort;
    if (metadataOnly) {
      // thread/read is not a subscription. This path is safe only because this
      // exact peer received thread/start on this connection and retains its
      // subscription; metadata merely confirms it is still an empty idle thread.
      thread.model = typeof response.model === 'string' ? response.model : cached?.model ?? thread.model;
      thread.effort = typeof response.reasoningEffort === 'string' ? response.reasoningEffort : cached?.effort ?? thread.effort;
    } else await this.hydrateHistory(thread, raw, peer, generation, cached?.activeTurnId ?? null);
    this.assertCurrentConnection(peer, generation);
    this.assertThreadAvailable(threadId);
    if (this.sharedConnection && !readOnly && safeText(asRecord(raw.status).type, 40) === 'active' && !thread.activeTurnId) this.unresolvedSharedActivity.add(threadId);
    else this.unresolvedSharedActivity.delete(threadId);
    this.mergeCachedMessages(thread, cached);
    const queued = this.queueOwners.get(threadId);
    if (queued?.length) thread.queuedMessages = queued.map((entry) => this.publicQueued(entry));
    if (readOnly) this.queuePumpEligible.delete(threadId);
    // A different requested mode is a display/policy hint for an uncached
    // history read, never authority to rewrite a canonical mode established
    // while this hydration was in flight.
    thread.permissionMode = this.threads.get(threadId)?.permissionMode ?? permissionMode;
    this.remember(thread);
    this.saveSidebarStatus(thread.id, thread.activity ?? 'unknown', thread.lastTurnStatus === 'completed');
    if (this.replayHydrationNotifications(thread, threadId)) thread.error = 'Some live updates arrived while history was loading; refresh this thread to verify the latest output.';
    this.mergePendingApprovals(thread);
    if (metadataOnly && (thread.activeTurnId || thread.approvals.length || thread.messages.some((message) => message.status === 'running'))) {
      throw Object.assign(new Error('The newly created shared thread changed while it was being checked; refresh and try again'), { statusCode: 409 });
    }
    if (readOnly) this.threadPeers.delete(threadId);
    else this.threadPeers.set(threadId, peer);
    if (!metadataOnly) this.locallyStartedThreadPeers.delete(threadId);
    if (readOnly || thread.activeTurnId || this.unresolvedSharedActivity.has(threadId)) this.queuePumpEligible.delete(threadId);
    else if (this.queueOwners.get(threadId)?.length) this.queuePumpEligible.add(threadId);
    this.publish(thread);
    if (typeof raw.cwd === 'string' && raw.cwd) this.loadedWorkspaceCwds.set(threadId, raw.cwd);
    loaded = true;
    return structuredClone(thread);
    } finally {
      if (this.threadLoads.get(threadId) === load) {
        this.threadLoads.delete(threadId);
        if (this.connectionGeneration === generation) {
          this.loadingThreads.delete(threadId);
          this.hydrationNotifications.delete(threadId);
          if (loaded && this.queuePumpEligible.has(threadId)) this.scheduleQueuePump(threadId);
        }
      }
    }
  }

  async sendMessage(threadId: string, text: string, requestedMode?: PermissionMode, attachments: StagedAttachment[] = [], selection: ComposerOptions = {}, queueControl?: QueueSubmissionControl): Promise<{ turnId: string }> {
    this.assertId(threadId, 'thread id');
    this.assertThreadAvailable(threadId);
    const trimmed = text.trim();
    if ((!trimmed && !attachments.length) || trimmed.length > 40_000) throw Object.assign(new Error('Message must contain 1–40000 characters or an attachment'), { statusCode: 400 });
    this.assertSelectionShape(selection);
    if (this.busyThreads.has(threadId) || this.loadingThreads.has(threadId)) throw Object.assign(new Error('This thread is already being loaded or submitted'), { statusCode: 409 });
    if (!queueControl && this.queueOwners.get(threadId)?.length) throw Object.assign(new Error('Messages already in the thread queue must be sent first'), { statusCode: 409 });
    const generation = this.connectionGeneration;
    const peer = this.rpc();
    this.busyThreads.add(threadId);
    try {
      // An explicit model can be rejected from the catalog before a cold
      // thread needs to be resumed. Effort-only choices require the thread's
      // selected model, so validate those after loading the thread metadata.
      if (selection.model !== undefined) await this.validatedSelection({ model: selection.model });
      this.assertCurrentConnection(peer, generation);
      let thread = this.threads.get(threadId);
      if (this.unresolvedSharedActivity.has(threadId)) throw Object.assign(new Error('The shared Codex thread has an active turn whose id is not yet known; refresh and try again'), { statusCode: 409 });
      if (this.sharedConnection) {
        await this.loadThread(threadId, requestedMode, true, true);
        thread = this.requireThread(threadId);
      } else if (!thread || thread.readOnly) {
        await this.loadThread(threadId, requestedMode, true);
        thread = this.requireThread(threadId);
      }
      this.assertCurrentConnection(peer, generation);
      if (this.unresolvedSharedActivity.has(threadId)) throw Object.assign(new Error('The shared Codex thread has an active turn whose id is not yet known; refresh and try again'), { statusCode: 409 });
      this.assertThreadWritable(thread);
      if (thread.activeTurnId || thread.approvals.length) throw Object.assign(new Error('This thread has an active turn or pending approval'), { statusCode: 409 });
      const permissionMode = requestedMode ?? thread.permissionMode ?? DEFAULT_PERMISSION_MODE;
      const selected = await this.validateComposerSelection(selection, thread, attachments.some((attachment) => attachment.kind === 'image'));
      this.assertCurrentConnection(peer, generation);
      thread = this.requireThread(threadId);
      if (this.unresolvedSharedActivity.has(threadId)) throw Object.assign(new Error('The shared Codex thread has an active turn whose id is not yet known; refresh and try again'), { statusCode: 409 });
      this.assertThreadWritable(thread);
      if (thread.activeTurnId || thread.approvals.length) throw Object.assign(new Error('This thread has an active turn or pending approval'), { statusCode: 409 });
      const effectiveModel = selected.model ?? thread.model;
      const supportsEffort = !effectiveModel || this.modelCatalog.get(effectiveModel)?.supportedReasoningEfforts.length !== 0;
      const effectiveEffort = supportsEffort ? selected.effort ?? thread.effort : undefined;
      thread.error = undefined;
      const uploaded = attachments.map(({ id, name, size, mimeType, kind }) => ({ id, name, size, mimeType, kind }));
      const submittedMessage: ChatMessage = { id: `pending-user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, role: 'user', text: trimmed, status: 'completed', ...(uploaded.length ? { attachments: uploaded } : {}) };
      this.pendingAttachmentsByThread.set(threadId, { id: submittedMessage.id, text: trimmed, attachments: uploaded });
      thread.messages.push(submittedMessage);
      thread.preview = clip(trimmed || uploaded.map((attachment) => attachment.name).join(', '), 240);
      thread.updatedAt = Date.now();
      this.publish(thread);
      let response: AnyRecord;
      let remoteDirectory: string | undefined;
      let turnStartSubmitted = false;
      try {
        const input: AnyRecord[] = [];
        if (trimmed) input.push({ type: 'text', text: trimmed, text_elements: [] });
        if (attachments.length) {
          remoteDirectory = `/tmp/mac-chat-attachments-${randomBytes(24).toString('hex')}`;
          await this.stageAttachments(remoteDirectory, attachments, peer);
          this.assertCurrentConnection(peer, generation);
          for (const attachment of attachments) {
            const remotePath = `${remoteDirectory}/${attachment.id}`;
            const marker = this.attachmentMarker({ id: attachment.id, name: attachment.name, size: attachment.size, mimeType: attachment.mimeType, kind: attachment.kind, path: remotePath });
            if (attachment.kind === 'image') {
              input.push({ type: 'localImage', path: remotePath });
              input.push({ type: 'text', text: `Attached image: ${JSON.stringify(attachment.name)}. The file is available at ${remotePath}.\n${marker}`, text_elements: [] });
            } else {
              input.push({ type: 'text', text: `Attached file: ${JSON.stringify(attachment.name)}. Read it from ${remotePath}.\n${marker}`, text_elements: [] });
            }
          }
        }
        this.assertCurrentConnection(peer, generation);
        this.assertThreadAvailable(threadId);
        if (queueControl && !queueControl.canSubmit()) throw Object.assign(new Error('Queue owner session ended before submission'), { statusCode: 401 });
        queueControl?.onSubmit();
        turnStartSubmitted = true;
        this.locallyStartedThreadPeers.delete(threadId);
        response = asRecord(await peer.request('turn/start', {
          threadId,
          input,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effectiveEffort ? { effort: effectiveEffort } : {}),
          ...(selected.serviceTierForTurn ? { serviceTierForTurn: selected.serviceTierForTurn } : {}),
          ...turnPolicy(permissionMode),
        }));
      } catch (error) {
        this.pendingAttachmentsByThread.delete(threadId);
        // If turn/start timed out or the connection dropped, Codex may already
        // have accepted it. Preserve the files in that ambiguous case.
        if (remoteDirectory && (!turnStartSubmitted || error instanceof RpcError)) await this.removeRemoteDirectory(remoteDirectory, peer);
        thread.messages = thread.messages.filter((message) => message.id !== submittedMessage.id);
        thread.error = this.safeQueueError(error);
        this.publish(thread);
        throw error;
      }
      const turn = asRecord(response.turn);
      if (typeof turn.id !== 'string') throw new Error('Codex returned an invalid turn response');
      thread.permissionMode = permissionMode;
      if (selected.model !== undefined) thread.model = selected.model;
      if (selected.effort !== undefined || !supportsEffort) thread.effort = effectiveEffort;
      if (!this.completedTurns.has(turnKey(threadId, turn.id))) {
        thread.activeTurnId = turn.id;
        thread.lastTurnStatus = undefined;
      }
      if (thread.messages.some((message) => message.id === submittedMessage.id)) {
        const previousId = submittedMessage.id;
        submittedMessage.id = `pending-user-${turn.id}`;
        const pending = this.pendingAttachmentsByThread.get(threadId);
        if (pending?.id === previousId) pending.id = submittedMessage.id;
      }
      this.trackMessageTurn(threadId, submittedMessage.id, turn.id);
      this.trimMessages(thread);
      this.publish(thread);
      return { turnId: turn.id };
    } finally {
      this.busyThreads.delete(threadId);
      const thread = this.threads.get(threadId);
      if (thread && !thread.activeTurnId && !thread.approvals.length && !this.unresolvedSharedActivity.has(threadId) && this.queueOwners.has(threadId)) this.queuePumpEligible.add(threadId);
      if (this.queuePumpEligible.has(threadId)) this.scheduleQueuePump(threadId);
    }
  }

  enqueueMessage(threadId: string, text: string, input: QueuedInput, attachments: StagedAttachment[] = []): QueuedMessage {
    this.assertId(threadId, 'thread id');
    this.assertThreadAvailable(threadId);
    const trimmed = text.trim();
    if ((!trimmed && !attachments.length) || trimmed.length > 40_000) throw Object.assign(new Error('Message must contain 1–40000 characters or an attachment'), { statusCode: 400 });
    const thread = this.threads.get(threadId);
    if (!thread) throw Object.assign(new Error('Thread must be loaded before queueing'), { statusCode: 409 });
    this.assertThreadWritable(thread);
    const entries = this.queueOwners.get(threadId) ?? [];
    if (entries.length >= MAX_QUEUED_MESSAGES) throw Object.assign(new Error('This thread queue is full (maximum 10 messages)'), { statusCode: 429 });
    if (entries.reduce((sum, entry) => sum + entry.text.length, 0) + trimmed.length > MAX_QUEUED_TEXT_CHARS) {
      throw Object.assign(new Error('This thread queue reached its 80000-character display limit'), { statusCode: 413 });
    }
    const selected = { ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}), ...(input.serviceTierForTurn ? { serviceTierForTurn: input.serviceTierForTurn } : {}) };
    const item: BridgeQueueEntry = {
      id: randomBytes(18).toString('base64url'), text: trimmed, mode: input.mode,
      ...selected, status: 'queued', createdAt: Date.now(), owner: input.owner, stagedAttachments: structuredClone(attachments), retryable: false, cancelRequested: false, submissionStarted: false,
      ...(attachments.length ? { attachments: attachments.map(({ id, name, size, mimeType, kind }) => ({ id, name, size, mimeType, kind })) } : {}),
    };
    entries.push(item);
    this.queueOwners.set(threadId, entries);
    try { this.syncQueue(thread); }
    catch (error) {
      entries.pop();
      if (!entries.length) this.queueOwners.delete(threadId);
      thread.queuedMessages = entries.map((entry) => this.publicQueued(entry));
      throw error;
    }
    if (!thread.activeTurnId && !thread.approvals.length && !this.busyThreads.has(threadId)) this.queuePumpEligible.add(threadId);
    this.scheduleQueuePump(threadId);
    return this.publicQueued(item);
  }

  async editQueuedMessage(threadId: string, queueId: string, text: string, owner: string): Promise<QueuedMessage> {
    const item = this.findQueueEntry(threadId, queueId);
    if (item.owner !== owner) throw Object.assign(new Error('Queue item not found'), { statusCode: 404 });
    this.assertThreadWritable(this.requireThread(threadId));
    if (item.status === 'failed' && !item.retryable) {
      throw Object.assign(new Error('Delivery may have been accepted; inspect the Codex thread before changing or resubmitting this message.'), { statusCode: 409 });
    }
    const trimmed = text.trim();
    if ((!trimmed && !item.stagedAttachments.length) || trimmed.length > 40_000) throw Object.assign(new Error('Message must contain 1–40000 characters or an attachment'), { statusCode: 400 });
    if (item.status === 'sending' || this.busyThreads.has(threadId)) throw Object.assign(new Error('A queue item being sent cannot be edited'), { statusCode: 409 });
    const otherText = (this.queueOwners.get(threadId) ?? []).filter((entry) => entry !== item).reduce((sum, entry) => sum + entry.text.length, 0);
    if (otherText + trimmed.length > MAX_QUEUED_TEXT_CHARS) throw Object.assign(new Error('This thread queue reached its 80000-character display limit'), { statusCode: 413 });
    item.text = trimmed;
    item.status = 'queued';
    item.error = undefined;
    item.retryable = false;
    this.syncQueue(this.requireThread(threadId));
    const thread = this.requireThread(threadId);
    if (!thread.activeTurnId && !thread.approvals.length) this.queuePumpEligible.add(threadId);
    this.scheduleQueuePump(threadId);
    return this.publicQueued(item);
  }

  retryQueuedMessage(threadId: string, queueId: string, owner: string): QueuedMessage {
    const item = this.findQueueEntry(threadId, queueId);
    if (item.owner !== owner) throw Object.assign(new Error('Queue item not found'), { statusCode: 404 });
    this.assertThreadWritable(this.requireThread(threadId));
    if (this.queueOwners.get(threadId)?.[0] !== item || item.status !== 'failed' || !item.retryable) {
      throw Object.assign(new Error('Delivery may have been accepted; inspect the Codex thread before manually resubmitting this message.'), { statusCode: 409 });
    }
    item.status = 'queued'; item.error = undefined; item.retryable = false; item.cancelRequested = false;
    const thread = this.requireThread(threadId);
    this.syncQueue(thread);
    if (!thread.activeTurnId && !thread.approvals.length) this.queuePumpEligible.add(threadId);
    this.scheduleQueuePump(threadId);
    return this.publicQueued(item);
  }

  cancelQueuedMessage(threadId: string, queueId: string, owner: string): { ok: true } {
    const item = this.findQueueEntry(threadId, queueId);
    if (item.owner !== owner) throw Object.assign(new Error('Queue item not found'), { statusCode: 404 });
    this.assertThreadWritable(this.requireThread(threadId));
    if (item.status === 'sending') {
      if (item.submissionStarted) throw Object.assign(new Error('This queue item may already have been submitted'), { statusCode: 409 });
      item.cancelRequested = true;
      return { ok: true };
    }
    this.removeQueueEntry(threadId, item, 'release');
    const thread = this.requireThread(threadId);
    if (!thread.activeTurnId && !thread.approvals.length && !this.busyThreads.has(threadId)) this.queuePumpEligible.add(threadId);
    this.scheduleQueuePump(threadId);
    return { ok: true };
  }

  cancelQueuedMessagesByOwner(owner: string): void {
    for (const [threadId, entries] of this.queueOwners) {
      for (const item of [...entries]) {
        if (item.owner !== owner) continue;
        if (item.status === 'sending') { item.cancelRequested = true; continue; }
        this.removeQueueEntry(threadId, item, 'release');
      }
    }
  }

  async steerQueuedMessage(threadId: string, queueId: string, expectedTurnId: string, owner: string): Promise<{ turnId: string }> {
    this.assertId(threadId, 'thread id'); this.assertId(expectedTurnId, 'turn id');
    const item = this.findQueueEntry(threadId, queueId);
    if (item.owner !== owner) throw Object.assign(new Error('Queue item not found'), { statusCode: 404 });
    if (item.status !== 'queued') throw Object.assign(new Error('Only a queued message can be steered'), { statusCode: 409 });
    const thread = this.requireThread(threadId);
    this.assertThreadWritable(thread);
    if (this.queueOwners.get(threadId)?.[0] !== item) throw Object.assign(new Error('Only the first queued message can be steered'), { statusCode: 409 });
    if (thread.activeTurnId !== expectedTurnId || this.busyThreads.has(threadId)) throw Object.assign(new Error('The active turn changed; refresh and try again'), { statusCode: 409 });
    // Steering adds input to the current turn; queued model/effort preferences
    // apply only if the entry starts a new turn. Do not send them to turn/steer.
    if (item.mode !== (thread.permissionMode ?? DEFAULT_PERMISSION_MODE)) {
      throw Object.assign(new Error('队列消息的授权模式与当前任务不同，请使用相同授权模式引导，或等待下一轮发送。'), { statusCode: 409 });
    }
    this.busyThreads.add(threadId);
    const submitted: { value: boolean } = { value: false };
    item.status = 'sending'; item.error = undefined; this.syncQueue(thread);
    let remoteDirectory: string | undefined;
    const optimisticId = `pending-user-${randomBytes(18).toString('base64url')}`;
    const optimistic: ChatMessage = { id: optimisticId, role: 'user', text: item.text, status: 'completed', ...(item.attachments?.length ? { attachments: item.attachments } : {}) };
    thread.messages.push(optimistic);
    this.pendingAttachmentsByThread.set(threadId, { id: optimisticId, text: item.text, attachments: item.attachments ?? [] });
    this.publish(thread);
    try {
      let input: AnyRecord[];
      try { input = await this.makeRpcInput(item.text, item.stagedAttachments, (value) => { remoteDirectory = value; }); }
      catch (error) {
        if (remoteDirectory) await this.removeRemoteDirectory(remoteDirectory);
        throw error;
      }
      if (item.cancelRequested) throw Object.assign(new Error('Queue owner session ended before submission'), { statusCode: 401 });
      submitted.value = true;
      item.submissionStarted = true;
      const response = asRecord(await this.rpc().request('turn/steer', { threadId, input, expectedTurnId, clientUserMessageId: optimisticId }));
      const turnId = typeof response.turnId === 'string' && response.turnId ? response.turnId : '';
      if (!turnId) throw Object.assign(new Error('Codex returned an invalid turn/steer response'), { statusCode: 502 });
      this.removeQueueEntry(threadId, item, 'commit');
      this.publish(thread);
      return { turnId };
    } catch (error) {
      if (item.cancelRequested) {
        // A logged-out owner cannot recover this queue entry. If Codex
        // explicitly rejected the request, release its attachment IDs; if
        // delivery is ambiguous, consume the local IDs and never retry.
        this.removeQueueEntry(threadId, item, submitted.value && !(error instanceof RpcError) ? 'commit' : 'release');
        thread.messages = thread.messages.filter((message) => message.id !== optimisticId);
        if (this.pendingAttachmentsByThread.get(threadId)?.id === optimisticId) this.pendingAttachmentsByThread.delete(threadId);
        if (remoteDirectory && (!submitted.value || error instanceof RpcError)) await this.removeRemoteDirectory(remoteDirectory);
        throw error;
      }
      item.status = 'failed'; item.error = this.safeQueueError(this.turnActionError(error, '引导'));
      item.retryable = error instanceof RpcError || (Number((error as { statusCode?: unknown } | null)?.statusCode) >= 400 && Number((error as { statusCode?: unknown } | null)?.statusCode) < 500);
      this.pendingAttachmentsByThread.delete(threadId);
      thread.messages = thread.messages.filter((message) => message.id !== optimisticId);
      // If steering may have reached Codex, leave staged files intact; never retry automatically.
      if (remoteDirectory && (!submitted.value || error instanceof RpcError)) await this.removeRemoteDirectory(remoteDirectory);
      this.syncQueue(thread);
      throw this.turnActionError(error, '引导');
    } finally { this.busyThreads.delete(threadId); }
  }

  private scheduleQueuePump(threadId: string): void {
    queueMicrotask(() => {
      void this.pumpQueue(threadId).catch(() => {
        const thread = this.threads.get(threadId);
        const item = this.queueOwners.get(threadId)?.[0];
        if (!thread || !item || item.status === 'sending') return;
        item.status = 'failed';
        item.error = 'Unable to process the queue; no automatic retry was attempted.';
        try { this.syncQueue(thread); } catch { /* Preserve the bounded thread snapshot if publication fails. */ }
      });
    });
  }

  private async pumpQueue(threadId: string): Promise<void> {
    if (this.pumpingThreads.has(threadId) || this.busyThreads.has(threadId)) return;
    const thread = this.threads.get(threadId);
    if (!thread || thread.readOnly || thread.activeTurnId || thread.approvals.length || this.unresolvedSharedActivity.has(threadId)) return;
    if (!this.peer || this.status.state !== 'connected' || this.connectedPeer !== this.peer || this.loadingThreads.has(threadId)) return;
    if (this.sharedConnection && this.threadPeers.get(threadId) !== this.peer) return;
    const entries = this.queueOwners.get(threadId);
    const item = entries?.[0];
    if (!item || item.status !== 'queued' || !this.queuePumpEligible.has(threadId)) return;
    this.queuePumpEligible.delete(threadId);
    this.pumpingThreads.add(threadId);
    item.status = 'sending'; item.error = undefined; this.syncQueue(thread);
    const hasAttachments = item.stagedAttachments.length > 0;
    if (hasAttachments && this.queueAttachmentGate && !this.queueAttachmentGate.acquire()) {
      item.status = 'queued';
      this.queuePumpEligible.add(threadId);
      this.syncQueue(thread);
      this.pumpingThreads.delete(threadId);
      return;
    }
    try {
      const result = await this.sendMessage(threadId, item.text, item.mode, item.stagedAttachments, { model: item.model, effort: item.effort, serviceTierForTurn: item.serviceTierForTurn }, {
        canSubmit: () => !item.cancelRequested,
        onSubmit: () => { item.submissionStarted = true; },
      });
      item.status = 'sending';
      this.removeQueueEntry(threadId, item, 'commit');
      // A completed notification can precede the turn/start response; otherwise the active id blocks further pumping.
      if (this.threads.get(threadId)?.activeTurnId !== result.turnId && this.completedTurns.has(turnKey(threadId, result.turnId))) this.scheduleQueuePump(threadId);
    } catch (error) {
      const latestThread = this.threads.get(threadId);
      if (item.cancelRequested && !item.submissionStarted && (item.status as QueuedMessage['status']) !== 'failed') this.removeQueueEntry(threadId, item, 'release');
      else if (item.cancelRequested && !item.submissionStarted) { if (latestThread) this.syncQueue(latestThread); }
      else if (item.cancelRequested) this.removeQueueEntry(threadId, item, item.submissionStarted && !(error instanceof RpcError) ? 'commit' : 'release');
      else if (Number((error as { statusCode?: unknown } | null)?.statusCode) === 409 && latestThread && (latestThread.activeTurnId || latestThread.approvals.length || this.unresolvedSharedActivity.has(threadId))) {
        item.status = 'queued'; item.error = undefined; this.queuePumpEligible.delete(threadId); this.syncQueue(latestThread);
      }
      else {
        item.status = 'failed'; item.error = this.safeQueueError(error);
        item.retryable = error instanceof RpcError || (Number((error as { statusCode?: unknown } | null)?.statusCode) >= 400 && Number((error as { statusCode?: unknown } | null)?.statusCode) < 500);
        if (latestThread) this.syncQueue(latestThread);
      }
    } finally {
      if (hasAttachments) this.queueAttachmentGate?.release();
      this.pumpingThreads.delete(threadId);
      if (this.queuePumpEligible.has(threadId)) this.scheduleQueuePump(threadId);
    }
  }

  private makeRpcInput(text: string, attachments: StagedAttachment[], setDirectory: (path: string) => void): Promise<AnyRecord[]> {
    return (async () => {
      const input: AnyRecord[] = [];
      if (text.trim()) input.push({ type: 'text', text: text.trim(), text_elements: [] });
      if (!attachments.length) return input;
      const directory = `/tmp/mac-chat-attachments-${randomBytes(24).toString('hex')}`;
      setDirectory(directory);
      await this.stageAttachments(directory, attachments);
      for (const attachment of attachments) {
        const remotePath = `${directory}/${attachment.id}`;
        const marker = this.attachmentMarker({ id: attachment.id, name: attachment.name, size: attachment.size, mimeType: attachment.mimeType, kind: attachment.kind, path: remotePath });
        if (attachment.kind === 'image') {
          input.push({ type: 'localImage', path: remotePath });
          input.push({ type: 'text', text: `Attached image: ${JSON.stringify(attachment.name)}. The file is available at ${remotePath}.\n${marker}`, text_elements: [] });
        } else input.push({ type: 'text', text: `Attached file: ${JSON.stringify(attachment.name)}. Read it from ${remotePath}.\n${marker}`, text_elements: [] });
      }
      return input;
    })();
  }

  private publicQueued(item: BridgeQueueEntry): QueuedMessage {
    return structuredClone({
      id: item.id,
      text: item.text,
      ...(item.attachments?.length ? { attachments: item.attachments } : {}),
      mode: item.mode,
      ...(item.model !== undefined ? { model: item.model } : {}),
      ...(item.effort !== undefined ? { effort: item.effort } : {}),
      ...(item.serviceTierForTurn !== undefined ? { serviceTierForTurn: item.serviceTierForTurn } : {}),
      status: item.status,
      ...(item.error !== undefined ? { error: item.error } : {}),
      ...(item.status === 'failed' ? { retryable: item.retryable === true } : {}),
      createdAt: item.createdAt,
    });
  }

  private pauseQueuedMessages(reason: string): void {
    for (const [threadId, entries] of this.queueOwners) {
      for (const entry of entries) {
        if (entry.status === 'sending') {
          if (!entry.submissionStarted) entry.cancelRequested = true;
          entry.status = 'failed';
          entry.error = entry.submissionStarted
            ? 'Connection lost after submission; inspect the Codex thread before retrying.'
            : reason;
          entry.retryable = !entry.submissionStarted;
        } else if (entry.status === 'queued') {
          entry.status = 'failed';
          entry.error = reason;
          entry.retryable = true;
        }
      }
      this.queuePumpEligible.delete(threadId);
      const thread = this.threads.get(threadId);
      if (thread) this.syncQueue(thread);
    }
  }

  private syncQueue(thread: ThreadDetail): void {
    const entries = this.queueOwners.get(thread.id) ?? [];
    thread.queuedMessages = entries.map((entry) => this.publicQueued(entry));
    if (!entries.length) this.queueOwners.delete(thread.id);
    this.publish(thread);
  }

  private removeQueueEntry(threadId: string, item: BridgeQueueEntry, outcome: 'commit' | 'release'): void {
    const entries = this.queueOwners.get(threadId) ?? [];
    const index = entries.indexOf(item);
    if (index >= 0) entries.splice(index, 1);
    const thread = this.threads.get(threadId);
    if (thread) this.syncQueue(thread);
    this.emit('queue-settled', { owner: item.owner, attachmentIds: item.stagedAttachments.map((attachment) => attachment.id), outcome });
  }

  private findQueueEntry(threadId: string, queueId: string): BridgeQueueEntry {
    this.assertId(threadId, 'thread id'); this.assertId(queueId, 'queue id');
    const item = this.queueOwners.get(threadId)?.find((entry) => entry.id === queueId);
    if (!item) throw Object.assign(new Error('Queue item not found'), { statusCode: 404 });
    return item;
  }

  private requireThread(threadId: string): ThreadDetail {
    this.assertThreadAvailable(threadId);
    const thread = this.threads.get(threadId);
    if (!thread) throw Object.assign(new Error('Thread not found'), { statusCode: 404 });
    return thread;
  }

  private assertThreadWritable(thread: ThreadDetail): void {
    if (thread.readOnly) throw threadWriterConflictHttpError();
  }

  private assertSelectionShape(selection: ComposerOptions): void {
    if (selection.model !== undefined && (typeof selection.model !== 'string' || !selection.model.trim() || selection.model.length > MAX_MODEL_ID || /[\0\r\n]/.test(selection.model))) {
      throw Object.assign(new Error('model must be a valid catalog model id'), { statusCode: 400 });
    }
    if (selection.effort !== undefined && (typeof selection.effort !== 'string' || !selection.effort.trim() || selection.effort.length > MAX_EFFORT || /[\0\r\n]/.test(selection.effort))) {
      throw Object.assign(new Error('effort must be a valid reasoning effort'), { statusCode: 400 });
    }
    if (selection.serviceTierForTurn !== undefined && selection.serviceTierForTurn !== 'default' && selection.serviceTierForTurn !== 'priority') {
      throw Object.assign(new Error('serviceTierForTurn must be default or priority'), { statusCode: 400 });
    }
  }

  private safeQueueError(error: unknown): string {
    const status = Number((error as { statusCode?: unknown } | null)?.statusCode);
    if (status >= 400 && status < 500 && error instanceof Error) return clip(error.message, 300);
    if (error instanceof RpcError) return 'Codex app-server rejected this queued message; it was not automatically retried.';
    return 'Unable to confirm queued message delivery; it was not automatically retried.';
  }

  private async stageAttachments(directory: string, attachments: StagedAttachment[], peer = this.rpc()): Promise<void> {
    try {
      await peer.request('fs/createDirectory', { path: directory, recursive: true });
      for (const attachment of attachments) {
        const bytes = await readFile(attachment.localPath);
        if (bytes.byteLength !== attachment.size || bytes.byteLength > MAX_ATTACHMENT_BYTES) {
          throw Object.assign(new Error('Staged attachment changed or exceeded its size limit'), { statusCode: 410 });
        }
        await peer.request('fs/writeFile', {
          path: `${directory}/${attachment.id}`,
          dataBase64: bytes.toString('base64'),
        }, this.options.rpcTimeoutMs ?? 30_000, MAX_ATTACHMENT_RPC_BYTES);
      }
    } catch (error) {
      if (error instanceof RpcError && error.code === -32601) {
        throw Object.assign(new Error('此 Codex app-server 版本不支持安全附件传输；请升级 Codex 后重试。'), { statusCode: 422 });
      }
      if ((error as { statusCode?: unknown } | null)?.statusCode) throw error;
      throw Object.assign(new Error('Codex app-server 无法安全暂存附件；请检查目标 Mac 的临时目录权限与可用空间。'), { statusCode: 422 });
    }
  }

  private async removeRemoteDirectory(directory: string, peer = this.rpc()): Promise<void> {
    try { await peer.request('fs/remove', { path: directory, recursive: true, force: true }); }
    catch { /* Never fall back to shell-based cleanup. */ }
  }

  private attachmentMarker(metadata: UploadedAttachment & { path: string }): string {
    return `[mac-chat-attachment:${Buffer.from(JSON.stringify(metadata)).toString('base64url')}]`;
  }

  async interrupt(threadId: string, turnId: string): Promise<{ ok: true }> {
    this.assertId(threadId, 'thread id');
    this.assertId(turnId, 'turn id');
    const thread = this.threads.get(threadId);
    if (thread) this.assertThreadWritable(thread);
    if (!thread || thread.activeTurnId !== turnId) throw Object.assign(new Error('当前任务已结束或发生变化，请同步对话状态。'), { statusCode: 409 });
    try { await this.rpc().request('turn/interrupt', { threadId, turnId }); }
    catch (error) { throw this.turnActionError(error, '停止'); }
    return { ok: true };
  }

  private turnActionError(error: unknown, action: '引导' | '停止'): unknown {
    if (!(error instanceof RpcError)) return error;
    // Explicit RPC rejection is definitive, unlike a timeout/disconnection.
    // Keep provider details private while returning a useful action-specific error.
    return Object.assign(new Error(error.code === -32601
      ? `当前 Codex 版本不支持${action}操作。`
      : `Codex 未接受${action}请求，当前任务可能已结束或发生变化；请同步后重试。`), { statusCode: error.code === -32601 ? 422 : 409 });
  }

  decideApproval(id: string, decision: 'accept' | 'decline'): { ok: true } {
    const pending = this.approvals.get(id);
    if (!pending) throw Object.assign(new Error('Approval not found or already handled'), { statusCode: 404 });
    this.approvals.delete(id);
    const thread = this.threads.get(pending.threadId);
    if (thread) {
      thread.approvals = thread.approvals.filter((entry) => entry.id !== id);
      this.publish(thread);
    }
    // Never expose session or persistent allow decisions to the HTTP protocol.
    pending.resolve(decision);
    return { ok: true };
  }

  private async doConnect(): Promise<ConnectionStatus> {
    const generation = ++this.connectionGeneration;
    this.loadedWorkspaceCwds.clear();
    this.loadingThreads.clear();
    this.threadLoads.clear();
    this.hydrationNotifications.clear();
    this.connectedPeer = undefined;
    this.sshFailureKind = undefined;
    const factory = this.options.childFactory ?? ((config) => connectCodex(config));
    const child = factory(this.config);
    this.child = child;
    this.sharedConnection = child.shared === true;
    let peer!: JsonRpcPeer;
    peer = new JsonRpcPeer(child.stdout, child.stdin, (message) => this.handleServerRequest(message, peer, generation), this.options.rpcTimeoutMs ?? 30_000);
    let closeReason: Error | undefined;
    this.peer = peer;
    peer.on('notification', (method: string, params: unknown) => this.onNotification(method, asRecord(params), peer, generation));
    peer.once('close', (error: Error) => {
      closeReason = error;
      if (this.peer !== peer) return;
      this.connectionGeneration += 1;
      const wasConnected = this.connectedPeer === peer;
      this.peer = undefined;
      if (this.connectedPeer === peer) this.connectedPeer = undefined;
      this.child = undefined;
      this.pauseQueuedMessages('Queue paused because the Codex connection was lost.');
      this.cancelDeltaSnapshots();
      const shared = child.shared === true;
      this.sharedConnection = false;
      this.threadPeers.clear();
      this.locallyStartedThreadPeers.clear();
      this.loadedWorkspaceCwds.clear();
      this.loadingThreads.clear();
      this.threadLoads.clear();
      this.hydrationNotifications.clear();
      this.releasePendingApprovals(shared, shared ? undefined : 'Codex app-server connection was lost.');
      if (!shared) for (const thread of this.threads.values()) if (thread.activeTurnId) {
        this.failThread(thread, 'Codex app-server connection was lost.');
      }
      if (this.status.state !== 'disconnected') this.setStatus('error', this.safeConnectionError(error, wasConnected));
      child.kill('SIGTERM');
    });
    // Drain stderr but only retain a fixed SSH error category; never retain raw
    // output because it may contain paths, prompts, or credentials.
    let sshScan = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (this.config.transport !== 'ssh' || this.sshFailureKind) return;
      sshScan = (sshScan + String(chunk)).slice(-1024).toLowerCase();
      if (sshScan.includes('host key verification failed') || sshScan.includes('remote host identification has changed')) this.sshFailureKind = 'host-key';
      else if (sshScan.includes('could not resolve hostname') || sshScan.includes('name or service not known')) this.sshFailureKind = 'resolve';
      else if (sshScan.includes('permission denied') || sshScan.includes('publickey')) this.sshFailureKind = 'auth';
      else if (sshScan.includes('connection timed out') || sshScan.includes('operation timed out')) this.sshFailureKind = 'timeout';
    });
    child.once('error', (error: Error) => {
      const failure = error as NodeJS.ErrnoException;
      const code = failure.code;
      if (failure instanceof SharedCodexConnectionError || failure instanceof RpcTransportError || failure instanceof ProcessExitError || failure instanceof ProcessSpawnError) peer.close(failure);
      else peer.close(new ProcessSpawnError(code));
    });
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.peer === peer) peer.close(new ProcessExitError(code, signal));
    });
    try {
      try {
        await peer.request('initialize', { clientInfo: { name: 'mac_chat', title: 'Mac Chat', version: '0.1.0' } });
      } catch (error) {
        if (isConnectionFailure(error)) throw error;
        if (closeReason && isConnectionFailure(closeReason)) throw closeReason;
        throw new InitializationError('initialize', error);
      }
      peer.notify('initialized', {});
      // account/read may return null when the existing Codex provider doesn't require ChatGPT auth.
      try { await peer.request('account/read', {}); }
      catch (error) {
        if (isConnectionFailure(error)) throw error;
        if (closeReason && isConnectionFailure(closeReason)) throw closeReason;
        throw new InitializationError('account/read', error);
      }
      if (this.peer !== peer || peer.isClosed) throw new ProcessExitError(null, null);
      if (this.connectionGeneration !== generation) throw new ProcessExitError(null, null);
      this.connectedPeer = peer;
      this.sshFailureKind = undefined;
      this.setStatus('connected');
      if (child.shared === true) await this.refreshSharedSubscriptions(peer, generation);
      return this.getStatus();
    } catch (error) {
      if (closeReason && isConnectionFailure(closeReason)) throw closeReason;
      peer.close(error instanceof Error ? error : new Error('Codex initialization failed'));
      throw error;
    }
  }

  private async refreshSharedSubscriptions(peer: JsonRpcPeer, generation: number): Promise<void> {
    const threadIds = [...new Set([
      ...[...this.threads.values()].filter((thread) => thread.activeTurnId || thread.approvals.length).map((thread) => thread.id),
      ...this.sharedApprovalThreadsToRefresh,
      ...this.unresolvedSharedActivity,
    ])];
    for (const threadId of threadIds) {
      if (this.connectionGeneration !== generation || this.peer !== peer || peer.isClosed) return;
      try {
        await this.loadThread(threadId, undefined, false, true);
        this.sharedApprovalThreadsToRefresh.delete(threadId);
      }
      catch {
        if (this.connectionGeneration !== generation || this.peer !== peer || peer.isClosed) return;
        // A single stale cached thread must not prevent the bridge from reconnecting.
      }
    }
  }

  private assertCurrentConnection(peer: JsonRpcPeer, generation: number): void {
    if (this.connectionGeneration !== generation || this.peer !== peer || peer.isClosed) {
      throw Object.assign(new Error('Codex connection changed while loading the thread'), { statusCode: 503 });
    }
  }

  private releasePendingApprovals(shared: boolean, failureMessage?: string): void {
    const affected = new Set<string>();
    for (const [approvalId, pending] of this.approvals) {
      affected.add(pending.threadId);
      if (shared) this.sharedApprovalThreadsToRefresh.add(pending.threadId);
      const thread = this.threads.get(pending.threadId);
      if (thread) thread.approvals = thread.approvals.filter((approval) => approval.id !== approvalId);
      pending.resolve(pending.shared || shared ? NO_RPC_RESPONSE : 'decline');
    }
    this.approvals.clear();
    for (const threadId of affected) {
      const thread = this.threads.get(threadId);
      if (!thread) continue;
      if (shared && !failureMessage) this.publish(thread);
      else if (failureMessage) this.failThread(thread, failureMessage);
      else this.publish(thread);
    }
  }

  private mergeCachedMessages(thread: ThreadDetail, cached?: ThreadDetail): void {
    if (!cached) return;
    const snapshot = thread.messages;
    const snapshotPositions = new Map(snapshot.map((message, index) => [message.id, index]));
    const cachedById = new Map(cached.messages.map((message) => [message.id, message]));
    const previousSavedIds = this.savedMessageIds.get(cached);
    const summarizedTurns = new Set(snapshot.filter((message) => message.activityCount !== undefined).map((message) => message.turnId));
    const turnIds = this.messageTurnIds.get(thread.id);
    const confirmedItems = this.completedAssistantItemIds.get(thread.id);
    const snapshotCompletedAssistantTurns = new Set(snapshot
      .filter((message) => confirmedItems?.has(message.id))
      .map((message) => turnIds?.get(message.id))
      .filter((turnId): turnId is string => Boolean(turnId && this.successfulTurns.has(turnKey(thread.id, turnId)))));
    const savedTurnEnds = new Map<string, number>();
    const merged = snapshot.map((message, index) => {
      if (message.turnId) savedTurnEnds.set(message.turnId, index + 1);
      const prior = cachedById.get(message.id);
      if (!prior) return message;
      const text = prior.text.length > message.text.length ? prior.text : message.text;
      const terminalStatus = (value: ChatMessage['status']) => value === 'completed' || value === 'failed' || value === 'interrupted';
      const status = terminalStatus(message.status) ? message.status
        : terminalStatus(prior.status) ? prior.status : message.status ?? prior.status;
      return { ...prior, ...message, text, status };
    });
    let lastSavedIndex = -1;
    for (const [index, { id }] of cached.messages.entries()) {
      if (id !== HISTORY_NOTICE_ID && (previousSavedIds?.has(id) || snapshotPositions.has(id))) lastSavedIndex = index;
    }
    const pendingByPosition = new Map<number, ChatMessage[]>();
    for (const [index, prior] of cached.messages.entries()) {
      // The current history window decides which saved messages are visible.
      // A saved entry that fell out of the window must never become live output.
      if (prior.id === HISTORY_NOTICE_ID || snapshotPositions.has(prior.id) || previousSavedIds?.has(prior.id)) continue;
      const turnId = prior.turnId ?? turnIds?.get(prior.id);
      if (isTurnActivity(prior) && summarizedTurns.has(turnId)) continue;
      // Once history has an authoritative completed assistant item for a turn,
      // do not resurrect an unfinished fragment from the live cache.
      if (prior.role === 'assistant' && turnId && snapshotCompletedAssistantTurns.has(turnId)
        && !confirmedItems?.has(prior.id)) continue;
      const turnEnd = turnId ? savedTurnEnds.get(turnId) : undefined;
      if (turnEnd === undefined && index <= lastSavedIndex && (!turnId || turnId !== thread.activeTurnId)) continue;
      // Keep an unpersisted item beside the next known item in its turn. Only
      // the live tail of the cache can extend the end of the saved transcript.
      const nextSaved = turnEnd === undefined ? undefined : cached.messages.slice(index + 1)
        .find((entry) => entry.turnId === turnId && snapshotPositions.has(entry.id));
      const position = nextSaved ? snapshotPositions.get(nextSaved.id)! : turnEnd ?? snapshot.length;
      const pending = pendingByPosition.get(position);
      if (pending) pending.push(prior);
      else pendingByPosition.set(position, [prior]);
    }
    thread.messages = merged.flatMap((message, index) => [...(pendingByPosition.get(index) ?? []), message]);
    thread.messages.push(...(pendingByPosition.get(merged.length) ?? []));
    this.trimMessages(thread);
  }

  private mergePendingApprovals(thread: ThreadDetail): void {
    thread.approvals = [...this.approvals.values()]
      .filter((pending) => pending.threadId === thread.id)
      .map((pending) => structuredClone(pending.approval));
  }

  private replayHydrationNotifications(thread: ThreadDetail, threadId: string): boolean {
    const buffer = this.hydrationNotifications.get(threadId);
    if (!buffer) return false;
    this.hydrationNotifications.delete(threadId);
    const itemIdFromParams = (params: AnyRecord) => safeText(params.itemId, 160) || safeText(asRecord(params.item).id, 160);
    const deltaSkip = new Map<string, number>();
    for (const [itemId, snapshot] of buffer.snapshots) {
      let beforeSnapshot = '';
      for (let index = 0; index < snapshot.eventIndex; index++) {
        const event = buffer.events[index]!;
        if (event.method.endsWith('/delta') && itemIdFromParams(event.params) === itemId) beforeSnapshot += textValue(event.params.delta);
      }
      if (!beforeSnapshot) continue;
      deltaSkip.set(itemId, snapshot.text.includes(beforeSnapshot) ? beforeSnapshot.length : suffixPrefixOverlap(snapshot.text, beforeSnapshot));
    }
    for (let index = 0; index < buffer.events.length; index++) {
      const { method, params } = buffer.events[index]!;
      const itemId = itemIdFromParams(params);
      const snapshot = itemId ? buffer.snapshots.get(itemId) : undefined;
      const beforeSnapshot = Boolean(snapshot && index < snapshot.eventIndex);
      if (beforeSnapshot && (method === 'item/started' || method === 'item/completed')) continue;
      const remainingSkip = itemId && beforeSnapshot ? deltaSkip.get(itemId) ?? 0 : 0;
      const skip = itemId ? Math.min(remainingSkip, textValue(params.delta).length) : 0;
      if (itemId && beforeSnapshot) deltaSkip.set(itemId, remainingSkip - skip);
      const finalItemUpdate = Boolean(snapshot && !beforeSnapshot
        && (method === 'item/completed' || method === 'item/agentMessage/delta' || method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta'));
      this.applyNotification(method, params, skip, finalItemUpdate);
    }
    return buffer.overflow;
  }

  private bufferHydrationNotification(threadId: string, method: string, params: AnyRecord): void {
    const buffer = this.hydrationNotifications.get(threadId);
    if (!buffer) return;
    let bytes = 0;
    try { bytes = Buffer.byteLength(JSON.stringify(params)); } catch { buffer.overflow = true; return; }
    if (buffer.events.length >= MAX_HYDRATION_NOTIFICATIONS || buffer.bytes + bytes > MAX_HYDRATION_NOTIFICATION_BYTES) {
      buffer.overflow = true;
      return;
    }
    buffer.events.push({ method, params: structuredClone(params) });
    buffer.bytes += bytes;
  }

  private async hydrateHistory(thread: ThreadDetail, rawThread: AnyRecord, peer: JsonRpcPeer, generation: number, fallbackActiveTurnId: string | null, previewOnly = false): Promise<void> {
    let cursor: string | null = null;
    let lastActive: AnyRecord | undefined;
    let newestTurn = true;
    let newestTurnIsCompleted = false;
    let newestTurnIsTerminal = false;
    let newestTurnHasCompletedAssistantItem = false;
    const cursors = new Set<string>();
    const itemIds = new Set<string>();
    let omitted = false;
    let totalItemPages = 0;
    history: // The Web window is bounded; the underlying Codex history is never changed.
    for (let page = 0; page < MAX_PAGES; page++) {
      let responseValue: unknown;
      try {
        responseValue = await peer.request('thread/turns/list', {
          threadId: thread.id, cursor, limit: 10, sortDirection: 'desc', itemsView: 'notLoaded',
        });
      } catch (error) { this.throwSafeHistoryError(error); }
      this.assertCurrentConnection(peer, generation);
      const response = asRecord(responseValue);
      if (!Array.isArray(response.data)) throw new Error('Codex returned an invalid thread history page');
      const next = typeof response.nextCursor === 'string' ? response.nextCursor : null;
      for (let turnIndex = 0; turnIndex < response.data.length; turnIndex++) {
        const turn = asRecord(response.data[turnIndex]);
        const turnState = typeof turn.status === 'string' ? turn.status : safeText(asRecord(turn.status).type, 40);
        const isNewestTurn = newestTurn;
        if (isNewestTurn) {
          newestTurnIsCompleted = turnState === 'completed' || turnState === 'complete';
          newestTurnIsTerminal = ['completed', 'complete', 'failed', 'interrupted', 'cancelled'].includes(turnState);
        }
        const succeeded = turnState === 'completed' || turnState === 'complete';
        if (!previewOnly && typeof turn.id === 'string' && ['completed', 'complete', 'failed', 'interrupted', 'cancelled'].includes(turnState)) {
          this.rememberCompletedTurn(turnKey(thread.id, turn.id), succeeded);
        }
        if (!lastActive && (turnState === 'inProgress' || turnState === 'running')) lastActive = turn;
        if (newestTurn && asRecord(turn.error).message) {
          const message = clip(safeText(asRecord(turn.error).message), 500);
          if (!succeeded || !isReconnectProgress(message)) thread.error = message;
        }
        newestTurn = false;
        if (typeof turn.id !== 'string' || !turn.id) continue;

        const liveTurn = turnState === 'inProgress' || turnState === 'running';
        let summary: ChatMessage | undefined;
        let itemCursor: string | null = null;
        const itemCursors = new Set<string>();
        let itemPages = 0;
        do {
          let itemsResponseValue: unknown;
          try {
            itemsResponseValue = await peer.request('thread/items/list', {
              threadId: thread.id, turnId: turn.id, cursor: itemCursor, limit: 5, sortDirection: 'desc',
            });
          } catch (error) { this.throwSafeHistoryError(error); }
          this.assertCurrentConnection(peer, generation);
          const itemsResponse = asRecord(itemsResponseValue);
          totalItemPages += 1;
          if (!Array.isArray(itemsResponse.data)) throw new Error('Codex returned an invalid history item page');
          const hydrationBuffer = previewOnly ? undefined : this.hydrationNotifications.get(thread.id);
          const snapshotEventIndex = hydrationBuffer?.events.length ?? 0;
          const itemNext = typeof itemsResponse.nextCursor === 'string' ? itemsResponse.nextCursor : null;
          for (let itemIndex = 0; itemIndex < itemsResponse.data.length; itemIndex++) {
            const entryValue = itemsResponse.data[itemIndex];
            const entry = asRecord(entryValue);
            const item = asRecord(entry.item);
            const id = safeText(item.id, 160);
            if (!id || itemIds.has(id)) continue;
            itemIds.add(id);
            const historicalActivity = !liveTurn && (item.type === 'commandExecution' || item.type === 'fileChange');
            let message: ChatMessage | null;
            if (historicalActivity) {
              if (summary) {
                const previous = thread.messages.indexOf(summary);
                if (previous >= 0) thread.messages.splice(previous, 1);
                summary.activityCount = (summary.activityCount ?? 0) + 1;
              } else {
                summary = turnActivitySummary(turn.id, 1);
              }
              message = summary;
            } else {
              message = this.itemToMessage(item, turn.id);
            }
            if (message) {
              if (isNewestTurn && message.role === 'assistant' && message.status === 'completed') newestTurnHasCompletedAssistantItem = true;
              if (!historicalActivity && hydrationBuffer && !hydrationBuffer.snapshots.has(message.id)) {
                hydrationBuffer.snapshots.set(message.id, { eventIndex: snapshotEventIndex, text: message.text });
              }
              if (!previewOnly && !historicalActivity) this.trackMessageTurn(thread.id, message.id, turn.id);
              if (!previewOnly && item.type === 'agentMessage' && succeeded) this.rememberCompletedAssistantItem(thread.id, message.id);
              thread.messages.unshift(message);
              enforceDisplayLimits(thread);
              if (thread.messages.some((entry) => entry.id === HISTORY_NOTICE_ID)) {
                omitted = true;
                break history;
              }
              if (thread.messages.length >= MAX_THREAD_MESSAGES) {
                omitted = itemIndex < itemsResponse.data.length - 1 || Boolean(itemNext)
                  || turnIndex < response.data.length - 1 || Boolean(next);
                if (omitted) markHistoryOmitted(thread);
                break history;
              }
            }
          }
          if (!itemNext) break;
          if (itemCursors.has(itemNext)) throw new Error('Codex returned a repeated history item cursor');
          itemCursors.add(itemNext);
          itemCursor = itemNext;
          itemPages += 1;
          if (itemPages >= MAX_PAGES) { omitted = true; break history; }
          if (totalItemPages >= MAX_HISTORY_ITEM_PAGES) { omitted = true; break history; }
        } while (itemCursor);
        if (totalItemPages >= MAX_HISTORY_ITEM_PAGES && (turnIndex < response.data.length - 1 || Boolean(next))) {
          omitted = true;
          break history;
        }
      }
      if (!next) { cursor = null; break; }
      if (cursors.has(next)) throw new Error('Codex returned a repeated history cursor');
      cursors.add(next);
      cursor = next;
      if (page === MAX_PAGES - 1) omitted = true;
    }
    if (omitted) markHistoryOmitted(thread);
    thread.lastTurnStatus = newestTurnIsCompleted && newestTurnHasCompletedAssistantItem ? 'completed' : undefined;
    enforceDisplayLimits(thread);
    if (!previewOnly) this.savedMessageIds.set(thread, new Set(thread.messages.map(({ id }) => id)));
    const runtimeState = safeText(asRecord(rawThread.status).type, 40);
    if (previewOnly || thread.readOnly) thread.activeTurnId = null;
    else if (runtimeState === 'active' && lastActive && typeof lastActive.id === 'string') thread.activeTurnId = lastActive.id;
    else if (runtimeState === 'active' && fallbackActiveTurnId && !this.completedTurns.has(turnKey(thread.id, fallbackActiveTurnId))) thread.activeTurnId = fallbackActiveTurnId;
    else if (runtimeState === 'active') thread.activeTurnId = null;
    else {
      thread.activeTurnId = null;
      for (const message of thread.messages) if (message.status === 'running') message.status = 'interrupted';
    }
    // A refresh can recover a terminal event missed while this known active
    // thread was out of view. Do not reorder merely because old history was
    // opened: require the cached active turn and an authoritative terminal
    // status in the newest history record.
    if (!previewOnly && !thread.readOnly && fallbackActiveTurnId && !thread.activeTurnId && newestTurnIsTerminal) {
      thread.sortAt = Math.max(Date.now(), (thread.sortAt ?? thread.updatedAt) + 1);
    }
  }

  private handleServerRequest(message: RpcMessage, sourcePeer: JsonRpcPeer, generation: number): Promise<unknown> | unknown {
    if (this.peer !== sourcePeer || this.connectionGeneration !== generation || sourcePeer.isClosed) return NO_RPC_RESPONSE;
    const shared = this.sharedConnection;
    const method = typeof message.method === 'string' ? message.method : '';
    const params = asRecord(message.params);
    const threadId = typeof params.threadId === 'string' ? params.threadId : typeof params.conversationId === 'string' ? params.conversationId : '';
    const requestId = message.id as string | number;
    const knownThread = this.threads.get(threadId);
    if (shared && !knownThread) return this.reportSharedRequest(method, threadId);
    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      const itemId = safeText(params.itemId ?? params.callId, 160);
      const id = String(params.approvalId ?? requestId);
      const cachedCommand = this.threads.get(threadId)?.messages.find((entry) => entry.id === itemId)?.command;
      const command = typeof params.command === 'string' ? params.command : Array.isArray(params.command) ? params.command.join(' ') : cachedCommand ?? '';
      if (params.kind === 'writeStdin' || !command.trim()) {
        const errorText = shared
          ? 'Codex requested an opaque command/input action that cannot be reviewed here; handle it in the originating terminal.'
          : 'Codex requested an opaque command/input action; declined because it cannot be inspected safely.';
        const thread = this.threads.get(threadId);
        if (thread) { thread.error = errorText; this.publish(thread); }
        if (shared) return this.reportSharedRequest(method, threadId);
        this.emitEvent({ type: 'error', message: errorText });
        throw new Error(errorText);
      }
      const approval: Approval = {
        id, threadId, turnId: safeText(params.turnId, 160) || undefined, kind: 'command',
        title: params.kind === 'writeStdin' ? '需要向命令输入内容' : '需要批准命令',
        description: clip(safeText(params.reason) || 'Codex 请求执行一个命令。', 1000),
        command,
      };
      return this.addApproval(requestId, approval, itemId, shared, method);
    }
    if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      const itemId = safeText(params.itemId ?? params.callId, 160);
      if (typeof params.grantRoot === 'string' && params.grantRoot) {
        const errorText = shared
          ? 'Codex requested directory-wide write access that cannot be reviewed here; handle it in the originating terminal.'
          : 'Codex requested directory-wide write access; this client only supports one-time file approval, so the request was declined.';
        const thread = this.threads.get(threadId);
        if (thread) { thread.error = errorText; this.publish(thread); }
        if (shared) return this.reportSharedRequest(method, threadId);
        this.emitEvent({ type: 'error', message: errorText });
        throw new Error(errorText);
      }
      const fileMessage = this.threads.get(threadId)?.messages.find((entry) => entry.id === itemId);
      if (!fileMessage?.text) {
        const errorText = shared
          ? 'Codex requested file approval before the changes were inspectable here; handle it in the originating terminal.'
          : 'Codex requested file approval before the changes were inspectable; the request was declined.';
        const thread = this.threads.get(threadId);
        if (thread) { thread.error = errorText; this.publish(thread); }
        if (shared) return this.reportSharedRequest(method, threadId);
        this.emitEvent({ type: 'error', message: errorText });
        throw new Error(errorText);
      }
      const changes = params.fileChanges && typeof params.fileChanges === 'object' ? Object.keys(params.fileChanges) : [];
      const approval: Approval = {
        id: String(params.approvalId ?? requestId), threadId, turnId: safeText(params.turnId, 160) || undefined,
        kind: 'file', title: '需要批准文件更改', description: clip(safeText(params.reason) || 'Codex 请求写入或修改文件。', 1000),
        command: fileMessage.text || changes.slice(0, 20).join('\n'),
      };
      return this.addApproval(requestId, approval, itemId, shared, method);
    }
    const errorText = `Codex 请求了不支持的交互（${clip(method || 'unknown', 120)}）；为避免挂起，已拒绝。`;
    if (threadId) {
      const thread = this.threads.get(threadId);
      if (thread) { thread.error = errorText; this.publish(thread); }
    }
    if (shared) return this.reportSharedRequest(method, threadId);
    this.emitEvent({ type: 'error', message: errorText });
    throw new Error(errorText);
  }

  private reportSharedRequest(method: string, threadId: string): typeof NO_RPC_RESPONSE {
    const errorText = `另一个 Codex 客户端发起了当前 Web 客户端无法安全处理的请求（${clip(method || 'unknown', 120)}）；请在发起请求的终端中处理。`;
    const thread = this.threads.get(threadId);
    if (thread) { thread.error = errorText; this.publish(thread); }
    this.emitEvent({ type: 'error', message: errorText });
    return NO_RPC_RESPONSE;
  }

  private addApproval(requestId: string | number, approval: Approval, itemId: string, shared: boolean, method: string): Promise<{ decision: 'accept' | 'decline' } | typeof NO_RPC_RESPONSE> | typeof NO_RPC_RESPONSE {
    const suppressShared = (): typeof NO_RPC_RESPONSE => this.reportSharedRequest(method, approval.threadId);
    if (!approval.threadId || !itemId) {
      if (shared) return suppressShared();
      throw new Error('Malformed approval request; rejected');
    }
    try {
      this.assertId(approval.id, 'approval id');
      this.assertId(approval.threadId, 'approval thread id');
    } catch (error) {
      if (shared) return suppressShared();
      throw error;
    }
    if (!approval.command || approval.command.length > MAX_APPROVAL_ACTION_CHARS || approval.command.includes(TEXT_TRUNCATION_NOTICE)) {
      if (shared) return suppressShared();
      const message = '授权操作过长，无法在 Web 中完整展示，已拒绝；请在 Mac 上核对并处理。';
      this.emitEvent({ type: 'error', message });
      throw new Error(message);
    }
    if (this.approvals.size >= MAX_APPROVALS) {
      if (shared) return suppressShared();
      throw new Error('Too many pending approvals; request declined');
    }
    const existing = this.approvals.get(approval.id);
    if (existing) {
      if (shared) return suppressShared();
      throw new Error('Duplicate approval request; rejected');
    }
    return new Promise<{ decision: 'accept' | 'decline' } | typeof NO_RPC_RESPONSE>((resolve) => {
      const pending: PendingApproval = {
        requestId, threadId: approval.threadId, kind: approval.kind, turnId: approval.turnId, itemId, approval: structuredClone(approval), shared,
        resolve: (decision) => resolve(decision === NO_RPC_RESPONSE ? NO_RPC_RESPONSE : { decision }),
      };
      this.approvals.set(approval.id, pending);
      const thread = this.threads.get(approval.threadId);
      if (!thread) {
        this.approvals.delete(approval.id);
        if (shared) {
          this.emitEvent({ type: 'error', message: 'Codex approval could not be associated with a loaded thread; handle it in the originating terminal.' });
          resolve(NO_RPC_RESPONSE);
          return;
        }
        this.emitEvent({ type: 'error', message: 'Codex approval referred to an unknown thread; request declined.' });
        resolve({ decision: 'decline' });
        return;
      }
      thread.approvals.push(approval);
      this.publish(thread);
    });
  }

  private onNotification(method: string, params: AnyRecord, sourcePeer: JsonRpcPeer, generation: number): void {
    if (this.peer !== sourcePeer || this.connectionGeneration !== generation || sourcePeer.isClosed) return;
    const affectedThread = safeText(params.threadId, 200) || safeText(asRecord(params.thread).id, 200);
    if (affectedThread && this.sidebarStatusReadIds.has(affectedThread)) this.sidebarStatusChangedIds.add(affectedThread);
    if (method === 'thread/deleted' && affectedThread) {
      try { this.assertId(affectedThread, 'thread id'); } catch { return; }
      this.forgetDeletedThread(affectedThread);
      return;
    }
    if (affectedThread && this.deletedThreads.has(affectedThread)) return;
    if (method === 'serverRequest/resolved') {
      const requestId = params.requestId;
      const threadId = safeText(params.threadId, 160);
      if (typeof requestId === 'string' || typeof requestId === 'number') {
        for (const [approvalId, pending] of this.approvals) {
          if (pending.requestId !== requestId || (threadId && pending.threadId !== threadId)) continue;
          this.approvals.delete(approvalId);
          const thread = this.threads.get(pending.threadId);
          if (thread) {
            thread.approvals = thread.approvals.filter((approval) => approval.id !== approvalId);
            this.publish(thread);
          }
          pending.resolve(NO_RPC_RESPONSE);
        }
      }
      return;
    }
    const threadId = safeText(params.threadId, 160) || safeText(asRecord(params.thread).id, 160);
    if (threadId && this.hydrationNotifications.has(threadId)) {
      this.bufferHydrationNotification(threadId, method, params);
      return;
    }
    this.applyNotification(method, params);
  }

  private applyNotification(method: string, params: AnyRecord, skipDeltaChars = 0, allowCompletedTurn = false): void {
    if (method === 'thread/started' && params.thread) {
      const raw = asRecord(params.thread);
      if (typeof raw.id === 'string' && !this.threads.has(raw.id)) {
        if (typeof raw.cwd === 'string' && raw.cwd) this.loadedWorkspaceCwds.set(raw.id, raw.cwd);
        const thread = this.emptyThread(raw, this.config.cwd, false);
        this.remember(thread);
        this.saveSidebarStatus(thread.id, thread.activity ?? 'unknown', thread.lastTurnStatus === 'completed');
      }
      return;
    }
    const threadId = safeText(params.threadId, 160);
    if (method === 'thread/name/updated' && typeof params.threadName === 'string' && params.threadName.trim()) {
      this.updateThreadTitle(threadId, clip(params.threadName.trim(), MAX_THREAD_TITLE_LENGTH));
      return;
    }
    const thread = this.threads.get(threadId);
    if (!thread) return;
    const turnId = safeText(params.turnId, 160) || undefined;
    if (method === 'turn/started') {
      const turn = asRecord(params.turn);
      this.locallyStartedThreadPeers.delete(threadId);
      if (typeof turn.id === 'string' && !this.completedTurns.has(turnKey(threadId, turn.id))) {
        thread.activeTurnId = turn.id;
        thread.activity = 'running';
        thread.lastTurnStatus = undefined;
        thread.retryMessage = undefined;
        thread.error = undefined;
        this.unresolvedSharedActivity.delete(threadId);
        this.saveSidebarStatus(threadId, 'running');
      }
      this.publish(thread); return;
    }
    if (turnId && this.completedTurns.has(turnKey(threadId, turnId)) && method !== 'item/completed' && !allowCompletedTurn) return;
    const currentTurn = thread.activeTurnId && (!turnId || turnId === thread.activeTurnId);
    if (method === 'item/started') {
      const item = asRecord(params.item);
      const message = this.itemToMessage(item, turnId, 'running');
      if (message) {
        if (currentTurn && message.role === 'tool') thread.retryMessage = undefined;
        if (message.role === 'user') this.preservePendingAttachments(thread, message);
        this.trackMessageTurn(threadId, message.id, turnId);
        this.upsertMessage(thread, message);
      }
      return;
    }
    if (method === 'item/completed') {
      const item = asRecord(params.item);
      const message = this.itemToMessage(item, turnId);
      if (message) {
        if (message.role === 'user') this.preservePendingAttachments(thread, message);
        this.trackMessageTurn(threadId, message.id, turnId);
        if (item.type === 'agentMessage') {
          if (currentTurn && message.text) thread.retryMessage = undefined;
          this.rememberCompletedAssistantItem(threadId, message.id);
          if (turnId && this.successfulTurns.has(turnKey(thread.id, turnId))) {
            const existingIndex = thread.messages.findIndex((entry) => entry.id === message.id);
            this.removeUnconfirmedAssistantFragments(thread, turnId, existingIndex < 0 ? thread.messages.length : existingIndex);
          }
        }
        this.upsertMessage(thread, message);
      }
      return;
    }
    if (method === 'item/agentMessage/delta' || method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
      const itemId = safeText(params.itemId, 160);
      const delta = textValue(params.delta).slice(skipDeltaChars);
      if (itemId && delta) {
        const previousRetry = thread.retryMessage;
        if (currentTurn && method === 'item/agentMessage/delta') thread.retryMessage = undefined;
        const existing = thread.messages.find((entry) => entry.id === itemId);
        if (existing) {
          const text = appendDisplayText(existing.text, delta);
          if (text === existing.text && (!turnId || existing.turnId) && previousRetry === thread.retryMessage) return;
          existing.text = text;
          if (turnId) existing.turnId ??= turnId;
        }
        else {
          const role = method.includes('agentMessage') ? 'assistant' : 'tool';
          const title = method === 'item/commandExecution/outputDelta' ? '命令'
            : method === 'item/fileChange/outputDelta' ? '文件更改' : undefined;
          thread.messages.push({ id: itemId, turnId, role, title, text: limitDisplayText(delta), status: 'running' });
        }
        this.trackMessageTurn(threadId, itemId, turnId);
        this.publish(thread, true);
      }
      return;
    }
    if (method === 'turn/completed') {
      const turn = asRecord(params.turn);
      const state = typeof turn.status === 'string' ? turn.status : safeText(asRecord(turn.status).type, 40);
      const completedId = safeText(turn.id, 160);
      if (!completedId || this.completedTurns.has(turnKey(threadId, completedId))) return;
      const wasActive = thread.activeTurnId === completedId;
      const reconcileUnknownActivity = !wasActive && this.unresolvedSharedActivity.has(threadId) && this.sharedConnection;
      // `updatedAt` tracks message and metadata changes, including activity
      // before a turn starts. Keep a separate sidebar anchor and advance it
      // only when this is the current turn's authoritative terminal event.
      if (wasActive || (reconcileUnknownActivity && !thread.activeTurnId)) {
        thread.sortAt = Math.max(Date.now(), (thread.sortAt ?? thread.updatedAt) + 1);
      }
      this.rememberCompletedTurn(turnKey(threadId, completedId), state === 'completed' || state === 'complete');
      if (wasActive) thread.lastTurnStatus = undefined;
      for (const [id, pending] of this.approvals) {
        if (pending.threadId === threadId && (pending.turnId === completedId || (!pending.turnId && (wasActive || !thread.activeTurnId)))) {
          this.approvals.delete(id);
          pending.resolve(pending.shared ? NO_RPC_RESPONSE : 'decline');
        }
      }
      thread.approvals = thread.approvals.filter((approval) => approval.turnId !== completedId && !(wasActive && !approval.turnId));
      if (wasActive) {
        thread.retryMessage = undefined;
        thread.activeTurnId = null;
        this.unresolvedSharedActivity.delete(threadId);
      }
      if (state === 'failed') {
        const message = clip(safeText(asRecord(turn.error).message) || 'Turn failed', 500);
        if (wasActive) this.failThread(thread, message);
        else {
          thread.error = message;
          this.markTurnMessages(thread, 'failed', completedId);
          this.publish(thread);
          this.emitEvent({ type: 'error', message });
        }
      }
      else if (state === 'interrupted') this.markTurnMessages(thread, 'interrupted', completedId, wasActive);
      else if (state === 'completed' || state === 'complete') {
        const turnIds = this.messageTurnIds.get(threadId);
        const confirmedItems = this.completedAssistantItemIds.get(threadId);
        let lastConfirmed = thread.messages.length - 1;
        for (; lastConfirmed >= 0; lastConfirmed--) {
          const id = thread.messages[lastConfirmed]!.id;
          if (confirmedItems?.has(id) && turnIds?.get(id) === completedId) break;
        }
        if (lastConfirmed >= 0) this.removeUnconfirmedAssistantFragments(thread, completedId, lastConfirmed);
        this.markTurnMessages(thread, 'completed', completedId, wasActive);
        if (wasActive && this.hasCompletedAssistantItemForTurn(thread, completedId, wasActive)) thread.lastTurnStatus = 'completed';
      }
      else this.markTurnMessages(thread, 'interrupted', completedId, wasActive);
      if (wasActive || (reconcileUnknownActivity && !thread.activeTurnId)) {
        thread.activity = 'idle';
        this.saveSidebarStatus(threadId, 'idle', thread.lastTurnStatus === 'completed');
      }
      const queued = this.queueOwners.get(threadId)?.[0];
      if (wasActive && queued && state !== 'completed' && state !== 'complete' && queued.status === 'queued') {
        queued.status = 'failed';
        queued.error = state === 'interrupted' ? 'Queue paused because the active turn was interrupted.' : 'Queue paused because the active turn did not complete.';
        queued.retryable = true;
      }
      this.syncQueue(thread);
      if (wasActive && (state === 'completed' || state === 'complete')) { this.queuePumpEligible.add(threadId); this.scheduleQueuePump(threadId); }
      if (reconcileUnknownActivity) queueMicrotask(() => {
        if (this.sharedConnection && this.peer && this.connectedPeer === this.peer && !this.loadingThreads.has(threadId) && !this.busyThreads.has(threadId)) {
          void this.loadThread(threadId, undefined, false, true).catch(() => undefined);
        }
      });
      return;
    }
    if (method === 'error') {
      const err = asRecord(params.error);
      const msg = clip(safeText(err.message) || 'Codex returned an error', 500);
      if (params.willRetry === true || (params.willRetry == null && isReconnectProgress(msg))) {
        if (currentTurn) {
          thread.retryMessage = msg;
          this.publish(thread);
        }
        return;
      }
      if (currentTurn) thread.retryMessage = undefined;
      thread.error = msg;
      this.publish(thread);
      this.emitEvent({ type: 'error', message: msg });
      return;
    }
  }

  private itemToMessage(item: AnyRecord, turnId?: string, forcedStatus?: ChatMessage['status']): ChatMessage | null {
    const id = safeText(item.id, 160);
    const type = safeText(item.type, 80);
    if (!id) return null;
    const status = forcedStatus ?? (type === 'commandExecution' ? mapCommandStatus(item.status) : type === 'fileChange' ? mapFileStatus(item.status) : 'completed');
    if (type === 'userMessage') {
      const content = Array.isArray(item.content) ? item.content : [];
      const textParts: string[] = [];
      const attachments: UploadedAttachment[] = [];
      const recognizedPaths = new Set<string>();
      for (const partValue of content) {
        const part = asRecord(partValue);
        const text = textValue(part.text);
        if (!text) continue;
        const marker = /\[mac-chat-attachment:([A-Za-z0-9_-]{1,4096})\]/g;
        let visibleText = text;
        for (const match of text.matchAll(marker)) {
          if (attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
          try {
            const value = JSON.parse(Buffer.from(match[1]!, 'base64url').toString('utf8')) as Partial<UploadedAttachment> & { path?: unknown };
            if (typeof value.id === 'string' && /^[A-Za-z0-9_-]{32}$/.test(value.id)
              && typeof value.name === 'string' && value.name.length > 0 && value.name.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value.name)
              && typeof value.size === 'number' && Number.isFinite(value.size) && value.size >= 1 && value.size <= MAX_ATTACHMENT_BYTES
              && typeof value.mimeType === 'string' && value.mimeType.length <= 128 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(value.mimeType)
              && (value.kind === 'image' || value.kind === 'file')
              && (value.kind !== 'image' || ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(value.mimeType))
              && typeof value.path === 'string' && new RegExp(`^/tmp/mac-chat-attachments-[a-f0-9]{48}/${value.id}$`).test(value.path)) {
              const prefix = value.kind === 'image'
                ? `Attached image: ${JSON.stringify(value.name)}. The file is available at ${value.path}.\n`
                : `Attached file: ${JSON.stringify(value.name)}. Read it from ${value.path}.\n`;
              if (visibleText !== `${prefix}${match[0]}`) continue;
              recognizedPaths.add(value.path);
              attachments.push({ id: value.id, name: value.name, size: value.size, mimeType: value.mimeType, kind: value.kind });
              visibleText = '';
            } else {
              continue;
            }
          } catch { /* Ignore malformed or user-supplied lookalike metadata. */ }
        }
        if (visibleText.trim()) textParts.push(visibleText);
      }
      let imageIndex = 0;
      for (const partValue of content) {
        const part = asRecord(partValue);
        if (part.type !== 'localImage' && part.type !== 'image') continue;
        if (part.type === 'localImage' && (typeof part.path !== 'string' || part.path.length > 1000 || recognizedPaths.has(part.path))) continue;
        if (attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
        imageIndex += 1;
        attachments.push({ id: `history-image-${id}-${imageIndex}`, name: '图片附件', size: 0, mimeType: 'image/*', kind: 'image' });
      }
      const uniqueAttachments = [...new Map(attachments.map((attachment) => [attachment.id, attachment])).values()];
      return { id, turnId, role: 'user', text: limitDisplayText(textParts.join('')), status, ...(uniqueAttachments.length ? { attachments: uniqueAttachments } : {}) };
    }
    if (type === 'agentMessage') return { id, turnId, role: 'assistant', text: limitDisplayText(textValue(item.text)), status };
    if (type === 'commandExecution') return {
      id, turnId, role: 'tool', text: limitDisplayText(textValue(item.aggregatedOutput) || textValue(item.command)), status,
      title: '命令', command: limitDisplayText(textValue(item.command)), exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
    };
    if (type === 'fileChange') {
      const changes = (Array.isArray(item.changes) ? item.changes : []).map((value: unknown) => {
        const change = asRecord(value);
        const path = textValue(change.path);
        const kind = safeText(asRecord(change.kind).type ?? change.kind, 80);
        const diff = textValue(change.diff);
        return `${kind ? `${kind}: ` : ''}${path}${diff ? `\n${diff}` : ''}`;
      }).filter(Boolean);
      return { id, turnId, role: 'tool', text: limitDisplayText(changes.length ? changes.join('\n\n') : '文件更改'), title: '文件更改', status };
    }
    if (type === 'plan') return { id, turnId, role: 'assistant', text: limitDisplayText(textValue(item.text)), title: '计划', status };
    // Deliberately omit raw reasoning, hidden tool payloads, and unrelated internal items.
    return null;
  }

  private preservePendingAttachments(thread: ThreadDetail, message: ChatMessage): void {
    const pending = this.pendingAttachmentsByThread.get(thread.id);
    const match = pending ? thread.messages.find((entry) => entry.id === pending.id) : undefined;
    if (match) {
      message.text = match.text;
      if (match.attachments?.length) message.attachments = match.attachments;
      thread.messages = thread.messages.filter((entry) => entry.id !== match.id);
    }
    if (pending) this.pendingAttachmentsByThread.delete(thread.id);
  }

  private emptyThread(raw: AnyRecord, fallbackCwd: string, fallbackSortAt = true): ThreadDetail {
    const summary = this.toSummary(raw, fallbackCwd, fallbackSortAt);
    const runtime = safeText(asRecord(raw.status).type, 40);
    return {
      ...summary,
      activity: runtime === 'active' ? 'running' : ['idle', 'notLoaded'].includes(runtime) ? 'idle' : 'unknown',
      messages: [], activeTurnId: null, approvals: [],
      ...(typeof raw.model === 'string' ? { model: raw.model } : {}),
      ...(typeof raw.effort === 'string' ? { effort: raw.effort } : typeof raw.reasoningEffort === 'string' ? { effort: raw.reasoningEffort } : {}),
    };
  }

  private toSummary(raw: AnyRecord, fallbackCwd = this.config.cwd, fallbackSortAt = true): ThreadSummary {
    const updated = Number(raw.updatedAt ?? raw.createdAt ?? 0);
    const id = safeText(raw.id, 160);
    const updatedAt = Number.isFinite(updated) ? (updated > 100_000_000_000 ? updated : updated * 1000) : Date.now();
    const cachedSortAt = this.threads.get(id)?.sortAt;
    return {
      id, title: clip(safeText(raw.name || raw.preview || '新对话'), MAX_THREAD_TITLE_LENGTH),
      ...(raw.threadSource === SIDE_CHAT_SOURCE || (raw.originator === 'mac_chat' && raw.forkedFromId) || this.threads.get(id)?.sideChat
        ? { sideChat: true } : {}),
      preview: clip(safeText(raw.preview), 240), cwd: safeText(raw.cwd, 1000) || fallbackCwd,
      updatedAt,
      ...(typeof cachedSortAt === 'number' ? { sortAt: cachedSortAt } : fallbackSortAt ? { sortAt: updatedAt } : {}),
    };
  }

  private remember(thread: ThreadDetail): void {
    if (this.deletedThreads.has(thread.id)) return;
    this.threads.delete(thread.id);
    this.threads.set(thread.id, thread);
    while (this.threads.size > MAX_THREADS) {
      const oldest = [...this.threads.keys()].find((id) => {
        const candidate = this.threads.get(id);
        return candidate && !candidate.activeTurnId && candidate.approvals.length === 0 && !(this.queueOwners.get(id)?.length);
      });
      if (!oldest) break;
      this.threads.delete(oldest);
      this.cancelDeltaSnapshot(oldest);
      this.loadedWorkspaceCwds.delete(oldest);
      this.threadPeers.delete(oldest);
      this.locallyStartedThreadPeers.delete(oldest);
      this.messageTurnIds.delete(oldest);
      this.completedAssistantItemIds.delete(oldest);
      this.sharedApprovalThreadsToRefresh.delete(oldest);
      this.unresolvedSharedActivity.delete(oldest);
    }
  }

  private rememberCompletedTurn(turnId: string, succeeded: boolean): void {
    this.completedTurns.add(turnId);
    if (succeeded) this.successfulTurns.add(turnId);
    if (this.completedTurns.size > 2000) {
      const oldest = this.completedTurns.values().next().value!;
      this.completedTurns.delete(oldest);
      this.successfulTurns.delete(oldest);
    }
  }

  private upsertMessage(thread: ThreadDetail, message: ChatMessage): void {
    const index = thread.messages.findIndex((entry) => entry.id === message.id);
    if (index < 0) thread.messages.push(message);
    else {
      const previous = thread.messages[index]!;
      thread.messages[index] = { ...previous, ...message, turnId: message.turnId ?? previous.turnId };
    }
    thread.updatedAt = Date.now();
    this.trimMessages(thread);
    this.publish(thread);
  }

  private trimMessages(thread: ThreadDetail): void {
    enforceDisplayLimits(thread);
  }

  private trackMessageTurn(threadId: string, itemId: string, turnId?: string): void {
    if (!itemId || !turnId) return;
    const ids = this.messageTurnIds.get(threadId) ?? new Map<string, string>();
    ids.delete(itemId);
    ids.set(itemId, turnId);
    while (ids.size > MAX_THREAD_MESSAGES * 2) ids.delete(ids.keys().next().value!);
    this.messageTurnIds.set(threadId, ids);
  }

  private rememberCompletedAssistantItem(threadId: string, itemId: string): void {
    const ids = this.completedAssistantItemIds.get(threadId) ?? new Set<string>();
    ids.delete(itemId);
    ids.add(itemId);
    while (ids.size > MAX_THREAD_MESSAGES * 2) ids.delete(ids.values().next().value!);
    this.completedAssistantItemIds.set(threadId, ids);
  }

  private removeUnconfirmedAssistantFragments(thread: ThreadDetail, turnId: string, beforeIndex: number): void {
    const turnIds = this.messageTurnIds.get(thread.id);
    const confirmedItems = this.completedAssistantItemIds.get(thread.id);
    // A later confirmed answer supersedes earlier incomplete stream attempts.
    // Keep a delta-only answer if no later item has confirmed a replacement.
    thread.messages = thread.messages.filter((message, index) => index >= beforeIndex
      || message.role !== 'assistant' || turnIds?.get(message.id) !== turnId || confirmedItems?.has(message.id));
  }

  private markTurnMessages(thread: ThreadDetail, status: 'completed' | 'interrupted' | 'failed', turnId: string, fallbackAll = false): void {
    const turnIds = this.messageTurnIds.get(thread.id);
    for (const message of thread.messages) {
      if (message.status !== 'running') continue;
      if (turnIds?.get(message.id) === turnId || (fallbackAll && !turnIds?.has(message.id))) message.status = status;
    }
  }

  private hasCompletedAssistantItemForTurn(thread: ThreadDetail, turnId: string, fallbackAll = false): boolean {
    const turnIds = this.messageTurnIds.get(thread.id);
    return thread.messages.some((message) => message.role === 'assistant' && message.status === 'completed'
      && (turnIds?.get(message.id) === turnId || (fallbackAll && !turnIds?.has(message.id))));
  }

  private failThread(thread: ThreadDetail, message: string): void {
    thread.error = clip(message, 500);
    thread.activeTurnId = null;
    thread.lastTurnStatus = undefined;
    for (const entry of thread.messages) if (entry.status === 'running') entry.status = 'failed';
    this.publish(thread);
    this.emitEvent({ type: 'error', message: clip(message, 500) });
  }

  private publish(thread: ThreadDetail, batchDelta = false): void {
    if (this.deletedThreads.has(thread.id)) return;
    enforceDisplayLimits(thread);
    thread.revision = { epoch: this.snapshotEpoch, sequence: ++this.snapshotSequence };
    this.remember(thread);
    if (!batchDelta) {
      this.cancelDeltaSnapshot(thread.id);
      this.emitEvent({ type: 'thread', threadId: thread.id, thread: webThreadSnapshot(thread) });
      return;
    }
    if (this.pendingDeltaSnapshots.has(thread.id) || this.threads.get(thread.id) !== thread) return;
    // Each frame carries a full conversation. Pace larger snapshots so a writable
    // local proxy socket cannot queue many seconds of duplicate history.
    const bytes = Buffer.byteLength(JSON.stringify(webThreadSnapshot(thread)));
    const delay = Math.max(MIN_DELTA_INTERVAL_MS, Math.ceil(bytes * 1000 / STREAM_SNAPSHOT_BYTES_PER_SECOND));
    const timer = setTimeout(() => {
      this.pendingDeltaSnapshots.delete(thread.id);
      if (this.threads.get(thread.id) !== thread || this.deletedThreads.has(thread.id)) return;
      this.emitEvent({ type: 'thread', threadId: thread.id, thread: webThreadSnapshot(thread) });
    }, delay);
    timer.unref();
    this.pendingDeltaSnapshots.set(thread.id, timer);
  }

  private cancelDeltaSnapshot(threadId: string): void {
    clearTimeout(this.pendingDeltaSnapshots.get(threadId));
    this.pendingDeltaSnapshots.delete(threadId);
  }

  private cancelDeltaSnapshots(): void {
    for (const timer of this.pendingDeltaSnapshots.values()) clearTimeout(timer);
    this.pendingDeltaSnapshots.clear();
  }

  private emitEvent(event: ServerEvent): void { this.emit('event', event); }

  private setStatus(state: ConnectionStatus['state'], error?: string): void {
    this.status = this.makeStatus(state, error);
    this.emitEvent({ type: 'status', status: this.getStatus() });
  }

  private makeStatus(state: ConnectionStatus['state'], error?: string): ConnectionStatus {
    return {
      state, connected: state === 'connected', transport: this.config.transport,
      label: this.config.label, cwd: this.config.cwd, ...(error ? { error: clip(error, 500) } : {}),
    };
  }

  private safeConnectionError(error: unknown, wasConnected = false): string {
    if (!wasConnected && this.config.transport === 'ssh' && this.sshFailureKind) {
      if (this.sshFailureKind === 'host-key') return 'SSH 主机密钥验证失败；请检查本机 known_hosts。';
      if (this.sshFailureKind === 'resolve') return '无法解析 SSH_HOST；请检查网络与主机名。';
      if (this.sshFailureKind === 'auth') return 'SSH 公钥认证失败；请确认使用的账户与密钥已配置。';
      return '连接 SSH 主机超时；请检查网络、地址与端口。';
    }
    if (wasConnected) {
      if (error instanceof RpcTransportError) {
        if (error.kind === 'oversized') return 'Codex app-server 返回的数据超过安全上限，连接已断开；请检查该会话历史后重试。';
        if (error.kind === 'invalid-data' || error.kind === 'invalid-envelope') return 'Codex app-server 返回了无法识别的数据，连接已断开；请检查 Codex 版本后重试。';
      }
      if (error instanceof SharedCodexConnectionError) return '本机共享 Codex app-server 连接中断；请检查本机 Codex 共享服务状态后重新连接。';
      if (error instanceof ProcessExitError) return this.processExitMessage(error, true);
      return 'Codex app-server 连接中断；请检查本机 Codex 状态后重新连接。';
    }
    if (error instanceof SharedCodexConnectionError) {
      return error.kind === 'unavailable'
        ? '本机共享 Codex app-server 不可用；请检查本机 Codex 共享服务状态和 CODEX_APP_SERVER_URL。'
        : '本机共享 Codex app-server 连接失败；请检查本机 Codex 共享服务状态后重试。';
    }
    if (error instanceof ProcessSpawnError) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return '无法启动 Codex app-server：找不到 Codex 可执行文件或工作目录；请检查 CODEX_BIN 和 CODEX_CWD。';
      if (error.code === 'EACCES') return '无法启动 Codex app-server：Codex 可执行文件或工作目录无访问权限；请检查 CODEX_BIN 和 CODEX_CWD 权限。';
      return '无法启动 Codex app-server 进程；请检查 CODEX_BIN、CODEX_CWD 和启动权限。';
    }
    if (error instanceof ProcessExitError) return this.processExitMessage(error, false);
    if (error instanceof InitializationError) {
      if (error.failure instanceof RpcTransportError && error.failure.kind === 'oversized') {
        return 'Codex app-server 初始化响应超过安全上限；请检查 Codex 数据后重试。';
      }
      if (error.failure instanceof RpcTransportError && (error.failure.kind === 'invalid-data' || error.failure.kind === 'invalid-envelope')) {
        return 'Codex app-server 初始化响应无法识别；请检查 Codex 版本后重试。';
      }
      if (error.failure instanceof RpcError) return 'Codex app-server 拒绝了初始化请求；请检查 Codex 版本并重试。';
      if (error.stage === 'initialize') return 'Codex app-server 初始化失败；请检查 Codex 版本并重试。';
      return 'Codex app-server 初始化未完成账户检查；请检查 Codex 登录状态并重试。';
    }
    if (error instanceof RpcError) return 'Codex app-server 拒绝了初始化请求；请检查 Codex 版本并重试。';
    if (error instanceof RpcTransportError) {
      if (error.kind === 'oversized') return 'Codex app-server 初始化响应超过安全上限；请检查会话数据后重试。';
      if (error.kind === 'invalid-data' || error.kind === 'invalid-envelope') return 'Codex app-server 初始化响应无法识别；请检查 Codex 版本后重试。';
      return 'Codex app-server 在初始化期间断开；请检查 Codex 状态后重试。';
    }
    return 'Codex app-server 初始化失败；请检查 CODEX_BIN、CODEX_CWD 和 Codex 安装状态。';
  }

  private processExitMessage(error: ProcessExitError, runtime: boolean): string {
    const state = error.signal && /^SIG[A-Z0-9]+$/.test(error.signal)
      ? `（信号 ${error.signal}）`
      : Number.isInteger(error.code) && error.code! > 0 && error.code! <= 255 ? `（退出码 ${error.code}）` : '';
    return runtime
      ? `Codex app-server 已退出${state}；请检查本机 Codex 状态后重新连接。`
      : `Codex app-server 启动后立即退出${state}；请检查 Codex 安装、工作目录和登录状态。`;
  }

  private throwSafeHistoryError(error: unknown): never {
    if (error instanceof RpcError && error.code === -32601) {
      throw Object.assign(new Error('此 Codex 版本不支持安全分页读取历史；请升级 Codex 后重试。'), { statusCode: 422 });
    }
    if (error instanceof RpcTransportError && error.kind === 'oversized') {
      throw Object.assign(new Error('Codex 返回的单条会话记录超过安全上限；连接已断开，完整内容仍保留在 Codex 中。'), { statusCode: 422 });
    }
    throw error;
  }

  private assertAbsolutePath(value: string, field: string): void {
    if (!value || value.length > 1000 || /[\0\r\n]/.test(value) || !value.startsWith('/')) throw Object.assign(new Error(`${field} must be an absolute path`), { statusCode: 400 });
  }

  private assertId(value: string, label: string): void {
    if (!value || value.length > 200 || /[\0\r\n/\\?#]/.test(value)) throw Object.assign(new Error(`Invalid ${label}`), { statusCode: 400 });
  }

  private rpc(): JsonRpcPeer {
    if (!this.peer || this.status.state !== 'connected' && this.status.state !== 'connecting') {
      throw Object.assign(new Error('Codex is not connected'), { statusCode: 503 });
    }
    return this.peer;
  }
}

function mapCommandStatus(value: unknown): ChatMessage['status'] {
  const status = typeof value === 'string' ? value : safeText(asRecord(value).type);
  if (status === 'inProgress' || status === 'running') return 'running';
  if (status === 'failed') return 'failed';
  if (status === 'declined' || status === 'interrupted') return 'interrupted';
  return 'completed';
}
function mapFileStatus(value: unknown): ChatMessage['status'] {
  const status = typeof value === 'string' ? value : safeText(asRecord(value).type);
  if (status === 'inProgress' || status === 'running') return 'running';
  if (status === 'failed' || status === 'declined') return 'failed';
  return 'completed';
}

