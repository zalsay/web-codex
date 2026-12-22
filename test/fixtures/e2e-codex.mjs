#!/usr/bin/env node

// Minimal Codex 0.163 app-server JSON-RPC fixture for the HTTP/SSE E2E test.
// Keep the fixture deliberately strict: unsafe thread/turn policies or a
// transformed natural-language prompt must fail the API request, not pass
// unnoticed as a fake successful conversation.

import readline from 'node:readline';

const threadId = 'thread-e2e-163';
const sessionId = 'session-e2e-163';
const model = 'gpt-5-codex';
const cwdDefault = process.cwd();
const turns = new Map();
let thread;
let activeApprovalId = null;
let requestSequence = 0;

// The real Codex wire protocol omits the JSON-RPC version, including requests.
const write = ({ jsonrpc: _version, ...message }) => process.stdout.write(`${JSON.stringify(message)}\n`);
const respond = (id, result) => write({ jsonrpc: '2.0', id, result });
const fail = (id, error) => write({ jsonrpc: '2.0', id, error: { code: -32000, message: String(error).slice(0, 400) } });
const notify = (method, params) => write({ jsonrpc: '2.0', method, params });

function requirePolicy(params, kind) {
  const approvalPolicy = params.approvalPolicy;
  const reviewer = params.approvalsReviewer;
  const sandbox = kind === 'turn' ? params.sandboxPolicy : params.sandbox;
  if (approvalPolicy === 'never') {
    if (reviewer !== undefined) throw new Error(`${kind} must not set a reviewer for full-access`);
    const allowed = kind === 'turn' ? sandbox?.type === 'dangerFullAccess' : sandbox === 'danger-full-access';
    if (!allowed) throw new Error(`${kind} must use the danger-full-access sandbox`);
    return 'full-access';
  }
  if (approvalPolicy !== 'on-request') throw new Error(`${kind} must use a supported approval policy`);
  if (reviewer !== 'user') throw new Error(`${kind} must route on-request approvals to user`);
  const allowed = kind === 'turn' ? sandbox?.type === 'workspaceWrite' : sandbox === 'workspace-write';
  if (!allowed) throw new Error(`${kind} must use the workspace-write sandbox`);
  return 'on-request';
}

function makeThread(cwd = cwdDefault, preview = '') {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: threadId,
    cliVersion: '0.163.0',
    createdAt: now,
    updatedAt: now,
    recencyAt: now,
    cwd,
    ephemeral: false,
    forkedFromId: null,
    gitInfo: null,
    historyMode: 'paginated',
    model,
    modelProvider: 'openai',
    name: null,
    originator: 'appServer',
    parentThreadId: null,
    path: null,
    preview,
    projectId: null,
    reasoningEffort: null,
    sessionId,
    source: 'appServer',
    status: { type: 'idle' },
    turns: [],
  };
}

function makeTurn(id, status, items = []) {
  return {
    id,
    items,
    itemsView: 'full',
    rootTurnId: id,
    startedAt: Math.floor(Date.now() / 1000),
    completedAt: status === 'inProgress' ? null : Math.floor(Date.now() / 1000),
    status,
  };
}

function addTurn(turn) {
  turns.set(turn.id, turn);
  if (thread) {
    thread.turns = [...turns.values()];
    thread.updatedAt = Math.floor(Date.now() / 1000);
  }
}

function ensurePrompt(params) {
  const input = params.input;
  if (!Array.isArray(input) || input.length !== 1 || input[0]?.type !== 'text' || typeof input[0]?.text !== 'string') {
    throw new Error('turn/start must receive one plain text input; shell commands are not user prompts');
  }
  const prompt = input[0].text;
  if (prompt === '请检查本地项目') return prompt;
  if (prompt.includes('天气')) {
    if (prompt !== '请用中文回答：今天的天气如何？') throw new Error('Chinese natural-language prompt changed in transit');
  } else if (prompt !== '请停止这个任务') {
    throw new Error(`unexpected prompt: ${prompt}`);
  }
  return prompt;
}

function completeDirectTurn(turnId, prompt) {
  const turn = turns.get(turnId);
  if (!turn || turn.status !== 'inProgress') throw new Error('direct completion arrived for a non-active turn');
  const agentItem = { id: `assistant-${turnId}`, type: 'agentMessage', text: `模拟器已按${prompt === '请检查本地项目' ? '完全授权' : '请求权限'}完成。` };
  notify('item/started', { threadId, turnId, startedAtMs: Date.now(), item: { ...agentItem, text: '' } });
  notify('item/agentMessage/delta', { threadId, turnId, itemId: agentItem.id, delta: agentItem.text });
  notify('item/completed', { threadId, turnId, completedAtMs: Date.now(), item: agentItem });
  const completed = makeTurn(turnId, 'completed', [...turn.items, agentItem]);
  addTurn(completed);
  thread.status = { type: 'idle' };
  notify('turn/completed', { threadId, turn: completed });
}

function beginApproval(turnId) {
  const itemId = `command-${turnId}`;
  const requestId = `approval-request-${++requestSequence}`;
  activeApprovalId = requestId;
  write({
    jsonrpc: '2.0',
    id: requestId,
    method: 'item/commandExecution/requestApproval',
    params: {
      itemId,
      approvalId: null,
      command: "printf 'fixture approval'",
      commandActions: null,
      cwd: thread.cwd,
      environmentId: null,
      kind: 'command',
      networkApprovalContext: null,
      proposedExecpolicyAmendment: null,
      proposedNetworkPolicyAmendments: null,
      reason: null,
      startedAtMs: Date.now(),
      threadId,
      turnId,
    },
  });
}

function completeApprovedTurn(turnId) {
  const turn = turns.get(turnId);
  if (!turn || turn.status !== 'inProgress') throw new Error('approval arrived for a non-active turn');
  const command = {
    id: `command-${turnId}`,
    type: 'commandExecution',
    command: "printf 'fixture approval'",
    cwd: thread.cwd,
    status: 'completed',
    exitCode: 0,
    aggregatedOutput: 'fixture approval',
  };
  notify('item/started', { threadId, turnId, startedAtMs: Date.now(), item: command });
  notify('item/commandExecution/outputDelta', {
    threadId,
    turnId,
    itemId: command.id,
    delta: 'fixture approval',
  });
  notify('item/completed', { threadId, turnId, completedAtMs: Date.now(), item: command });

  const agentItem = { id: `assistant-${turnId}`, type: 'agentMessage', text: '模拟器已收到中文问题；审批通过后才继续。' };
  notify('item/started', { threadId, turnId, startedAtMs: Date.now(), item: { ...agentItem, text: '' } });
  notify('item/agentMessage/delta', {
    threadId,
    turnId,
    itemId: agentItem.id,
    delta: '模拟器已收到中文问题；',
  });
  notify('item/agentMessage/delta', {
    threadId,
    turnId,
    itemId: agentItem.id,
    delta: '审批通过后才继续。',
  });
  notify('item/completed', { threadId, turnId, completedAtMs: Date.now(), item: agentItem });

  const completed = makeTurn(turnId, 'completed', [
    ...turn.items,
    command,
    agentItem,
  ]);
  addTurn(completed);
  thread.status = { type: 'idle' };
  notify('turn/completed', { threadId, turn: completed });
}

function interruptTurn(turnId) {
  const turn = turns.get(turnId);
  if (!turn || turn.status !== 'inProgress') throw new Error('turn/interrupt did not target an active turn');
  const interrupted = makeTurn(turnId, 'interrupted', turn.items);
  addTurn(interrupted);
  thread.status = { type: 'idle' };
  notify('turn/completed', { threadId, turn: interrupted });
}

async function handle(message) {
  if (message.method === 'initialized') return;
  if (message.id === undefined && message.method) return;
  const { id, method, params = {} } = message;
  try {
    switch (method) {
      case 'initialize':
        if (!params.clientInfo?.name || !params.clientInfo?.version) throw new Error('initialize missing clientInfo');
        respond(id, {
          codexHome: '/tmp/codex-e2e-fixture',
          platformFamily: 'unix',
          platformOs: 'darwin',
          userAgent: 'codex-cli 0.163.0',
        });
        break;
      case 'account/read':
        respond(id, { account: null, requiresOpenaiAuth: false });
        break;
      case 'thread/start': {
        const permissionMode = requirePolicy(params, 'thread');
        const cwd = params.cwd ?? cwdDefault;
        if (!cwd.startsWith('/')) throw new Error('thread/start cwd must be absolute');
        thread = makeThread(cwd);
        turns.clear();
        respond(id, {
          approvalPolicy: params.approvalPolicy,
          approvalsReviewer: params.approvalsReviewer,
          cwd,
          model,
          modelProvider: 'openai',
          reasoningEffort: null,
          sandbox: permissionMode === 'full-access' ? { type: 'dangerFullAccess' } : { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false },
          thread,
        });
        break;
      }
      case 'thread/list':
        if (!params.sourceKinds?.includes('appServer')) throw new Error('thread/list must include this client\'s own saved app-server sessions');
        respond(id, { data: thread ? [thread] : [], nextCursor: null, backwardsCursor: null });
        break;
      case 'thread/read':
      case 'thread/resume': {
        const permissionMode = method === 'thread/resume' ? requirePolicy(params, 'thread') : 'on-request';
        if (!thread || params.threadId !== threadId) throw new Error('unknown thread');
        respond(id, {
          approvalPolicy: method === 'thread/resume' ? params.approvalPolicy : 'on-request',
          approvalsReviewer: method === 'thread/resume' ? params.approvalsReviewer : 'user',
          cwd: thread.cwd,
          model,
          modelProvider: 'openai',
          reasoningEffort: null,
          sandbox: permissionMode === 'full-access' ? { type: 'dangerFullAccess' } : { type: 'workspaceWrite', writableRoots: [thread.cwd], networkAccess: false },
          thread: { ...thread, turns: params.excludeTurns ? [] : [...turns.values()] },
          turnsBackwardsCursor: null,
          itemsBackwardsCursor: null,
        });
        break;
      }
      case 'thread/turns/list':
        if (!thread || params.threadId !== threadId) throw new Error('unknown thread');
        {
          const sortedTurns = params.sortDirection === 'desc' ? [...turns.values()].reverse() : [...turns.values()];
          const offset = Number(params.cursor ?? 0);
          const page = sortedTurns.slice(offset, offset + (params.limit ?? sortedTurns.length));
          const data = params.itemsView === 'notLoaded' ? page.map(({ items: _items, ...turn }) => turn) : page;
          const nextCursor = offset + page.length < sortedTurns.length ? String(offset + page.length) : null;
          respond(id, { data, nextCursor, backwardsCursor: null });
        }
        break;
      case 'thread/items/list': {
        if (!thread || params.threadId !== threadId) throw new Error('unknown thread');
        const selectedTurns = [...turns.values()].filter((turn) => !params.turnId || turn.id === params.turnId);
        const items = selectedTurns.flatMap((turn) => turn.items.map((item) => ({ item, turnId: turn.id })));
        const sortedItems = params.sortDirection === 'desc' ? items.reverse() : items;
        const offset = Number(params.cursor ?? 0);
        const page = sortedItems.slice(offset, offset + (params.limit ?? sortedItems.length));
        respond(id, { data: page, nextCursor: offset + page.length < sortedItems.length ? String(offset + page.length) : null, backwardsCursor: null });
        break;
      }
      case 'turn/start': {
        if (!thread || params.threadId !== threadId) throw new Error('unknown thread');
        const permissionMode = requirePolicy(params, 'turn');
        const prompt = ensurePrompt(params);
        const turnId = `turn-${++requestSequence}`;
        const userItem = {
          id: `user-${turnId}`,
          type: 'userMessage',
          content: [{ type: 'text', text: prompt }],
        };
        const turn = makeTurn(turnId, 'inProgress', [userItem]);
        addTurn(turn);
        thread.preview ||= prompt;
        thread.status = { type: 'active', activeFlags: [] };
        respond(id, { turn });
        notify('turn/started', { threadId, turn });
        notify('item/started', { threadId, turnId, startedAtMs: Date.now(), item: userItem });
        notify('item/completed', { threadId, turnId, completedAtMs: Date.now(), item: userItem });
        if (permissionMode === 'on-request' && prompt !== '请停止这个任务') beginApproval(turnId);
        else if (prompt === '请停止这个任务') notify('item/started', {
          threadId,
          turnId,
          startedAtMs: Date.now(),
          item: { id: `assistant-${turnId}`, type: 'agentMessage', text: '' },
        });
        else completeDirectTurn(turnId, prompt);
        break;
      }
      case 'turn/interrupt': {
        if (!thread || params.threadId !== threadId) throw new Error('unknown thread');
        interruptTurn(params.turnId);
        respond(id, {});
        break;
      }
      default:
        throw new Error(`unsupported app-server method: ${String(method)}`);
    }
  } catch (error) {
    fail(id, error instanceof Error ? error.message : error);
  }
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    process.stderr.write('fixture received invalid JSON\n');
    process.exitCode = 1;
    return;
  }

  if (message.id !== undefined && message.method === undefined) {
    if (message.id !== activeApprovalId) {
      process.stderr.write(`unexpected response id: ${String(message.id)}\n`);
      process.exitCode = 1;
      return;
    }
    const decision = message.result?.decision;
    if (decision !== 'accept') {
      process.stderr.write(`approval must be a one-time accept, got ${JSON.stringify(message.result)}\n`);
      process.exitCode = 1;
      return;
    }
    const approvalId = activeApprovalId;
    activeApprovalId = null;
    const turnId = `turn-${requestSequence - 1}`;
    if (!approvalId || !turnId) {
      process.stderr.write('approval did not match an active turn\n');
      process.exitCode = 1;
      return;
    }
    completeApprovedTurn(turnId);
    return;
  }

  void handle(message);
});
