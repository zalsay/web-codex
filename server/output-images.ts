import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_SOURCE_CHARS = 4096;
const MAX_NAME_BYTES = 255;
const MAX_ACTIVE_READS = 4;
const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};
let activeReads = 0;

type ImageError = Error & { statusCode: number };
type FileRoot = { alias: string; canonical: string };

function failure(statusCode: number, message: string): ImageError {
  return Object.assign(new Error(message), { statusCode });
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function unescapeMarkdown(value: string): string {
  return value.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~ ])/g, '$1');
}

function sourceVariants(value: string): Set<string> {
  const trimmed = unescapeMarkdown(value.trim());
  const variants = new Set([trimmed]);
  try { variants.add(decodeURIComponent(trimmed)); } catch { /* Invalid escapes remain exact-only and fail path parsing later. */ }
  return variants;
}

function imageExtension(value: string): boolean {
  let pathname = value.split(/[?#]/, 1)[0] ?? value;
  if (/^file:/i.test(pathname)) pathname = pathname.replace(/^file:\/\/\/(?:localhost\/)?/i, '');
  else if (/^[a-z][a-z\d+.-]*:/i.test(pathname)) pathname = pathname.slice(pathname.indexOf(':') + 1);
  try { pathname = decodeURIComponent(pathname); } catch { /* Keep raw extension check; path parsing will reject bad escapes. */ }
  return Object.hasOwn(IMAGE_MIME_BY_EXTENSION, path.posix.extname(pathname).toLowerCase());
}

function withoutCode(text: string): string {
  const lines = text.split(/(?<=\n)/);
  let fenced: { marker: string; length: number } | undefined;
  let result = lines.map((line) => {
    const content = line.replace(/[\r\n]+$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(content)?.[1];
    if (fenced) {
      if (marker?.[0] === fenced.marker && marker.length >= fenced.length && new RegExp(`^ {0,3}${fenced.marker === '`' ? '`' : '~'}{${fenced.length},}\\s*$`).test(content)) fenced = undefined;
      return line.replace(/[^\r\n]/g, ' ');
    }
    if (marker) {
      fenced = { marker: marker[0]!, length: marker.length };
      return line.replace(/[^\r\n]/g, ' ');
    }
    if (/^(?: {4,}|\t)/.test(content)) return line.replace(/[^\r\n]/g, ' ');
    return line;
  }).join('');

  const runs = new Map<number, number[]>();
  for (let index = 0; index < result.length;) {
    if (result[index] === '\\') { index += Math.min(2, result.length - index); continue; }
    if (result[index] !== '`') { index += 1; continue; }
    const start = index;
    while (result[index] === '`') index += 1;
    const length = index - start;
    const positions = runs.get(length) ?? [];
    positions.push(start);
    runs.set(length, positions);
  }
  const ranges: Array<{ start: number; end: number }> = [];
  for (const [length, positions] of runs) {
    for (let index = 0; index + 1 < positions.length; index += 2) ranges.push({ start: positions[index]!, end: positions[index + 1]! + length });
  }
  if (!ranges.length) return result;
  ranges.sort((left, right) => left.start - right.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  const characters = result.split('');
  for (const { start, end } of merged) {
    for (let index = start; index < end; index++) if (characters[index] !== '\n' && characters[index] !== '\r') characters[index] = ' ';
  }
  return characters.join('');
}

function bracketPairs(text: string): Map<number, number> {
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '\\') { index += 1; continue; }
    if (text[index] === '[') stack.push(index);
    else if (text[index] === ']' && stack.length) {
      const opening = stack.pop()!;
      pairs.set(opening, index);
      pairs.set(index, opening);
    }
  }
  return pairs;
}

function parseInlineDestination(text: string, opening: number, scanLimit = MAX_SOURCE_CHARS): { destination: string; end: number; scanned: number } | undefined {
  let index = opening + 1;
  while (/[\t\n\r ]/.test(text[index] ?? '')) index += 1;
  if (index - opening > scanLimit) return undefined;
  let destination = '';
  if (text[index] === '<') {
    index += 1;
    let closed = false;
    for (; index < text.length && index - opening <= scanLimit; index++) {
      const character = text[index]!;
      if (character === '\\' && index + 1 < text.length) { destination += character + text[++index]!; continue; }
      if (character === '>') { closed = true; index += 1; break; }
      if (character === '\n' || character === '\r' || character === '<') return undefined;
      destination += character;
    }
    if (!closed) return undefined;
  } else {
    let nestedParens = 0;
    for (; index < text.length && index - opening <= scanLimit; index++) {
      const character = text[index]!;
      if (character === '\\' && index + 1 < text.length) { destination += character + text[++index]!; continue; }
      if (/[\t\n\r ]/.test(character)) break;
      if (character === '(') {
        nestedParens += 1;
        if (nestedParens > 8) return undefined;
        destination += character;
      } else if (character === ')') {
        if (nestedParens === 0) break;
        nestedParens -= 1;
        destination += character;
      } else destination += character;
    }
    if (nestedParens !== 0) return undefined;
  }
  if (!destination) return undefined;
  while (/[\t\n\r ]/.test(text[index] ?? '') && index - opening <= scanLimit) index += 1;
  if (text[index] === ')') return { destination: unescapeMarkdown(destination), end: index + 1, scanned: index + 1 - opening };
  if (text[index] !== '"' && text[index] !== "'" && text[index] !== '(') return undefined;
  const closing = text[index] === '(' ? ')' : text[index]!;
  index += 1;
  for (; index < text.length && index - opening <= scanLimit; index++) {
    if (text[index] === '\\') { index += 1; continue; }
    if (text[index] === closing) { index += 1; break; }
  }
  while (/[\t\n\r ]/.test(text[index] ?? '') && index - opening <= scanLimit) index += 1;
  return text[index] === ')' ? { destination: unescapeMarkdown(destination), end: index + 1, scanned: index + 1 - opening } : undefined;
}

function referenceDefinitions(text: string): Map<string, string> {
  const definitions = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^ {0,3}\[([^\]]+)\]:\s*(?:<([^>\r\n]+)>|(\S+))/.exec(line);
    if (!match) continue;
    const label = match[1]!.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
    definitions.set(label, unescapeMarkdown(match[2] ?? match[3]!));
  }
  return definitions;
}

/** Extracts only destinations in Markdown image nodes or links to supported image files. */
export function extractMarkdownImageSources(markdown: string): string[] {
  const text = withoutCode(markdown);
  const definitions = referenceDefinitions(text);
  const pairs = bracketPairs(text);
  const sources = new Set<string>();
  let parseBudget = 100_000;
  let lineStart = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '\n') { lineStart = index + 1; continue; }
    const image = text[index] === '!' && text[index + 1] === '[';
    if (text[index] !== '[' && !image) continue;
    if (!image && text[index - 1] === '!') continue;
    const opening = image ? index + 1 : index;
    const close = pairs.get(opening);
    if (close === undefined) continue;
    const next = text[close + 1];
    if (next === ':' && index - lineStart <= 3 && /^ *$/.test(text.slice(lineStart, index))) continue;
    if (next === '(') {
      if (parseBudget <= 0) break;
      const parsed = parseInlineDestination(text, close + 1, parseBudget);
      if (parsed) parseBudget -= parsed.scanned;
      else parseBudget -= Math.min(parseBudget, MAX_SOURCE_CHARS);
      if (parsed && (image || imageExtension(parsed.destination))) sources.add(parsed.destination);
      continue;
    }
    let reference = '';
    if (next === '[') {
      const refClose = pairs.get(close + 1);
      if (refClose === undefined) continue;
      if (close + 1 - (opening + 1) > 999 || refClose - close - 2 > 999) continue;
      const label = text.slice(opening + 1, close).replace(/\\([\[\]])/g, '$1').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
      reference = text.slice(close + 2, refClose).trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US') || label;
    } else if (definitions.size && close - opening <= 1000) {
      const label = text.slice(opening + 1, close).replace(/\\([\[\]])/g, '$1').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
      if (definitions.has(label)) reference = label;
    }
    if (reference) {
      const destination = definitions.get(reference);
      if (destination && (image || imageExtension(destination))) sources.add(destination);
    }
  }
  return [...sources];
}

export function messageReferencesImage(markdown: string, requestedSource: string): boolean {
  const requested = sourceVariants(requestedSource);
  for (const source of extractMarkdownImageSources(markdown)) {
    const candidates = sourceVariants(source);
    for (const value of candidates) if (requested.has(value)) return true;
  }
  return false;
}

function decodedSourcePath(source: string): { value: string; absolute: boolean } {
  if (!source || source.length > MAX_SOURCE_CHARS || /[\u0000-\u001f\u007f\\]/.test(source)) throw failure(400, '图片路径无效。');
  let value = source.trim();
  let absolute = false;
  if (/^file:/i.test(value)) {
    const match = /^file:\/\/\/(.*)$/i.exec(value);
    if (!match || /[?#]/.test(match[1]!)) throw failure(400, '仅支持无主机名的本地 file 图片路径。');
    value = `/${match[1]!}`;
    absolute = true;
  } else if (/^sandbox:/i.test(value)) {
    const match = /^sandbox:(\/.*)$/i.exec(value);
    if (!match || /[?#]/.test(match[1]!)) throw failure(400, 'sandbox 图片必须是本地绝对路径。');
    value = match[1]!;
    absolute = true;
  } else if (/^[a-z][a-z\d+.-]*:/i.test(value)) {
    throw failure(400, '不支持远程或非本地图片来源。');
  } else absolute = path.posix.isAbsolute(value);

  try { value = decodeURIComponent(value); }
  catch { throw failure(400, '图片路径编码无效。'); }
  if (!absolute && value.startsWith('./')) value = value.slice(2);
  if (/[\u0000-\u001f\u007f\\]/.test(value) || /^[A-Za-z]:\//.test(value)) throw failure(400, '图片路径无效。');
  const parts = value.split('/');
  if (absolute && value.startsWith('/')) parts.shift();
  if ((absolute && !value.startsWith('/')) || parts.length === 0 || parts.some((part) => !part || part === '.' || part === '..'
    || Buffer.byteLength(part, 'utf8') > MAX_NAME_BYTES || part.startsWith('.') || blockedSensitiveName(part))) {
    throw failure(403, '图片路径包含受保护的位置或不安全的路径段。');
  }
  if (value.length > MAX_SOURCE_CHARS) throw failure(400, '图片路径过长。');
  return { value, absolute };
}

function blockedSensitiveName(name: string): boolean {
  const value = name.toLocaleLowerCase('en-US');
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

function safeRootName(root: string): void {
  if (root === path.parse(root).root || root.split(path.sep).some((part) => part && (part.startsWith('.') || blockedSensitiveName(part)))) {
    throw failure(403, '此会话工作目录不允许读取图片。');
  }
}

async function canonicalWorkspaceRoot(cwd: string): Promise<string> {
  if (!cwd || cwd.length > MAX_SOURCE_CHARS || !path.isAbsolute(cwd) || /[\0\r\n]/.test(cwd)) throw failure(409, '会话没有可用的本机工作目录。');
  safeRootName(cwd);
  let canonical: string;
  let configuredInfo;
  let rootInfo;
  try { [canonical, configuredInfo] = await Promise.all([realpath(cwd), lstat(cwd)]); }
  catch { throw failure(409, '会话工作目录不可用。'); }
  try { rootInfo = await lstat(canonical); }
  catch { throw failure(409, '会话工作目录不可用。'); }
  safeRootName(canonical);
  if (configuredInfo.isSymbolicLink() || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw failure(409, '会话工作目录不是安全的目录。');
  return canonical;
}

async function trustedRoots(cwd: string): Promise<FileRoot[]> {
  const workspace = await canonicalWorkspaceRoot(cwd);
  const roots: FileRoot[] = [{ alias: path.resolve(cwd), canonical: workspace }];
  const tempAliases = new Set([os.tmpdir(), '/tmp', '/private/tmp'].map((value) => path.resolve(value)));
  for (const alias of tempAliases) {
    try {
      const canonical = await realpath(alias);
      const info = await lstat(canonical);
      if (!info.isDirectory() || info.isSymbolicLink() || canonical === path.parse(canonical).root) continue;
      safeRootName(canonical);
      roots.push({ alias, canonical });
    } catch { /* An unavailable platform-specific temp alias is simply not trusted. */ }
  }
  roots.sort((left, right) => right.alias.length - left.alias.length);
  return roots;
}

function magicMime(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

async function verifyRoot(root: string): Promise<void> {
  let resolved: string;
  let info;
  try { [resolved, info] = await Promise.all([realpath(root), lstat(root)]); }
  catch { throw failure(409, '图片根目录已不可用。'); }
  if (resolved !== root || info.isSymbolicLink() || !info.isDirectory()) throw failure(409, '图片根目录已变化，已拒绝读取。');
}

async function inspectTarget(root: string, target: string): Promise<{ info: Awaited<ReturnType<typeof lstat>>; parts: string[] }> {
  if (!isInside(root, target) || target === root) throw failure(403, '图片路径不在允许的会话或临时目录内。');
  const parts = path.relative(root, target).split(path.sep);
  let current = root;
  let finalInfo: Awaited<ReturnType<typeof lstat>> | undefined;
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]!);
    let info;
    try { info = await lstat(current); }
    catch { throw failure(404, '图片不存在或不可读取。'); }
    if (info.isSymbolicLink()) throw failure(403, '不允许读取符号链接图片。');
    const final = index === parts.length - 1;
    if (!final && !info.isDirectory()) throw failure(404, '图片不存在或不可读取。');
    if (final && !info.isFile()) throw failure(415, '仅支持普通图片文件。');
    let resolved: string;
    try { resolved = await realpath(current); }
    catch { throw failure(404, '图片不存在或不可读取。'); }
    if (resolved !== current || !isInside(root, resolved)) throw failure(403, '图片路径越过了允许的目录边界。');
    const verified = await lstat(current).catch(() => undefined);
    if (!verified || verified.isSymbolicLink() || verified.dev !== info.dev || verified.ino !== info.ino) throw failure(409, '图片路径在读取期间发生变化。');
    if (final) finalInfo = info;
  }
  if (!finalInfo) throw failure(404, '图片不存在或不可读取。');
  return { info: finalInfo, parts };
}

export async function readOutputImage(cwd: string, source: string): Promise<{ bytes: Buffer; mimeType: string }> {
  if (activeReads >= MAX_ACTIVE_READS) throw failure(429, '图片读取请求过多，请稍后重试。');
  activeReads += 1;
  try {
    const decoded = decodedSourcePath(source);
    const roots = await trustedRoots(cwd);
    let matched: { root: string; target: string } | undefined;
    if (!decoded.absolute) {
      const root = roots.find((candidate) => candidate.alias === path.resolve(cwd));
      if (root) matched = { root: root.canonical, target: path.resolve(root.canonical, decoded.value) };
    } else {
      const inputPath = path.resolve(decoded.value);
      for (const candidate of roots) {
        const alias = path.resolve(candidate.alias);
        const canonical = path.resolve(candidate.canonical);
        const sourceRoot = isInside(alias, inputPath) ? alias : isInside(canonical, inputPath) ? canonical : undefined;
        if (!sourceRoot) continue;
        const relative = path.relative(sourceRoot, inputPath);
        matched = { root: candidate.canonical, target: path.resolve(candidate.canonical, relative) };
        break;
      }
    }
    if (!matched || !isInside(matched.root, matched.target)) throw failure(403, '图片路径不在允许的会话或临时目录内。');
    const ext = path.extname(matched.target).toLowerCase();
    const expectedMime = IMAGE_MIME_BY_EXTENSION[ext];
    if (!expectedMime) throw failure(415, '仅支持 PNG、JPEG、GIF 和 WebP 图片。');
    const inspected = await inspectTarget(matched.root, matched.target);
    if (inspected.info.size > MAX_IMAGE_BYTES) throw failure(413, '图片超过 20 MiB 大小上限。');
    let handle;
    try { handle = await open(matched.target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)); }
    catch { throw failure(403, '图片无法安全打开。'); }
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== inspected.info.dev || opened.ino !== inspected.info.ino || opened.size > MAX_IMAGE_BYTES) {
        throw failure(opened.size > MAX_IMAGE_BYTES ? 413 : 409, '图片在读取期间发生变化，已拒绝读取。');
      }
      const bytes = Buffer.alloc(opened.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > MAX_IMAGE_BYTES) throw failure(413, '图片超过 20 MiB 大小上限。');
      const content = bytes.subarray(0, offset);
      const afterOpened = await handle.stat();
      const afterPath = await lstat(matched.target).catch(() => undefined);
      const resolved = await realpath(matched.target).catch(() => '');
      await verifyRoot(matched.root);
      if (!afterPath || afterPath.isSymbolicLink() || afterOpened.dev !== opened.dev || afterOpened.ino !== opened.ino
        || afterOpened.size !== opened.size || afterOpened.mtimeMs !== opened.mtimeMs || afterOpened.ctimeMs !== opened.ctimeMs
        || afterPath.dev !== opened.dev || afterPath.ino !== opened.ino || afterPath.size !== opened.size
        || afterPath.mtimeMs !== opened.mtimeMs || afterPath.ctimeMs !== opened.ctimeMs
        || resolved !== matched.target || !isInside(matched.root, resolved)) throw failure(409, '图片在读取期间发生变化，已拒绝返回内容。');
      const actualMime = magicMime(content);
      if (!actualMime || actualMime !== expectedMime) throw failure(415, '图片内容与文件扩展名不匹配或格式不受支持。');
      return { bytes: content, mimeType: actualMime };
    } finally { await handle.close(); }
  } finally { activeReads -= 1; }
}
