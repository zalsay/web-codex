import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_BYTES = 1024 * 1024;

export const VISUALIZATION_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";

export async function readVisualization(source: string): Promise<string> {
  const directory = path.join(os.homedir(), 'visualizations');
  const name = path.basename(source);
  if (!/^[a-z0-9][a-z0-9-]{0,119}\.html$/.test(name) || source !== path.join(directory, name)) {
    throw Object.assign(new Error('可视化文件必须位于当前账号的 visualizations 目录。'), { statusCode: 403 });
  }
  const info = await lstat(directory).catch(() => null);
  if (!info?.isDirectory() || await realpath(directory).catch(() => null) !== directory || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) {
    throw Object.assign(new Error('可视化目录不可用。'), { statusCode: 404 });
  }
  const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) throw Object.assign(new Error('可视化文件不可用。'), { statusCode: 404 });
  try {
    const details = await file.stat();
    if (!details.isFile() || details.uid !== info.uid || details.nlink !== 1 || (details.mode & 0o022) !== 0) {
      throw Object.assign(new Error('只能显示当前账号拥有的普通可视化文件。'), { statusCode: 403 });
    }
    const bytes = Buffer.alloc(Math.min(details.size + 1, MAX_BYTES + 1));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > MAX_BYTES || details.size > MAX_BYTES || bytesRead !== details.size) {
      throw Object.assign(new Error('可视化文件过大或仍在写入。'), { statusCode: 413 });
    }
    return bytes.subarray(0, bytesRead).toString('utf8');
  } finally {
    await file.close();
  }
}

export function visualizationDocument(fragment: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>
    :root { color-scheme: light dark; --background: light-dark(#fff,#1c1d20); --foreground: light-dark(#25262a,#e6e7eb); --viz-series-1: light-dark(#315fb3,#8db5ff); --viz-series-2: light-dark(#13776d,#76d0c4); --viz-series-5: light-dark(#9b591f,#f5b47a); --viz-series-6: light-dark(#794da8,#cba7f4); }
    body { margin: 0; padding: 12px; font: 14px/1.45 system-ui, sans-serif; color: var(--foreground); background: var(--background); }
    h2, h3 { margin: 0; line-height: 1.3; }
    select, button { max-width: 100%; font: inherit; }
    .text-small { font-size: 12px; }
    .tabular-nums { font-variant-numeric: tabular-nums; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  </style></head><body>${fragment}<script>
    new ResizeObserver(() => {
      parent.postMessage({ type: 'codex-visualization-height', height: Math.ceil(document.body.getBoundingClientRect().height) }, '*');
    }).observe(document.body);
  </script></body></html>`;
}
