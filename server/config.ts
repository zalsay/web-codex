import net from 'node:net';
import path from 'node:path';
import { parseSharedAppServerUrl } from './shared-daemon-discovery.js';

export type ServerConfig = {
  transport: 'ssh' | 'local';
  host: string;
  bindHost: string;
  port: number;
  sshPort: number;
  sshUser?: string;
  identityFile?: string;
  codexBin: string;
  cwd: string;
  projectsRoot?: string;
  allowHomeProjectRoot?: boolean;
  codexConnection?: 'shared' | 'stdio';
  codexAppServerUrl?: string;
  label: string;
  authToken: string;
  cookieSecure: boolean;
  distDir: string;
};

const safeConfiguredValue = (value: string, name: string) => {
  if (!value || /[\0\r\n]/.test(value)) throw new Error(`${name} is invalid`);
  return value;
};

const parsePort = (value: string | undefined, fallback: number, name: string) => {
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be an integer from 1 to 65535`);
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer from 1 to 65535`);
  }
  return port;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): ServerConfig {
  const token = env.WEB_AUTH_TOKEN ?? '';
  const allowShortAuthToken = env.ALLOW_SHORT_AUTH_TOKEN ?? '0';
  if (allowShortAuthToken !== '0' && allowShortAuthToken !== '1') {
    throw new Error('ALLOW_SHORT_AUTH_TOKEN must be 0 or 1');
  }
  const minimumTokenLength = allowShortAuthToken === '1' ? 4 : 24;
  if (token.length < minimumTokenLength) {
    throw new Error(`WEB_AUTH_TOKEN is required and must be at least ${minimumTokenLength} characters`);
  }

  const transport = env.TRANSPORT ?? 'ssh';
  if (transport !== 'ssh' && transport !== 'local') throw new Error('TRANSPORT must be ssh or local');

  const codexConnection = env.CODEX_CONNECTION ?? (transport === 'local' ? 'shared' : 'stdio');
  if (codexConnection !== 'shared' && codexConnection !== 'stdio') {
    throw new Error('CODEX_CONNECTION must be shared or stdio');
  }
  if (transport === 'ssh' && codexConnection === 'shared') {
    throw new Error('CODEX_CONNECTION=shared requires TRANSPORT=local');
  }
  const codexAppServerUrl = safeConfiguredValue(env.CODEX_APP_SERVER_URL ?? 'unix://', 'CODEX_APP_SERVER_URL');
  if (codexConnection === 'shared') {
    try { parseSharedAppServerUrl(codexAppServerUrl); }
    catch { throw new Error('CODEX_APP_SERVER_URL must be unix:// or unix:///absolute/path'); }
  }

  const host = transport === 'ssh' ? safeConfiguredValue(env.SSH_HOST ?? '', 'SSH_HOST') : (env.SSH_HOST ?? '');
  if (transport === 'ssh' && (!/^[A-Za-z0-9_.:-]+$/.test(host) || host.startsWith('-'))) {
    throw new Error('SSH_HOST must be a hostname or IP address, not an SSH option');
  }
  const sshUser = env.SSH_USER?.trim() || undefined;
  if (sshUser && (!/^[A-Za-z0-9_.-]+$/.test(sshUser) || sshUser.startsWith('-'))) {
    throw new Error('SSH_USER is invalid');
  }

  const codexBin = safeConfiguredValue(env.CODEX_BIN ?? 'codex', 'CODEX_BIN');
  const workDir = safeConfiguredValue(env.CODEX_CWD ?? '', 'CODEX_CWD');
  if (!path.posix.isAbsolute(workDir)) {
    throw new Error('CODEX_CWD must be an absolute path');
  }
  const projectsRoot = env.PROJECTS_ROOT === undefined ? undefined : env.PROJECTS_ROOT;
  if (projectsRoot !== undefined && (!projectsRoot || /\p{Cc}/u.test(projectsRoot))) {
    throw new Error('PROJECTS_ROOT is invalid');
  }
  if (projectsRoot !== undefined && !path.posix.isAbsolute(projectsRoot)) {
    throw new Error('PROJECTS_ROOT must be an absolute path');
  }
  const allowHomeProjectRoot = env.ALLOW_HOME_PROJECT_ROOT ?? '0';
  if (allowHomeProjectRoot !== '0' && allowHomeProjectRoot !== '1') {
    throw new Error('ALLOW_HOME_PROJECT_ROOT must be 0 or 1');
  }
  if (allowHomeProjectRoot === '1' && (transport !== 'local' || projectsRoot !== '/home')) {
    throw new Error('ALLOW_HOME_PROJECT_ROOT=1 requires local transport and PROJECTS_ROOT=/home');
  }
  const authToken = token;
  if (env.COOKIE_SECURE !== undefined && env.COOKIE_SECURE !== '0' && env.COOKIE_SECURE !== '1') {
    throw new Error('COOKIE_SECURE must be 0 or 1');
  }
  const bindHost = env.HOST ?? '127.0.0.1';
  if (!bindHost || /[\0\r\n]/.test(bindHost) || !(net.isIP(bindHost) || /^[A-Za-z0-9.-]+$/.test(bindHost))) {
    throw new Error('HOST must be a valid IP address or hostname');
  }
  return {
    transport,
    host,
    bindHost,
    port: parsePort(env.PORT, 8787, 'PORT'),
    sshPort: parsePort(env.SSH_PORT, 22, 'SSH_PORT'),
    sshUser,
    identityFile: env.SSH_IDENTITY_FILE ? safeConfiguredValue(env.SSH_IDENTITY_FILE, 'SSH_IDENTITY_FILE') : undefined,
    codexBin,
    cwd: workDir,
    projectsRoot,
    allowHomeProjectRoot: allowHomeProjectRoot === '1',
    codexConnection,
    codexAppServerUrl,
    label: (env.MAC_LABEL ?? 'My Mac').slice(0, 80),
    authToken,
    cookieSecure: env.COOKIE_SECURE === '1',
    distDir: path.resolve(cwd, 'dist'),
  };
}

