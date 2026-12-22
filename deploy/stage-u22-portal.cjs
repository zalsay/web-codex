// Run against copies of the live gateway, portal and Nginx configuration.
const fs = require('node:fs');
const path = require('node:path');
const dir = process.argv[2];
function one(source, before, after) {
  if (source.split(before).length !== 2) throw Error('Unexpected baseline: ' + before);
  return source.replace(before, after);
}
const read = (file) => fs.readFileSync(path.join(dir, file), 'utf8');
const write = (file, data) => fs.writeFileSync(path.join(dir, file), data, { mode: 0o644 });

let gateway = read('gateway.before.mjs');
const service = gateway.match(/^  codex: Object.freeze\(.*\),$/m)?.[0];
if (!service) throw Error('Missing Mac Chat route');
gateway = one(gateway, service, service + "\n  'u22-codex': Object.freeze({ mount: '/u22-codex', host: '10.0.0.127', port: 18089, prefix: 'strip' }),");
gateway = one(gateway, "  codex: '/run/secrets/macchat_token',", "  codex: '/run/secrets/macchat_token',\n  'u22-codex': '/run/secrets/u22_macchat_token',");
gateway = gateway.replaceAll("service === 'codex'", "isCodexService(service)");
gateway = one(gateway, 'async function authenticateCodex(target, secretProvider) {',
  "function isCodexService(service) { return service === 'codex' || service === 'u22-codex'; }\n\nasync function authenticateCodex(service, target, secretProvider) {");
gateway = one(gateway, "await secretProvider('codex')", 'await secretProvider(service)');
gateway = one(gateway, 'authenticateCodex(target, secretProvider)', 'authenticateCodex(service, target, secretProvider)');
gateway = one(gateway, "['broker', 'print', 'u22-dsh'].includes(name)", "['broker', 'print', 'u22-dsh', 'u22-codex'].includes(name)");
write('build/gateway.mjs', gateway);

const views = read('views.before.py');
const entry = views.match(/^    \{"id": "codex".*$/m)?.[0];
if (!entry) throw Error('Missing Mac Chat directory entry');
write('portal-build/views.py', one(views, entry, entry +
  '\n    {"id": "u22-codex", "name": "Codex（U22）", "description": "打开 EliteMini 上的 Codex 工作区。", "path": "/u22-codex/", "host_label": "/u22-codex/"},'));

let nginx = read('nginx.before.conf');
const first = nginx.indexOf('        # Never serve the Codex login/session UI');
const end = nginx.indexOf('        # U22 DeepSeek Harness');
if (first < 0 || end <= first || nginx.includes('/u22-codex')) throw Error('Unexpected Nginx route layout');
nginx = nginx.slice(0, end) + nginx.slice(first, end).replaceAll('/codex', '/u22-codex') + nginx.slice(end);
write('nginx.candidate.conf', nginx);

let compose = read('compose.before.yaml');
compose = one(compose, 'image: meetlife-sso-gateway:magpie-web-sso-v1', 'image: meetlife-sso-gateway:u22-codex-v1');
compose = one(compose, 'context: ./magpie-web-sso.Le9edpMq/build', 'context: ' + dir + '/build');
const secretMount = '      - type: bind\n        source: /volume1/docker/meetlife-sso/secrets/macchat_token\n        target: /run/secrets/macchat_token\n        read_only: true\n';
compose = one(compose, secretMount, secretMount + '      - type: bind\n        source: ' + dir + '/macchat-linux-token\n        target: /run/secrets/u22_macchat_token\n        read_only: true\n');
write('compose.candidate.yaml', compose);

const portalCompose = read('portal-compose.before.yaml');
const portalImage = portalCompose.match(/^\s+image: meetlife-portal:magpie-web-sso-v1\s*$/m)?.[0];
const portalContext = portalCompose.match(/^ +context: .+$/m)?.[0];
if (!portalImage || !portalContext) throw Error('Unexpected portal Compose baseline');
write('portal-compose.candidate.yaml', one(one(portalCompose, portalImage, portalImage.replace('magpie-web-sso-v1', 'u22-codex-v1')),
  portalContext, portalContext.replace(/context: .+$/, 'context: ' + dir + '/portal-build')));
