import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import type { WorkspaceDirectory, WorkspaceEntry, WorkspaceFile } from '../shared/protocol.js';

const MAX_FILE_BYTES = 256 * 1024;
const MAX_DIRECTORY_ENTRIES = 500;
const MAX_DIRECTORY_SCAN = 1000;
const MAX_PATH_CHARS = 1000;
const MAX_NAME_BYTES = 255;
const BLOCKED_DIRECTORIES = new Set(['.git', '.ssh', '.codex', '.aws', '.gnupg']);
const SAFE_DOTFILES = new Set(['.gitignore', '.editorconfig', '.gitattributes', '.dockerignore', '.prettierignore']);
let activeWorkspaceOperations = 0;

type WorkspaceError = Error & { statusCode: number };
function failure(statusCode: number, message: string): WorkspaceError {
  return Object.assign(new Error(message), { statusCode });
}

function blockedName(name: string): boolean {
  const value = name.toLocaleLowerCase('en-US');
  if (value.startsWith('.') && !SAFE_DOTFILES.has(value)) return true;
  if (BLOCKED_DIRECTORIES.has(value)) return true;
  return value === 'authorized_keys' || value === 'known_hosts' || value === '.netrc' || value === '.npmrc'
    || value === '.pypirc' || value === '.htpasswd' || value === 'password' || value === 'passwords'
    || value === 'token' || value === 'tokens' || value === 'keychain' || value === 'credentials'
    || value === 'secrets' || value === 'secret' || value === 'certificate' || value === 'certificates'
    || value === 'key' || value === 'keys' || value === 'privatekey' || value === 'private-key'
    || /^\.env(?:$|[._-])/.test(value)
    || /(?:^|[._-])(?:credential|secret|password|token|private.?key|access.?token|api.?key|certificate|keychain)(?:s)?(?:[._-]|$)/.test(value)
    || /^id_(?:rsa|ed25519|ecdsa|dsa)(?:$|[._-])/.test(value)
    || /\.(?:pem|key|p12|pfx|crt|cer|der|jks|keystore|mobileprovision|asc|gpg)$/i.test(value);
}

function checkedRelative(value: string | undefined, required: boolean): string[] {
  if (value === undefined) {
    if (required) throw failure(400, '缺少 path 参数。');
    return [];
  }
  if (value.length > MAX_PATH_CHARS || value.includes('\0') || value.includes('\\') || path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) {
    throw failure(400, '路径无效；只允许工作区内的相对路径。');
  }
  if (value === '') {
    if (required) throw failure(400, '文件 path 不能为空。');
    return [];
  }
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || Buffer.byteLength(part, 'utf8') > MAX_NAME_BYTES || /[\u0000-\u001f\u007f]/.test(part))) {
    throw failure(400, '路径无效；不允许空段、点段或控制字符。');
  }
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (blockedName(part) || SAFE_DOTFILES.has(part.toLocaleLowerCase('en-US')) && index < parts.length - 1) {
      throw failure(403, '此路径包含受保护的敏感文件或目录。');
    }
  }
  return parts;
}

function assertSafeRootName(root: string): void {
  if (root === path.parse(root).root) throw failure(403, '不允许浏览系统根目录。');
  if (root.split(path.sep).some((part) => part && (blockedName(part) || SAFE_DOTFILES.has(part.toLocaleLowerCase('en-US'))))) {
    throw failure(403, '会话工作目录位于受保护的敏感位置。');
  }
}

async function canonicalRoot(cwd: string): Promise<string> {
  if (!cwd || cwd.length > MAX_PATH_CHARS * 4 || !path.isAbsolute(cwd) || /[\0\r\n]/.test(cwd)) {
    throw failure(409, '当前会话没有可用的本机工作目录。');
  }
  assertSafeRootName(cwd);
  let root: string;
  try { root = await realpath(cwd); }
  catch { throw failure(409, '当前会话工作目录不可用。'); }
  assertSafeRootName(root);
  let configuredRootInfo;
  let rootInfo;
  try { [configuredRootInfo, rootInfo] = await Promise.all([lstat(cwd), lstat(root)]); }
  catch { throw failure(409, '当前会话工作目录不可用。'); }
  if (configuredRootInfo.isSymbolicLink() || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw failure(409, '当前会话工作目录不是安全的目录。');
  return root;
}

async function inspectPath(root: string, parts: string[], expect: 'directory' | 'file'): Promise<{ target: string; info: Awaited<ReturnType<typeof lstat>> }> {
  let current = root;
  for (let index = 0; index < parts.length; index++) {
    const name = parts[index]!;
    if (blockedName(name) || SAFE_DOTFILES.has(name.toLocaleLowerCase('en-US')) && expect === 'directory' && index === parts.length - 1) {
      throw failure(403, '此路径包含受保护的敏感文件或目录。');
    }
    current = path.join(current, name);
    let info;
    try { info = await lstat(current); }
    catch { throw failure(404, '路径不存在或不可读取。'); }
    if (info.isSymbolicLink()) throw failure(403, '不允许访问符号链接。');
    const final = index === parts.length - 1;
    if (!final && !info.isDirectory()) throw failure(404, '路径不存在或不可读取。');
    if (final && expect === 'directory' && !info.isDirectory()) throw failure(404, '目录不存在或不可读取。');
    if (final && expect === 'file' && !info.isFile()) throw failure(415, '只支持预览普通文件。');
    let resolved: string;
    try { resolved = await realpath(current); }
    catch { throw failure(404, '路径不存在或不可读取。'); }
    if (resolved !== current || !isWithin(root, resolved)) throw failure(403, '路径越过了会话工作目录边界。');
    const verified = await lstat(current).catch(() => undefined);
    if (!verified || verified.isSymbolicLink() || verified.dev !== info.dev || verified.ino !== info.ino) {
      throw failure(409, '路径在读取期间发生变化，已拒绝访问。');
    }
    if (final) return { target: current, info };
  }
  let info;
  try { info = await lstat(root); }
  catch { throw failure(409, '当前会话工作目录不可用。'); }
  return { target: root, info };
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function verifyRoot(root: string): Promise<void> {
  let resolved: string;
  let info;
  try { [resolved, info] = await Promise.all([realpath(root), lstat(root)]); }
  catch { throw failure(409, '当前会话工作目录已不可用。'); }
  if (resolved !== root || info.isSymbolicLink() || !info.isDirectory()) throw failure(409, '当前会话工作目录已变化，已拒绝读取。');
}

export async function listWorkspaceDirectory(cwd: string, relativePath?: string): Promise<WorkspaceDirectory> {
  const parts = checkedRelative(relativePath, false);
  if (activeWorkspaceOperations >= 4) throw failure(429, '文件浏览请求过多，请稍后重试。');
  activeWorkspaceOperations += 1;
  try {
  const root = await canonicalRoot(cwd);
  const { target, info } = await inspectPath(root, parts, 'directory');
  const displayPath = parts.join('/');
  let directory;
  try { directory = await opendir(target); }
  catch { throw failure(404, '目录不存在或不可读取。'); }
  const entries: WorkspaceEntry[] = [];
  let scanned = 0;
  let truncated = false;
  try {
    while (scanned < MAX_DIRECTORY_SCAN) {
      const entry = await directory.read();
      if (!entry) break;
      scanned += 1;
      const name = entry.name;
      if (!name || name === '.' || name === '..' || Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES || /[\u0000-\u001f\u007f]/.test(name) || blockedName(name)) continue;
      const entryPath = displayPath ? `${displayPath}/${name}` : name;
      if (entryPath.length > MAX_PATH_CHARS) { truncated = true; continue; }
      const absolute = path.join(target, name);
      let childInfo;
      try { childInfo = await lstat(absolute); }
      catch { continue; }
      if (childInfo.isSymbolicLink() || (!childInfo.isDirectory() && !childInfo.isFile())) continue;
      if (childInfo.isDirectory() && SAFE_DOTFILES.has(name.toLocaleLowerCase('en-US'))) continue;
      let resolved: string;
      try { resolved = await realpath(absolute); }
      catch { continue; }
      if (resolved !== absolute || !isWithin(root, resolved)) continue;
      const verified = await lstat(absolute).catch(() => undefined);
      if (!verified || verified.isSymbolicLink() || verified.dev !== childInfo.dev || verified.ino !== childInfo.ino) continue;
      if (verified.isDirectory()) entries.push({ name, path: entryPath, kind: 'directory' });
      else if (verified.isFile()) entries.push({ name, path: entryPath, kind: 'file', size: verified.size });
    }
    if (scanned >= MAX_DIRECTORY_SCAN) truncated = true;
  } finally { await directory.close().catch(() => undefined); }
  const rechecked = await inspectPath(root, parts, 'directory');
  if (rechecked.target !== target || rechecked.info.dev !== info.dev || rechecked.info.ino !== info.ino
    || rechecked.info.mtimeMs !== info.mtimeMs || rechecked.info.ctimeMs !== info.ctimeMs) {
    throw failure(409, '目录在读取期间发生变化，已拒绝返回内容。');
  }
  await verifyRoot(root);
  const after = await lstat(target).catch(() => undefined);
  if (!after || after.isSymbolicLink() || after.dev !== info.dev || after.ino !== info.ino
    || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs || !after.isDirectory()) {
    throw failure(409, '目录在读取期间发生变化，已拒绝返回内容。');
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, 'en') : a.kind === 'directory' ? -1 : 1));
  if (entries.length > MAX_DIRECTORY_ENTRIES) truncated = true;
  return { path: displayPath, entries: entries.slice(0, MAX_DIRECTORY_ENTRIES), truncated };
  } finally { activeWorkspaceOperations -= 1; }
}

export async function readWorkspaceFile(cwd: string, relativePath: string | undefined): Promise<WorkspaceFile> {
  const parts = checkedRelative(relativePath, true);
  if (activeWorkspaceOperations >= 4) throw failure(429, '文件浏览请求过多，请稍后重试。');
  activeWorkspaceOperations += 1;
  try {
    const root = await canonicalRoot(cwd);
    const { target, info } = await inspectPath(root, parts, 'file');
    if (info.size > MAX_FILE_BYTES) throw failure(413, '文件超过 256 KiB 预览上限。');
    let handle;
    try { handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)); }
    catch { throw failure(403, '文件无法安全打开或不是普通文件。'); }
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size > MAX_FILE_BYTES) {
        throw failure(409, '文件在读取期间发生变化，已拒绝返回内容。');
      }
      const bytes = Buffer.alloc(Math.min(MAX_FILE_BYTES + 1, opened.size + 1));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > MAX_FILE_BYTES) throw failure(413, '文件超过 256 KiB 预览上限。');
      const contentBytes = bytes.subarray(0, offset);
      const afterOpened = await handle.stat();
      const afterPath = await lstat(target).catch(() => undefined);
      const resolved = await realpath(target).catch(() => '');
      await verifyRoot(root);
      if (!afterPath || afterPath.isSymbolicLink() || afterOpened.dev !== opened.dev || afterOpened.ino !== opened.ino
        || afterOpened.size !== opened.size || afterOpened.mtimeMs !== opened.mtimeMs || afterOpened.ctimeMs !== opened.ctimeMs
        || afterPath.dev !== opened.dev || afterPath.ino !== opened.ino || afterPath.mtimeMs !== opened.mtimeMs || afterPath.ctimeMs !== opened.ctimeMs
        || resolved !== target || !isWithin(root, resolved)) {
        throw failure(409, '文件在读取期间发生变化，已拒绝返回内容。');
      }
      if (contentBytes.includes(0)) throw failure(415, '不支持预览二进制文件。');
      let content: string;
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(contentBytes); }
      catch { throw failure(415, '文件不是有效 UTF-8 文本，无法预览。'); }
      if (/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(content)) throw failure(415, '不支持预览二进制文件。');
      return { path: parts.join('/'), content, size: contentBytes.byteLength };
    } finally { await handle.close(); }
  } finally { activeWorkspaceOperations -= 1; }
}
