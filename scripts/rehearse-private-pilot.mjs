import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const proposal = fileURLToPath(
  new URL('../docs/examples/private-inventory-pilot.json', import.meta.url),
);
const openssl = [
  process.env.EIP_TEST_OPENSSL,
  'openssl',
  'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
].find((candidate) => {
  if (!candidate) return false;
  return (
    spawnSync(candidate, ['version'], { stdio: 'ignore', windowsHide: true })
      .status === 0
  );
});
if (!openssl)
  throw new Error(
    'OpenSSL is required to generate a disposable local TLS certificate.',
  );

const parent = await realpath(tmpdir());
const folder = await mkdtemp(path.join(parent, 'eip-private-pilot-'));
const repo = path.join(folder, 'synthetic inventory');
const db = path.join(folder, 'controller.sqlite');
const cert = path.join(folder, 'controller.pem');
const key = path.join(folder, 'controller.key');
const worker = path.join(folder, 'pilot-worker.json');
const workspace = 'retail';
const project = 'stock';
const device = 'pilot-worker';
const settings = '{\n  "lowStockThreshold": 8\n}\n';
const settingsPath = path.join(repo, 'inventory-settings.json');
let server;

function invoke(args, token, invitation) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
    env: {
      ...process.env,
      EIP_IDENTITY_TOKEN: token ?? '',
      EIP_MESH_INVITATION: invitation ?? '',
    },
  });
  if (result.error) throw result.error;
  return result;
}

function success(args, token, invitation) {
  const output = invoke(args, token, invitation);
  assert.equal(output.status, 0, output.stderr);
  return JSON.parse(output.stdout);
}

function deny(args, expected, token, invitation) {
  const output = invoke(args, token, invitation);
  assert.equal(output.status, 1, output.stderr);
  assert.match(output.stderr, expected);
  assert.equal(output.stdout, '');
}

const id = (action, ...args) =>
  success(['identity', '--db', db, action, ...args]);
const pilot = (action, ...args) => [
  'pilot',
  '--db',
  db,
  action,
  workspace,
  project,
  ...args,
];
const mesh = (...args) => ['mesh', ...args, '--db', db];

try {
  await mkdir(repo);
  await writeFile(settingsPath, settings);
  await writeFile(path.join(repo, 'package.json'), '{}');
  execFileSync(
    openssl,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-keyout',
      key,
      '-out',
      cert,
      '-subj',
      '/CN=EIP Pilot',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore', windowsHide: true },
  );
  id('init');
  for (const user of ['owner', 'analyst', 'observer'])
    id('user-add', user, user);
  id('workspace-add', workspace, 'owner', 'Retail');
  id('project-add', workspace, project, 'Stock');
  id('project-add', workspace, 'other', 'Other');
  for (const user of ['analyst', 'observer']) {
    id('member-add', workspace, user);
    id('project-grant', workspace, project, user);
  }
  const owner = id('token-issue', 'owner').token;
  const analyst = id('token-issue', 'analyst').token;
  const observer = id('token-issue', 'observer').token;
  deny(pilot('run', '8'), /No active pilot/iu, analyst);
  const request = [proposal, '--repo', repo];
  const review = success(pilot('review', ...request), owner);
  deny(
    pilot('approve', ...request, '--approve', 'wrong'),
    /Approval differs/iu,
    owner,
  );
  success(pilot('approve', ...request, '--approve', review.approval), owner);
  deny(pilot('run', '8'), /Pair the approved/iu, analyst);

  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  server = spawn(
    process.execPath,
    [
      cli,
      ...mesh('serve', '--cert', cert, '--key', key, '--port', String(port)),
    ],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  server.stdout.on('data', (data) => {
    stdout += data;
  });
  server.stderr.on('data', (data) => {
    stderr += data;
  });
  for (
    let attempt = 0;
    attempt < 80 && !stdout.includes('Mesh controller listening');
    attempt++
  ) {
    if (server.exitCode !== null)
      throw new Error(stderr || 'The local pilot controller failed to start.');
    await delay(100);
  }
  assert.match(stdout, /Mesh controller listening/u);
  const connection = [
    '--controller',
    `https://127.0.0.1:${port}`,
    '--cert',
    cert,
    '--identity',
    worker,
  ];
  const invitation = success(pilot('invite'), owner).code;
  assert.equal(
    success(['mesh', 'pair', ...connection], undefined, invitation).device,
    device,
  );
  const queued = success(mesh('queue', workspace, project, device));
  const work = [
    'mesh',
    'work',
    ...connection,
    '--workspace',
    workspace,
    '--project',
    project,
    '--repo',
    repo,
  ];
  assert.equal(success(work).state, 'completed');
  const result = success(mesh('status', queued.id));
  assert.deepEqual(result.result, {
    fileCount: 2,
    warningCount: 0,
    complete: true,
    technologies: ['Node.js'],
  });
  assert.doesNotMatch(
    JSON.stringify(result),
    /synthetic inventory|inventory-settings/iu,
  );
  deny(pilot('run', '8'), /approved pilot participant/iu, observer);
  deny(
    ['pilot', '--db', db, 'run', workspace, 'other', '8'],
    /Project is unavailable/iu,
    analyst,
  );
  for (const [quantity, status] of [
    ['7', 'low'],
    ['8', 'low'],
    ['9', 'normal'],
  ])
    assert.equal(success(pilot('run', quantity), analyst).status, status);
  assert.equal(await readFile(settingsPath, 'utf8'), settings);

  const backup = path.join(folder, 'snapshot.sqlite');
  const restored = path.join(folder, 'restored.sqlite');
  id('backup', backup);
  success(['identity', '--db', backup, 'restore', restored]);
  const restoredPilot = ['pilot', '--db', restored];
  deny(
    [...restoredPilot, 'run', workspace, project, '8'],
    /identity token/iu,
    analyst,
  );
  const fresh = success([
    'identity',
    '--db',
    restored,
    'token-issue',
    'owner',
  ]).token;
  const restoredStatus = success(
    [...restoredPilot, 'status', workspace, project],
    fresh,
  );
  assert.equal(restoredStatus.state, 'disabled');
  assert.ok(
    restoredStatus.events.some((entry) => entry.event === 'restore-disabled'),
  );
  success(pilot('revoke'), owner);
  deny(pilot('run', '8'), /No active pilot/iu, analyst);
  deny(work, /HTTP 403/iu);
  console.log(
    JSON.stringify({
      fixture: 'synthetic',
      transport: 'loopback-https',
      approval: 'verified',
      meshScan: 'completed',
      workflow: 'verified',
      backupRestore: 'verified',
      revoke: 'verified',
    }),
  );
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    const done = once(server, 'exit');
    server.kill();
    await done;
  }
  if (
    path.dirname(folder) === parent &&
    path.basename(folder).startsWith('eip-private-pilot-')
  ) {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}
