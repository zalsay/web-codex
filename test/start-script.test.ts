import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { access, chmod, cp, copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

type Fixture = { scratch: string; root: string; callerCwd: string; script: string };
type ProcessGroups = { session: number; processGroup: number; tty: string; parent: number };
type StartResult = { code: number; stdout: string; stderr: string; launcherPid?: number; launcherGroups?: ProcessGroups };

async function makeFixture(): Promise<Fixture> {
  const scratch = await mkdtemp(path.join(tmpdir(), 'web ssh start test '));
  const root = path.join(scratch, 'project copy with spaces');
  const callerCwd = path.join(scratch, 'unrelated cwd with spaces');
  await Promise.all([mkdir(root), mkdir(callerCwd)]);
  await Promise.all([
    copyFile(path.join(projectRoot, 'start.sh'), path.join(root, 'start.sh')),
    copyFile(path.join(projectRoot, 'package.json'), path.join(root, 'package.json')),
    cp(path.join(projectRoot, 'server'), path.join(root, 'server'), { recursive: true }),
    cp(path.join(projectRoot, 'shared'), path.join(root, 'shared'), { recursive: true }),
    cp(path.join(projectRoot, 'dist'), path.join(root, 'dist'), { recursive: true }),
    symlink(path.join(projectRoot, 'node_modules'), path.join(root, 'node_modules'), 'dir'),
  ]);
  await chmod(path.join(root, 'start.sh'), 0o755);
  const canonicalRoot = await realpath(root);
  const canonicalCwd = await realpath(callerCwd);
  return { scratch, root: canonicalRoot, callerCwd: canonicalCwd, script: path.join(canonicalRoot, 'start.sh') };
}

function token(): string {
  return randomBytes(32).toString('hex');
}

async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function writeEnv(fixture: Fixture, values: Record<string, string>): Promise<void> {
  await writeFile(path.join(fixture.root, '.env'), `${Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n')}\n`, { mode: 0o600 });
}

function launchEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', ...extra };
}

async function runStart(fixture: Fixture, extraEnv: NodeJS.ProcessEnv = {}): Promise<StartResult> {
  const child = spawn(fixture.script, [], {
    cwd: fixture.callerCwd,
    env: launchEnv(extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let launcherGroups: ProcessGroups | undefined;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  child.once('spawn', () => { if (child.pid) launcherGroups = processGroups(child.pid); });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const [code] = await once(child, 'close') as [number | null];
  clearTimeout(timeout);
  return { code: code ?? 128, stdout, stderr, launcherPid: child.pid, launcherGroups };
}

function processCommand(pid: number): string {
  try { return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim(); }
  catch { return ''; }
}

function processGroups(pid: number): ProcessGroups {
  const values = execFileSync('ps', ['-p', String(pid), '-o', 'sess=,pgid=,tty=,ppid='], { encoding: 'utf8' }).trim().split(/\s+/);
  assert.equal(values.length, 4, `could not read session/process group for PID ${pid}`);
  return { session: Number(values[0]), processGroup: Number(values[1]), tty: values[2]!, parent: Number(values[3]) };
}

function processDescriptors(pid: number): string {
  return execFileSync('lsof', ['-a', '-p', String(pid), '-d', '0,1,2', '-Fn'], { encoding: 'utf8' });
}

function ownedServerPids(fixture: Fixture): number[] {
  let rows = '';
  try { rows = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }); }
  catch { return []; }
  const signature = `--import tsx ${path.join(fixture.root, 'server/index.ts')}`;
  return rows.split('\n').flatMap((row) => {
    if (!row.includes(signature)) return [];
    const match = row.trimStart().match(/^(\d+)\s/);
    return match ? [Number(match[1])] : [];
  });
}

function isOwnedServer(pid: number, fixture: Fixture): boolean {
  const command = processCommand(pid);
  return command.includes(`--import tsx ${path.join(fixture.root, 'server/index.ts')}`);
}

async function waitUntilExited(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { process.kill(pid, 0); }
    catch { return; }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Test-owned server PID ${pid} did not exit after SIGTERM`);
}

async function cleanupFixture(fixture: Fixture): Promise<void> {
  for (const pid of ownedServerPids(fixture)) {
    if (!isOwnedServer(pid, fixture)) continue;
    try { process.kill(pid, 'SIGTERM'); } catch { /* The exact test-owned process may already have exited. */ }
  }
  for (const pid of ownedServerPids(fixture)) await waitUntilExited(pid);
  await rm(fixture.scratch, { recursive: true, force: true });
}

async function pidFrom(fixture: Fixture): Promise<number> {
  return Number((await readFile(path.join(fixture.root, '.run/server.pid'), 'utf8')).trim());
}

async function assertPidFileMissing(fixture: Fixture): Promise<void> {
  await assert.rejects(access(path.join(fixture.root, '.run/server.pid')));
}

test('start.sh launches one ready server from another space-containing cwd and safely handles stale PIDs', async () => {
  const fixture = await makeFixture();
  const tempPort = await unusedPort();
  const envPort = await unusedPort();
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(unrelated, 'spawn');
  const secret = token();
  try {
    await writeEnv(fixture, {
      WEB_AUTH_TOKEN: secret,
      TRANSPORT: 'local',
      CODEX_CWD: '/tmp',
      HOST: '127.0.0.1',
      PORT: String(envPort),
    });
    await mkdir(path.join(fixture.root, '.run'));
    await writeFile(path.join(fixture.root, '.run/server.pid'), `${unrelated.pid}\n`, { mode: 0o600 });

    // The caller's PORT must override .env while all other settings come from Node's env-file parser.
    const started = await runStart(fixture, { PORT: String(tempPort) });
    assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);
    assert.match(started.stdout, /server is ready/);
    assert.ok(started.launcherGroups, 'captured the launcher session before it exited');
    assert.ok(started.launcherPid);
    assert.ok(!`${started.stdout}${started.stderr}`.includes(secret));

    const pid = await pidFrom(fixture);
    assert.ok(pid > 0 && pid !== unrelated.pid);
    assert.ok(isOwnedServer(pid, fixture), 'PID file points to the actual Node server entry point');
    const serverGroups = processGroups(pid);
    assert.equal(serverGroups.processGroup, pid, 'detached Node server leads its own process group');
    assert.notEqual(serverGroups.processGroup, started.launcherGroups.processGroup, 'server process group differs from launcher');
    assert.equal(serverGroups.tty, '??', 'detached server has no controlling terminal');
    assert.notEqual(serverGroups.parent, started.launcherPid, 'server was reparented after launcher exit');
    const descriptors = processDescriptors(pid);
    assert.match(descriptors, /n\/dev\/null/);
    assert.ok(descriptors.split(`n${path.join(fixture.root, 'logs/server.log')}`).length >= 3, 'stdout and stderr both append to the private log');
    assert.equal(processCommand(unrelated.pid!).length > 0, true, 'a live non-server PID was not killed');
    const permissions = await Promise.all([
      stat(path.join(fixture.root, '.run')),
      stat(path.join(fixture.root, '.run/server.pid')),
      stat(path.join(fixture.root, 'logs')),
      stat(path.join(fixture.root, 'logs/server.log')),
    ]);
    assert.deepEqual(permissions.map((item) => item.mode & 0o777), [0o700, 0o600, 0o700, 0o600]);

    const response = await fetch(`http://127.0.0.1:${tempPort}/api/session`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { authenticated: false, requiresToken: true });
    const serverLog = await readFile(path.join(fixture.root, 'logs/server.log'), 'utf8');
    assert.match(serverLog, /Mac Chat server listening/);

    const repeated = await runStart(fixture, { PORT: String(tempPort) });
    assert.equal(repeated.code, 0, `${repeated.stdout}\n${repeated.stderr}`);
    assert.match(repeated.stdout, /already ready/);
    assert.equal(await pidFrom(fixture), pid);
    assert.deepEqual(ownedServerPids(fixture), [pid], 'repeated start did not spawn a second server');
  } finally {
    try { unrelated.kill('SIGTERM'); } catch { /* Test-owned helper may have exited already. */ }
    await cleanupFixture(fixture);
  }
});

test('start.sh replaces an expired PID and does not leave a PID on invalid configuration', async () => {
  const fixture = await makeFixture();
  const port = await unusedPort();
  const secret = token();
  try {
    await writeEnv(fixture, {
      WEB_AUTH_TOKEN: secret,
      TRANSPORT: 'local',
      CODEX_CWD: '/tmp',
      HOST: '127.0.0.1',
      PORT: String(port),
    });
    await mkdir(path.join(fixture.root, '.run'));
    await writeFile(path.join(fixture.root, '.run/server.pid'), '99999999\n', { mode: 0o600 });
    const started = await runStart(fixture);
    assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);
    const pid = await pidFrom(fixture);
    assert.notEqual(pid, 99999999);
    assert.ok(isOwnedServer(pid, fixture));
  } finally {
    await cleanupFixture(fixture);
  }

  const invalidFixture = await makeFixture();
  const invalidSecret = token();
  try {
    await writeEnv(invalidFixture, {
      WEB_AUTH_TOKEN: invalidSecret,
      TRANSPORT: 'invalid-value',
      CODEX_CWD: '/tmp',
      HOST: '127.0.0.1',
      PORT: String(await unusedPort()),
    });
    const failed = await runStart(invalidFixture);
    assert.notEqual(failed.code, 0);
    await assertPidFileMissing(invalidFixture);
    const log = await readFile(path.join(invalidFixture.root, 'logs/server.log'), 'utf8');
    assert.ok(!`${failed.stdout}${failed.stderr}${log}`.includes(invalidSecret), 'configuration secrets were not printed');
    assert.match(`${failed.stdout}${failed.stderr}`, /server\.log/);
  } finally {
    await cleanupFixture(invalidFixture);
  }
});

test('start.sh fails on an occupied port without claiming or stopping its listener', async () => {
  const fixture = await makeFixture();
  const port = await unusedPort();
  const secret = token();
  const occupied = createHttpServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"authenticated":false,"requiresToken":true}');
  });
  await new Promise<void>((resolve, reject) => {
    occupied.once('error', reject);
    occupied.listen(port, '127.0.0.1', () => resolve());
  });
  try {
    await writeEnv(fixture, {
      WEB_AUTH_TOKEN: secret,
      TRANSPORT: 'local',
      CODEX_CWD: '/tmp',
      HOST: '127.0.0.1',
      PORT: String(port),
    });
    const failed = await runStart(fixture);
    assert.notEqual(failed.code, 0);
    await assertPidFileMissing(fixture);
    assert.ok(!`${failed.stdout}${failed.stderr}`.includes(secret));
    const response = await fetch(`http://127.0.0.1:${port}/api/session`);
    assert.equal(response.status, 200, 'the pre-existing listener remains available');
    assert.match(`${failed.stdout}${failed.stderr}`, /server\.log/);
  } finally {
    await new Promise<void>((resolve, reject) => occupied.close((error) => error ? reject(error) : resolve()));
    await cleanupFixture(fixture);
  }
});
