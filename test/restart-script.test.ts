import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { access, chmod, cp, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

type Fixture = { scratch: string; root: string; callerCwd: string; startScript: string; restartScript: string };
type CommandResult = { code: number; stdout: string; stderr: string };

async function makeFixture(): Promise<Fixture> {
  const scratch = await mkdtemp(path.join(tmpdir(), 'web ssh restart test '));
  const root = path.join(scratch, 'project copy with spaces');
  const callerCwd = path.join(scratch, 'unrelated cwd with spaces');
  await Promise.all([mkdir(root), mkdir(callerCwd)]);
  await Promise.all([
    copyFile(path.join(projectRoot, 'start.sh'), path.join(root, 'start.sh')),
    copyFile(path.join(projectRoot, 'restart.sh'), path.join(root, 'restart.sh')),
    copyFile(path.join(projectRoot, 'package.json'), path.join(root, 'package.json')),
    cp(path.join(projectRoot, 'server'), path.join(root, 'server'), { recursive: true }),
    cp(path.join(projectRoot, 'shared'), path.join(root, 'shared'), { recursive: true }),
    cp(path.join(projectRoot, 'dist'), path.join(root, 'dist'), { recursive: true }),
    symlink(path.join(projectRoot, 'node_modules'), path.join(root, 'node_modules'), 'dir'),
  ]);
  await Promise.all([
    chmod(path.join(root, 'start.sh'), 0o755),
    chmod(path.join(root, 'restart.sh'), 0o755),
  ]);
  const canonicalRoot = await realpath(root);
  const canonicalCwd = await realpath(callerCwd);
  return {
    scratch,
    root: canonicalRoot,
    callerCwd: canonicalCwd,
    startScript: path.join(canonicalRoot, 'start.sh'),
    restartScript: path.join(canonicalRoot, 'restart.sh'),
  };
}

function randomToken(): string { return randomBytes(32).toString('hex'); }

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

async function writeConfig(fixture: Fixture, port: number, overrides: Record<string, string> = {}): Promise<void> {
  const values = {
    WEB_AUTH_TOKEN: randomToken(),
    TRANSPORT: 'local',
    CODEX_CWD: '/tmp',
    HOST: '127.0.0.1',
    PORT: String(port),
    ...overrides,
  };
  await writeFile(path.join(fixture.root, '.env'), `${Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n')}\n`, { mode: 0o600 });
}

function testEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', ...extra };
}

async function runScript(script: string, cwd: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<CommandResult> {
  const child = spawn(script, [], { cwd, env: testEnv(extraEnv), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const [code] = await once(child, 'close') as [number | null];
  clearTimeout(timeout);
  return { code: code ?? 128, stdout, stderr };
}

function processCommand(pid: number): string {
  try { return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim(); }
  catch { return ''; }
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
  return processCommand(pid).includes(`--import tsx ${path.join(fixture.root, 'server/index.ts')}`);
}

async function waitUntilExited(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try { process.kill(pid, 0); }
    catch { return; }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Test-owned process PID ${pid} did not exit`);
}

async function cleanupFixture(fixture: Fixture): Promise<void> {
  for (const pid of ownedServerPids(fixture)) {
    if (!isOwnedServer(pid, fixture)) continue;
    try { process.kill(pid, 'SIGTERM'); } catch { /* Test-owned process may already have exited. */ }
  }
  for (const pid of ownedServerPids(fixture)) await waitUntilExited(pid);
  await rm(fixture.scratch, { recursive: true, force: true });
}

async function pidFrom(fixture: Fixture): Promise<number> {
  return Number((await readFile(path.join(fixture.root, '.run/server.pid'), 'utf8')).trim());
}

async function assertReady(port: number): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/api/session`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { authenticated: false, requiresToken: true });
}

async function assertNoPid(fixture: Fixture): Promise<void> {
  await assert.rejects(access(path.join(fixture.root, '.run/server.pid')));
}

test('restart.sh replaces the project PID and reports success only after readiness', async () => {
  const fixture = await makeFixture();
  const port = await unusedPort();
  try {
    await writeConfig(fixture, port);
    const started = await runScript(fixture.startScript, fixture.callerCwd);
    assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);
    const oldPid = await pidFrom(fixture);
    assert.ok(isOwnedServer(oldPid, fixture));

    const restarted = await runScript(fixture.restartScript, fixture.callerCwd);
    assert.equal(restarted.code, 0, `${restarted.stdout}\n${restarted.stderr}`);
    assert.match(restarted.stdout, /Stopped project server/);
    assert.match(restarted.stdout, /server is ready/);
    const newPid = await pidFrom(fixture);
    assert.notEqual(newPid, oldPid);
    assert.ok(isOwnedServer(newPid, fixture));
    await waitUntilExited(oldPid);
    await assertReady(port);
    assert.deepEqual(ownedServerPids(fixture), [newPid]);
  } finally {
    await cleanupFixture(fixture);
  }
});

test('restart.sh can start when stopped and runs under nohup from a space-containing project path', async () => {
  const fixture = await makeFixture();
  const port = await unusedPort();
  const outputPath = path.join(fixture.scratch, 'restart outer log.txt');
  const output = await open(outputPath, 'a', 0o600);
  try {
    await writeConfig(fixture, port);
    const child = spawn('nohup', ['sh', './restart.sh'], {
      cwd: fixture.root,
      env: testEnv(),
      stdio: ['ignore', output.fd, output.fd],
    });
    const [code] = await once(child, 'close') as [number | null];
    assert.equal(code, 0);
    const log = await readFile(outputPath, 'utf8');
    assert.match(log, /No running project server was recorded/);
    assert.match(log, /server is ready/);
    const pid = await pidFrom(fixture);
    assert.ok(isOwnedServer(pid, fixture));
    await assertReady(port);
  } finally {
    await output.close();
    await cleanupFixture(fixture);
  }
});

test('restart.sh replaces stale PID records without signaling a live foreign process', async () => {
  const staleFixture = await makeFixture();
  const stalePort = await unusedPort();
  try {
    await writeConfig(staleFixture, stalePort);
    await mkdir(path.join(staleFixture.root, '.run'));
    await writeFile(path.join(staleFixture.root, '.run/server.pid'), '99999999\n', { mode: 0o600 });
    const restarted = await runScript(staleFixture.restartScript, staleFixture.callerCwd);
    assert.equal(restarted.code, 0, `${restarted.stdout}\n${restarted.stderr}`);
    assert.notEqual(await pidFrom(staleFixture), 99999999);
    await assertReady(stalePort);
  } finally {
    await cleanupFixture(staleFixture);
  }

  const foreignFixture = await makeFixture();
  const foreignPort = await unusedPort();
  const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(foreign, 'spawn');
  try {
    await writeConfig(foreignFixture, foreignPort);
    await mkdir(path.join(foreignFixture.root, '.run'));
    await writeFile(path.join(foreignFixture.root, '.run/server.pid'), `${foreign.pid}\n`, { mode: 0o600 });
    const restarted = await runScript(foreignFixture.restartScript, foreignFixture.callerCwd);
    assert.equal(restarted.code, 0, `${restarted.stdout}\n${restarted.stderr}`);
    assert.match(restarted.stdout, /leaving it untouched/);
    assert.ok(processCommand(foreign.pid!).length > 0, 'foreign PID remained alive');
    assert.notEqual(await pidFrom(foreignFixture), foreign.pid);
    await assertReady(foreignPort);
  } finally {
    try { foreign.kill('SIGTERM'); } catch { /* Test-owned process may already have exited. */ }
    await cleanupFixture(foreignFixture);
  }
});

test('restart.sh leaves a foreign port listener and a PID-file symlink target untouched', async () => {
  const fixture = await makeFixture();
  const port = await unusedPort();
  const foreign = createHttpServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('foreign listener remains');
  });
  await new Promise<void>((resolve, reject) => {
    foreign.once('error', reject);
    foreign.listen(port, '127.0.0.1', () => resolve());
  });
  try {
    await writeConfig(fixture, port);
    const refused = await runScript(fixture.restartScript, fixture.callerCwd);
    assert.notEqual(refused.code, 0);
    assert.match(`${refused.stdout}\n${refused.stderr}`, /owned by a foreign process/);
    const response = await fetch(`http://127.0.0.1:${port}`);
    assert.equal(await response.text(), 'foreign listener remains');
    await assertNoPid(fixture);
  } finally {
    await new Promise<void>((resolve, reject) => foreign.close((error) => error ? reject(error) : resolve()));
    await cleanupFixture(fixture);
  }

  const symlinkFixture = await makeFixture();
  try {
    await writeConfig(symlinkFixture, await unusedPort());
    await mkdir(path.join(symlinkFixture.root, '.run'));
    const target = path.join(symlinkFixture.scratch, 'foreign pid target');
    await writeFile(target, 'foreign data\n', { mode: 0o600 });
    await symlink(target, path.join(symlinkFixture.root, '.run/server.pid'));
    const refused = await runScript(symlinkFixture.restartScript, symlinkFixture.callerCwd);
    assert.notEqual(refused.code, 0);
    assert.match(`${refused.stdout}\n${refused.stderr}`, /symlink for PID file/);
    assert.equal(await readFile(target, 'utf8'), 'foreign data\n');
  } finally {
    await cleanupFixture(symlinkFixture);
  }
});

test('restart.sh preflight failures and a held lifecycle lock do not stop a healthy service', async () => {
  const fixture = await makeFixture();
  const port = await unusedPort();
  try {
    await writeConfig(fixture, port);
    const started = await runScript(fixture.startScript, fixture.callerCwd);
    assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);
    const pid = await pidFrom(fixture);

    await writeConfig(fixture, port, { TRANSPORT: 'invalid-transport' });
    const invalidConfig = await runScript(fixture.restartScript, fixture.callerCwd);
    assert.notEqual(invalidConfig.code, 0);
    assert.match(`${invalidConfig.stdout}\n${invalidConfig.stderr}`, /Configuration preflight failed/);
    assert.equal(await pidFrom(fixture), pid);
    await assertReady(port);

    await writeConfig(fixture, port);
    const distPath = path.join(fixture.root, 'dist');
    const heldDistPath = path.join(fixture.root, 'dist.preflight-test');
    await rename(distPath, heldDistPath);
    try {
      const missingBuild = await runScript(fixture.restartScript, fixture.callerCwd);
      assert.notEqual(missingBuild.code, 0);
      assert.match(`${missingBuild.stdout}\n${missingBuild.stderr}`, /Built web assets are missing; service was not stopped/);
      assert.equal(await pidFrom(fixture), pid);
      await assertReady(port);
    } finally {
      await rename(heldDistPath, distPath);
    }

    await writeConfig(fixture, port);
    await mkdir(path.join(fixture.root, '.run/start.lock'));
    await writeFile(path.join(fixture.root, '.run/start.lock/owner'), `${process.pid}\n`, { mode: 0o600 });
    const locked = await runScript(fixture.restartScript, fixture.callerCwd);
    assert.notEqual(locked.code, 0);
    assert.match(`${locked.stdout}\n${locked.stderr}`, /Another start\.sh or restart\.sh attempt/);
    assert.equal(await pidFrom(fixture), pid);
    await assertReady(port);
    await rm(path.join(fixture.root, '.run/start.lock'), { recursive: true });
  } finally {
    await cleanupFixture(fixture);
  }
});

test('restart.sh serializes concurrent restart/start attempts to one healthy server', async () => {
  const fixture = await makeFixture();
  const port = await unusedPort();
  try {
    await writeConfig(fixture, port);
    const started = await runScript(fixture.startScript, fixture.callerCwd);
    assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);

    const first = spawn(fixture.restartScript, [], {
      cwd: fixture.callerCwd,
      env: testEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let firstStdout = '';
    let firstStderr = '';
    first.stdout.setEncoding('utf8').on('data', (chunk: string) => { firstStdout += chunk; });
    first.stderr.setEncoding('utf8').on('data', (chunk: string) => { firstStderr += chunk; });
    const firstClose = once(first, 'close') as Promise<[number | null]>;
    const lockPath = path.join(fixture.root, '.run/start.lock');
    let lockAcquired = false;
    for (let attempt = 0; attempt < 500; attempt += 1) {
      try { await access(lockPath); lockAcquired = true; break; }
      catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
    }
    assert.ok(lockAcquired, 'the first restart acquired the lifecycle lock before contenders launch');
    const [secondRestart, concurrentStart] = await Promise.all([
      runScript(fixture.restartScript, fixture.callerCwd),
      runScript(fixture.startScript, fixture.callerCwd),
    ]);
    const timeout = setTimeout(() => first.kill('SIGKILL'), 30_000);
    const [firstCode] = await firstClose;
    clearTimeout(timeout);
    const firstRestart = { code: firstCode ?? 128, stdout: firstStdout, stderr: firstStderr };
    assert.equal(firstRestart.code, 0, `${firstRestart.stdout}\n${firstRestart.stderr}`);
    assert.notEqual(secondRestart.code, 0, `${secondRestart.stdout}\n${secondRestart.stderr}`);
    assert.match(`${secondRestart.stdout}\n${secondRestart.stderr}`, /Another start\.sh or restart\.sh attempt/);
    assert.notEqual(concurrentStart.code, 0, `${concurrentStart.stdout}\n${concurrentStart.stderr}`);
    assert.match(`${concurrentStart.stdout}\n${concurrentStart.stderr}`, /Another start\.sh or restart\.sh attempt/);
    const pid = await pidFrom(fixture);
    assert.ok(isOwnedServer(pid, fixture));
    assert.deepEqual(ownedServerPids(fixture), [pid], 'concurrent operations left exactly one project server');
    await assertReady(port);
    await assert.rejects(access(path.join(fixture.root, '.run/start.lock')));
  } finally {
    await cleanupFixture(fixture);
  }
});

test('restart.sh times out on a TERM-resistant exact project PID without escalating to KILL', async () => {
  const fixture = await makeFixture();
  const port = await unusedPort();
  let stubbornPid: number | undefined;
  try {
    await writeConfig(fixture, port);
    const readyPath = path.join(fixture.root, '.run/handler-ready');
    await writeFile(path.join(fixture.root, 'server/index.ts'), `import { writeFileSync } from "node:fs"; process.on("SIGTERM", () => {}); writeFileSync(${JSON.stringify(readyPath)}, "ready"); setInterval(() => {}, 1000);\n`);
    await mkdir(path.join(fixture.root, '.run'));
    const stubborn = spawn(process.execPath, ['--env-file-if-exists=.env', '--import', 'tsx', path.join(fixture.root, 'server/index.ts')], {
      cwd: fixture.root,
      env: testEnv(),
      stdio: 'ignore',
    });
    await once(stubborn, 'spawn');
    assert.ok(stubborn.pid);
    stubbornPid = stubborn.pid;
    let handlerReady = false;
    for (let attempt = 0; attempt < 500; attempt += 1) {
      try { await access(readyPath); handlerReady = true; break; }
      catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
    }
    assert.ok(handlerReady, 'TERM handler registered before restart attempted to signal it');
    await writeFile(path.join(fixture.root, '.run/server.pid'), `${stubborn.pid}\n`, { mode: 0o600 });

    const refused = await runScript(fixture.restartScript, fixture.callerCwd);
    assert.notEqual(refused.code, 0);
    assert.match(`${refused.stdout}\n${refused.stderr}`, /Timed out waiting.*not force-killed/);
    assert.ok(isOwnedServer(stubborn.pid, fixture), 'TERM-resistant project process remained alive');
    assert.equal((await readFile(path.join(fixture.root, '.run/server.pid'), 'utf8')).trim(), String(stubborn.pid));
  } finally {
    if (stubbornPid) {
      try { process.kill(stubbornPid, 'SIGKILL'); } catch { /* Only the test-owned stubborn process is force-cleaned. */ }
      await waitUntilExited(stubbornPid);
    }
    await cleanupFixture(fixture);
  }
});
