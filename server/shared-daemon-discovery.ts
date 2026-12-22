import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const CODEX_DEFAULT_SOCKET_RELATIVE_PATH = path.join('app-server-control', 'app-server-control.sock');

export type SharedAppServerEndpoint = { kind: 'default' } | { kind: 'path'; socketPath: string };

export class SharedDaemonDiscoveryError extends Error {
  constructor() {
    super('Shared Codex app-server socket is unavailable');
    this.name = 'SharedDaemonDiscoveryError';
  }
}

export function parseSharedAppServerUrl(value: string): SharedAppServerEndpoint {
  if (value === 'unix://') return { kind: 'default' };
  if (!value.startsWith('unix://')) throw new Error('Unsupported app-server URL');
  const socketPath = value.slice('unix://'.length);
  if (!path.posix.isAbsolute(socketPath) || socketPath === '/' || /[\0\r\n]/.test(socketPath)) {
    throw new Error('Invalid Unix socket path');
  }
  return { kind: 'path', socketPath };
}

export async function resolveSharedCodexSocketPath(
  appServerUrl = 'unix://',
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  let requestedPath: string;
  try {
    const endpoint = parseSharedAppServerUrl(appServerUrl);
    if (endpoint.kind === 'path') requestedPath = endpoint.socketPath;
    else {
      const configuredHome = env.CODEX_HOME?.trim();
      const codexHome = await realpath(configuredHome || path.join(os.homedir(), '.codex'));
      requestedPath = path.join(codexHome, CODEX_DEFAULT_SOCKET_RELATIVE_PATH);
    }

    // In the installed Codex CLI version this control endpoint is a symlink
    // into its per-user runtime socket directory. This is an observed
    // internal layout, not a public path guarantee; never enumerate /tmp.
    const socketPath = await realpath(requestedPath);
    const details = await stat(socketPath);
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (!details.isSocket()
      || (uid !== undefined && details.uid !== uid)
      || (details.mode & 0o077) !== 0) throw new Error('Unsafe socket endpoint');
    return socketPath;
  } catch {
    throw new SharedDaemonDiscoveryError();
  }
}
