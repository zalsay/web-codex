import { lstat, mkdir, opendir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Project, ProjectList } from '../shared/protocol.js';

const MAX_DIRECTORY_SCAN = 1000;
const MAX_PROJECTS = 500;
const MAX_NAME_CHARS = 255;
const MAX_NAME_BYTES = 255;
const MAX_PATH_CHARS = 4000;
const BLOCKED_DIRECTORIES = new Set(['.git', '.ssh', '.codex', '.aws', '.gnupg']);
const SAFE_DOTFILES = new Set(['.gitignore', '.editorconfig', '.gitattributes', '.dockerignore', '.prettierignore']);
const BLOCKED_SYSTEM_ROOTS = [
  '/System', '/Library', '/Applications', '/root', '/opt', '/mnt', '/cores',
  '/etc', '/bin', '/sbin', '/usr', '/dev', '/private/etc', '/private/var/db', '/private/var/log', '/private/var/run', '/private/var/root',
];
const BLOCKED_SYSTEM_EXACT = new Set(['/Users', '/Volumes', '/home', '/private']);
let activeOperations = 0;

type ProjectError = Error & { statusCode: number };
function failure(statusCode: number, message: string): ProjectError {
  return Object.assign(new Error(message), { statusCode });
}

type Root = { configured: string; canonical: string; dev: number; ino: number };

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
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
    || /(?:^|[\s._-])(?:credential|secret|password|token|private[\s._-]?key|access[\s._-]?token|api[\s._-]?key|certificate|keychain)(?:s)?(?:[\s._-]|$)/.test(value)
    || /^id_(?:rsa|ed25519|ecdsa|dsa)(?:$|[._-])/.test(value)
    || /\.(?:pem|key|p12|pfx|crt|cer|der|jks|keystore|mobileprovision|asc|gpg)$/i.test(value);
}

function assertSafeRootName(root: string): void {
  if (root === path.parse(root).root) throw failure(403, '不允许将文件系统根目录用作项目根目录。');
  const normalized = path.resolve(root);
  if (BLOCKED_SYSTEM_EXACT.has(normalized) || BLOCKED_SYSTEM_ROOTS.some((candidate) => normalized === candidate || isWithin(candidate, normalized))) {
    throw failure(403, '不允许将系统敏感目录用作项目根目录。');
  }
  // macOS exposes its temporary area through /var -> /private/var; permit only
  // the OS-managed folders/tmp descendants, never sensitive var subdirectories.
  if (isWithin('/private/var', normalized)
    && !isWithin('/private/var/folders', normalized)
    && !isWithin('/private/var/tmp', normalized)) {
    throw failure(403, '不允许将系统敏感目录用作项目根目录。');
  }
  if (normalized.split(path.sep).some((part) => part && (blockedName(part) || SAFE_DOTFILES.has(part.toLocaleLowerCase('en-US'))))) {
    throw failure(403, '项目根目录位于受保护的敏感位置。');
  }
}

function allowedTemporaryAlias(candidate: string, resolved: string): boolean {
  return (candidate === '/tmp' && resolved === '/private/tmp')
    || (candidate === '/var' && resolved === '/private/var');
}

async function canonicalRoot(configuredRoot: string, allowHomeListing = false): Promise<Root> {
  if (!configuredRoot || configuredRoot.length > MAX_PATH_CHARS || !path.isAbsolute(configuredRoot) || /\p{Cc}/u.test(configuredRoot)) {
    throw failure(409, '项目根目录配置不可用。');
  }
  const configured = path.resolve(configuredRoot);
  const isHomeListing = allowHomeListing && configuredRoot === '/home';
  if (!isHomeListing) assertSafeRootName(configured);
  let canonical: string;
  let info;
  try { [canonical, info] = await Promise.all([realpath(configured), lstat(configured)]); }
  catch { throw failure(409, '项目根目录不存在或不可用。'); }
  if (!isHomeListing || canonical !== '/home') assertSafeRootName(canonical);
  if (info.isSymbolicLink() && !allowedTemporaryAlias(configured, canonical)) {
    throw failure(403, '不允许将符号链接用作项目根目录。');
  }
  let canonicalInfo;
  try { canonicalInfo = await lstat(canonical); }
  catch { throw failure(409, '项目根目录不存在或不可用。'); }
  let targetInfo = info;
  if (info.isSymbolicLink()) {
    try { targetInfo = await stat(configured); }
    catch { throw failure(409, '项目根目录不存在或不可用。'); }
  }
  if (!canonicalInfo.isDirectory() || canonicalInfo.isSymbolicLink() || targetInfo.dev !== canonicalInfo.dev || targetInfo.ino !== canonicalInfo.ino) {
    throw failure(409, '项目根目录不是稳定可用的目录。');
  }
  // Reject symlinked ancestors except the well-known macOS temporary aliases.
  // Node's path APIs do not expose openat/mkdirat; this check narrows, but cannot
  // eliminate, a hostile local process racing a path replacement.
  let cursor = path.parse(configured).root;
  for (const part of configured.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    let parentInfo;
    try { parentInfo = await lstat(cursor); }
    catch { throw failure(409, '项目根目录不存在或不可用。'); }
    if (!parentInfo.isSymbolicLink()) continue;
    let actual: string;
    try { actual = await realpath(cursor); }
    catch { throw failure(409, '项目根目录发生变化，已拒绝访问。'); }
    if (!allowedTemporaryAlias(cursor, actual)) throw failure(403, '项目根目录路径经过不受信任的符号链接。');
  }
  return { configured, canonical, dev: canonicalInfo.dev, ino: canonicalInfo.ino };
}

async function verifyRoot(root: Root): Promise<void> {
  let canonical: string;
  let info;
  try { [canonical, info] = await Promise.all([realpath(root.canonical), lstat(root.canonical)]); }
  catch { throw failure(409, '项目根目录已不可用。'); }
  if (canonical !== root.canonical || info.isSymbolicLink() || !info.isDirectory() || info.dev !== root.dev || info.ino !== root.ino) {
    throw failure(409, '项目根目录在操作期间发生变化，已拒绝访问。');
  }
  // Also ensure the configured alias still resolves to the same canonical root.
  let configuredCanonical: string;
  try { configuredCanonical = await realpath(root.configured); }
  catch { throw failure(409, '项目根目录在操作期间发生变化，已拒绝访问。'); }
  if (configuredCanonical !== root.canonical) throw failure(409, '项目根目录在操作期间发生变化，已拒绝访问。');
  let configuredInfo;
  try { configuredInfo = await lstat(root.configured); }
  catch { throw failure(409, '项目根目录在操作期间发生变化，已拒绝访问。'); }
  if (configuredInfo.isSymbolicLink() && !allowedTemporaryAlias(root.configured, root.canonical)) {
    throw failure(409, '项目根目录在操作期间发生变化，已拒绝访问。');
  }
  if (!configuredInfo.isSymbolicLink() && (configuredInfo.dev !== root.dev || configuredInfo.ino !== root.ino)) {
    throw failure(409, '项目根目录在操作期间发生变化，已拒绝访问。');
  }
}

function compareNames(left: Project, right: Project): number {
  const a = left.name.toLocaleLowerCase('en-US');
  const b = right.name.toLocaleLowerCase('en-US');
  if (a < b) return -1;
  if (a > b) return 1;
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

function safeEntryName(name: string): boolean {
  return Boolean(name) && name !== '.' && name !== '..'
    && Buffer.byteLength(name, 'utf8') <= MAX_NAME_BYTES
    && !/\p{Cc}/u.test(name)
    && !name.startsWith('.')
    && !blockedName(name);
}

export async function listProjects(configuredRoot: string, defaultPath: string, allowHomeListing = false): Promise<ProjectList> {
  if (activeOperations >= 4) throw failure(429, '项目目录请求过多，请稍后重试。');
  activeOperations += 1;
  try {
    const root = await canonicalRoot(configuredRoot, allowHomeListing);
    const rootName = path.basename(root.canonical);
    const projects: Project[] = [{ name: rootName, path: root.canonical }];
    const rootBefore = await lstat(root.canonical);
    if (rootBefore.isSymbolicLink() || !rootBefore.isDirectory() || rootBefore.dev !== root.dev || rootBefore.ino !== root.ino) {
      throw failure(409, '项目根目录在读取期间发生变化，已拒绝访问。');
    }
    let directory;
    try { directory = await opendir(root.canonical); }
    catch { throw failure(409, '项目根目录不可读取。'); }
    let scanned = 0;
    let truncated = false;
    try {
      while (scanned < MAX_DIRECTORY_SCAN) {
        const entry = await directory.read();
        if (!entry) break;
        scanned += 1;
        if (!safeEntryName(entry.name)) continue;
        const child = path.join(root.canonical, entry.name);
        let info;
        try { info = await lstat(child); }
        catch { continue; }
        if (info.isSymbolicLink() || !info.isDirectory()) continue;
        let resolved: string;
        try { resolved = await realpath(child); }
        catch { continue; }
        if (resolved !== child || !isWithin(root.canonical, resolved)) continue;
        const verified = await lstat(child).catch(() => undefined);
        if (!verified || verified.isSymbolicLink() || !verified.isDirectory() || verified.dev !== info.dev || verified.ino !== info.ino) continue;
        projects.push({ name: entry.name, path: resolved });
      }
      if (scanned >= MAX_DIRECTORY_SCAN) truncated = true;
    } finally { await directory.close().catch(() => undefined); }
    await verifyRoot(root);
    const rootAfter = await lstat(root.canonical).catch(() => undefined);
    if (!rootAfter || rootAfter.isSymbolicLink() || !rootAfter.isDirectory() || rootAfter.dev !== rootBefore.dev || rootAfter.ino !== rootBefore.ino
      || rootAfter.mtimeMs !== rootBefore.mtimeMs || rootAfter.ctimeMs !== rootBefore.ctimeMs) {
      throw failure(409, '项目目录列表在读取期间发生变化，已拒绝返回。');
    }
    projects.splice(1, projects.length - 1, ...projects.slice(1).sort(compareNames));
    if (projects.length > MAX_PROJECTS) truncated = true;
    return {
      root: root.canonical,
      defaultPath,
      projects: projects.slice(0, MAX_PROJECTS),
      truncated,
    };
  } finally { activeOperations -= 1; }
}

export function validateProjectName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim() || name.length > MAX_NAME_CHARS || Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES
    || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || /\p{Cc}/u.test(name)) {
    throw failure(400, '项目名称无效；请输入一个不含路径分隔符的目录名。');
  }
  if (name.startsWith('.') || blockedName(name)) throw failure(400, '项目名称不能是隐藏目录或敏感名称。');
  return name;
}

export async function createProject(configuredRoot: string, name: string): Promise<Project> {
  const safeName = validateProjectName(name);
  if (activeOperations >= 4) throw failure(429, '项目目录请求过多，请稍后重试。');
  activeOperations += 1;
  try {
    const root = await canonicalRoot(configuredRoot);
    await verifyRoot(root);
    const target = path.join(root.canonical, safeName);
    if (!isWithin(root.canonical, target) || path.dirname(target) !== root.canonical) throw failure(400, '项目名称无效。');
    try {
      await lstat(target);
      throw failure(409, '同名项目目录已存在。');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try { await mkdir(target, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw failure(409, '同名项目目录已存在。');
      throw failure(409, '无法创建项目目录；请检查项目根目录是否可用。');
    }
    let info;
    try { info = await lstat(target); }
    catch { throw failure(409, '新建目录发生变化，已拒绝返回。'); }
    let resolved: string;
    try { resolved = await realpath(target); }
    catch { throw failure(409, '新建目录发生变化，已拒绝返回。'); }
    if (info.isSymbolicLink() || !info.isDirectory() || resolved !== target || !isWithin(root.canonical, resolved)) {
      throw failure(409, '新建目录发生变化，已拒绝返回。');
    }
    const verified = await lstat(target).catch(() => undefined);
    await verifyRoot(root);
    if (!verified || verified.isSymbolicLink() || !verified.isDirectory() || verified.dev !== info.dev || verified.ino !== info.ino) {
      throw failure(409, '新建目录发生变化，已拒绝返回。');
    }
    return { name: safeName, path: resolved };
  } finally { activeOperations -= 1; }
}
