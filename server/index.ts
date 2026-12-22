import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { pathToFileURL } from 'node:url';

export { loadConfig } from './config.js';
export { createApp } from './app.js';
export { CodexBridge } from './bridge.js';
export { JsonRpcPeer, RpcError, buildSshArgs, spawnCodex } from './rpc.js';

function redactSecret(text: string, secret: string): string {
  return secret ? text.replaceAll(secret, '[redacted]') : text;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const app = createApp({ config });
  await new Promise<void>((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(config.port, config.bindHost, () => {
      app.server.off('error', reject);
      resolve();
    });
  });
  process.stdout.write(`Mac Chat server listening on http://${config.bindHost}:${config.port}\n`);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`Received ${signal}; closing Mac Chat server.\n`);
    try { await app.close(); process.exitCode = 0; }
    catch (error) {
      const message = error instanceof Error ? error.message : 'shutdown failed';
      process.stderr.write(`${redactSecret(message, config.authToken)}\n`);
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); }
  catch (error) {
    // Config and bind errors are sanitized; never dump process env or Codex/SSH stderr here.
    const message = error instanceof Error ? error.message : 'Server startup failed';
    process.stderr.write(`${message.slice(0, 300)}\n`);
    process.exitCode = 1;
  }
}

