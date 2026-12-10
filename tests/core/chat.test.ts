import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createChatServer,
  validateChatBindings,
} from '../../src/core/chat-server.js';
import { beginChatTurn } from '../../src/core/chat-store.js';
import {
  generationUsageReport,
  setGenerationLimits,
} from '../../src/core/generation-usage.js';
import {
  identitySchemaVersion,
  initIdentityDatabase,
} from '../../src/core/identity-database.js';
import {
  addIdentityMember,
  addIdentityProject,
  addIdentityUser,
  addIdentityWorkspace,
  issueIdentityToken,
  revokeIdentityToken,
  setIdentityProjectGrant,
} from '../../src/core/identity-store.js';
import type {
  GenerationRequest,
  GenerationResult,
  ModelProvider,
} from '../../src/core/model-provider.js';

let folder: string;
let file: string;
let repo: string;
let owner: string;
let member: string;
let server: Server | undefined;
const scope = () => ({ workspace: 'alpha', project: 'demo', token: owner });
const project = '/api/chat/alpha/demo/threads';
const output: GenerationResult = {
  model: 'qwen3.5:2b',
  text: 'Synthetic model reply <b>as text</b>',
  finishReason: 'stop',
  usage: { promptTokens: 30, outputTokens: 8, loadMs: 1, totalMs: 5 },
};
const send = (
  message: string,
  mode = 'ask',
  includeRepository = false,
  id = randomUUID(),
) => ({ message, mode, includeRepository, id });
const providerOf = (generate: ModelProvider['generate']): ModelProvider => ({
  generate,
  listModels: async () => [],
});

beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'eip-chat '));
  repo = path.join(folder, 'repo');
  file = path.join(folder, 'controller.sqlite');
  await mkdir(repo);
  await writeFile(path.join(repo, 'package.json'), '{}');
  await writeFile(
    path.join(repo, 'index.ts'),
    'export const EIP_PRIVATE_SOURCE = 1;',
  );
  await initIdentityDatabase(file);
  for (const user of ['owner', 'member', 'other'])
    await addIdentityUser(file, user, user);
  await addIdentityWorkspace(file, 'alpha', 'owner', 'Alpha');
  await addIdentityWorkspace(file, 'beta', 'other', 'Beta');
  await addIdentityProject(file, 'alpha', 'demo', 'Demo');
  await addIdentityProject(file, 'beta', 'demo', 'Private');
  await addIdentityMember(file, 'alpha', 'member');
  await setIdentityProjectGrant(file, 'alpha', 'demo', 'member', true);
  owner = (await issueIdentityToken(file, 'owner')).token;
  member = (await issueIdentityToken(file, 'member')).token;
});

async function stop() {
  if (!server) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
  server = undefined;
}
afterEach(async () => {
  await stop();
  await rm(folder, { recursive: true, force: true });
});

async function start(provider?: ModelProvider, audit?: string) {
  server = await createChatServer(
    file,
    [
      {
        workspace: 'alpha',
        project: 'demo',
        root: repo,
        ...(audit && { inventoryBuild: true }),
      },
    ],
    provider,
    audit,
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing test port.');
  const base = 'http://127.0.0.1:' + address.port;
  return (endpoint: string, init: RequestInit = {}, token = owner) =>
    fetch(base + endpoint, {
      ...init,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        ...init.headers,
      },
    });
}

const initialStock = '{\n  "lowStockThreshold": 5\n}\n';
function fixtureGit(...args: string[]) {
  execFileSync(
    'git',
    ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args],
    { cwd: repo, stdio: 'ignore' },
  );
}

async function buildFixture() {
  const target = path.join(repo, 'inventory-settings.json');
  const audit = path.join(folder, 'audit');
  await mkdir(audit);
  await writeFile(target, initialStock);
  fixtureGit('init', '-b', 'feat/inventory');
  fixtureGit('config', 'user.name', 'EIP Fixture');
  fixtureGit('config', 'user.email', 'eip@example.invalid');
  fixtureGit('add', 'inventory-settings.json');
  fixtureGit('commit', '-m', 'Inventory fixture');
  const generate = vi.fn<ModelProvider['generate']>();
  const call = await start(providerOf(generate), audit);
  const thread = await created(call);
  const route = thread + '/builds';
  const post = (body: unknown) => ({
    method: 'POST',
    body: JSON.stringify(body),
  });
  const preview = async () => {
    const response = await call(
      route,
      post({ message: 'Set low stock threshold to 8' }),
    );
    expect(response.status).toBe(201);
    return (await response.json()) as {
      id: string;
      approval: string;
      riskApproval: string;
      diff: string;
      acceptance: { passed: boolean }[];
    };
  };
  return { call, thread, route, post, preview, target, audit, generate };
}

it('previews without mutation, approves one exact plan, reloads it after restart, and separately approves rollback', async () => {
  const { call, route, post, preview, target, audit, generate } =
    await buildFixture();
  const proposed = await preview();
  expect(proposed.diff).toContain('+  "lowStockThreshold": 8');
  expect(proposed.acceptance.map(({ passed }) => passed)).toEqual([
    true,
    true,
    true,
  ]);
  expect(JSON.stringify(proposed)).not.toContain(repo);
  expect(await readFile(target, 'utf8')).toBe(initialStock);
  const approve = (plan: typeof proposed) =>
    post({ approval: plan.approval, riskApproval: plan.riskApproval });
  const applied = await Promise.all([
    call(`${route}/${proposed.id}/apply`, approve(proposed)),
    call(`${route}/${proposed.id}/apply`, approve(proposed)),
  ]);
  expect(applied.map((response) => response.status).sort()).toEqual([200, 409]);
  expect(await readFile(target, 'utf8')).toBe(initialStock.replace('5', '8'));
  await stop();
  const reopened = await start(providerOf(generate), audit);
  expect(await (await reopened(route)).json()).toMatchObject({
    builds: [
      {
        id: proposed.id,
        state: 'applied',
        receipt: {
          completed: [
            'approved',
            'precondition-checked',
            'applied',
            'verified',
          ],
        },
      },
    ],
  });
  const response = await reopened(`${route}/${proposed.id}/rollback`, post({}));
  expect(response.status).toBe(201);
  const rollback = (await response.json()) as typeof proposed;
  expect(rollback.diff).toContain('+  "lowStockThreshold": 5');
  expect(await readFile(target, 'utf8')).toBe(initialStock.replace('5', '8'));
  expect(
    (await reopened(`${route}/${rollback.id}/apply`, approve(proposed))).status,
  ).toBe(409);
  expect(
    (await reopened(`${route}/${rollback.id}/apply`, approve(rollback))).status,
  ).toBe(200);
  expect(await readFile(target, 'utf8')).toBe(initialStock);
  expect((await readdir(audit)).sort()).toEqual(
    [proposed.id + '.jsonl', rollback.id + '.jsonl'].sort(),
  );
  expect(
    await readFile(path.join(audit, rollback.id + '.jsonl'), 'utf8'),
  ).toContain('verified');
  expect(generate).not.toHaveBeenCalled();
}, 25_000);

it('denies viewer, unrelated conversation, invalid credentials, cross-origin requests and malformed approvals', async () => {
  const { call, route, post, preview, target, audit } = await buildFixture();
  const proposed = await preview();
  const endpoint = `${route}/${proposed.id}/apply`;
  const approval = {
    approval: proposed.approval,
    riskApproval: proposed.riskApproval,
  };
  expect((await call(route, {}, member)).status).toBe(403);
  expect((await call(endpoint, post(approval), 'bad')).status).toBe(401);
  expect(
    (await call(endpoint.replace('/alpha/', '/beta/'), post(approval))).status,
  ).toBe(404);
  const different = await created(call);
  expect(
    (await call(`${different}/builds/${proposed.id}/apply`, post(approval)))
      .status,
  ).toBe(404);
  expect(
    (
      await call(endpoint, {
        ...post(approval),
        headers: { Origin: 'https://example.invalid' },
      })
    ).status,
  ).toBe(403);
  expect(
    (await call(endpoint, post({ approval: proposed.approval }))).status,
  ).toBe(400);
  expect((await call(endpoint, post({ ...approval, root: repo }))).status).toBe(
    400,
  );
  expect(
    (await call(endpoint, post({ ...approval, riskApproval: '0'.repeat(64) })))
      .status,
  ).toBe(409);
  expect(
    (await call(`${route}/${proposed.id}/rollback`, post({}))).status,
  ).toBe(409);
  expect(
    (await call(route, post({ message: 'Delete the project' }))).status,
  ).toBe(400);
  expect((await call(route, post({ message: 'x'.repeat(513) }))).status).toBe(
    400,
  );
  await revokeIdentityToken(file, 'owner');
  expect((await call(endpoint, post(approval))).status).toBe(401);
  expect(await readdir(audit)).toEqual([]);
  expect(await readFile(target, 'utf8')).toBe(initialStock);
}, 25_000);

it('rejects stale revisions, edited settings and rollback after an intervening edit', async () => {
  const { call, route, post, preview, target } = await buildFixture();
  const apply = (plan: Awaited<ReturnType<typeof preview>>) =>
    call(
      `${route}/${plan.id}/apply`,
      post({ approval: plan.approval, riskApproval: plan.riskApproval }),
    );
  const older = await preview();
  fixtureGit('commit', '--allow-empty', '-m', 'Advance revision');
  expect((await apply(older)).status).toBe(409);
  expect(await readFile(target, 'utf8')).toBe(initialStock);
  const willBeEdited = await preview();
  const intervening = initialStock.replace('5', '7');
  await writeFile(target, intervening);
  expect((await apply(willBeEdited)).status).toBe(409);
  expect(await readFile(target, 'utf8')).toBe(intervening);
  const current = await preview();
  expect((await apply(current)).status).toBe(200);
  await writeFile(target, intervening);
  expect((await call(`${route}/${current.id}/rollback`, post({}))).status).toBe(
    409,
  );
  expect(await readFile(target, 'utf8')).toBe(intervening);
}, 25_000);

it('requires an explicit build binding and a separate audit directory', async () => {
  const call = await start();
  const thread = await created(call);
  expect((await call(thread + '/builds')).status).toBe(409);
  const binding = {
    workspace: 'alpha',
    project: 'demo',
    root: repo,
    inventoryBuild: true,
  } as const;
  await expect(createChatServer(file, [binding])).rejects.toThrow(
    /audit directory/iu,
  );
  await expect(
    createChatServer(file, [binding], undefined, repo),
  ).rejects.toThrow(/outside all project/iu);
});

async function created(call: Awaited<ReturnType<typeof start>>) {
  const response = await call(project, { method: 'POST', body: '{}' });
  expect(response.status).toBe(201);
  return project + '/' + (await response.json()).id;
}

async function events(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('x-ndjson');
  return (await response.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

it('serves read-only and streamed model turns, retains history across restarts, and keeps source out of evidence', async () => {
  const model = vi.fn(async (request: GenerationRequest) => {
    expect(request.prompt).not.toContain('EIP_PRIVATE_SOURCE');
    if (!request.signal) throw new Error('Expected model deadline.');
    await request.onText?.('Synthetic model ', request.signal);
    await request.onText?.('reply <b>as text</b>', request.signal);
    return output;
  });
  const call = await start(providerOf(model));
  const page = await call('/');
  expect(page.headers.get('content-security-policy')).toContain(
    "frame-ancestors 'none'",
  );
  expect(await page.text()).toContain('Project chat');
  const thread = await created(call);
  const scan = await events(
    await call(thread + '/turns', {
      method: 'POST',
      body: JSON.stringify(send('Analyze the repo', 'scan')),
    }),
  );
  expect(scan).toMatchObject([
    { type: 'started' },
    {
      type: 'evidence',
      evidence: {
        complete: true,
        files: 2,
        manifests: [{ technology: 'Node.js' }],
      },
    },
    { type: 'done' },
  ]);
  expect(model).not.toHaveBeenCalled();
  const ask = await events(
    await call(thread + '/turns', {
      method: 'POST',
      body: JSON.stringify(send('Explain the runtime', 'ask', true)),
    }),
  );
  expect(ask.map((item) => item.type)).toEqual([
    'started',
    'evidence',
    'delta',
    'delta',
    'done',
  ]);
  expect(ask.at(-1)).toMatchObject({
    answer: output.text,
    usage: { chargedTokens: 38 },
  });
  expect(model.mock.calls[0]?.[0].prompt).toContain('Node.js');
  await stop();
  const restarted = await start(providerOf(model));
  const saved = await (await restarted(thread)).json();
  expect(saved.turns).toMatchObject([
    { mode: 'scan', status: 'completed' },
    { mode: 'ask', status: 'completed', answer: output.text },
  ]);
  const followup = await events(
    await restarted(thread + '/turns', {
      method: 'POST',
      body: JSON.stringify(send('What did you say?')),
    }),
  );
  expect(followup.at(-1).type).toBe('done');
  expect(model.mock.calls[1]?.[0].prompt).toContain(
    'Earlier turn: Explain the runtime',
  );
  expect(await readFile(path.join(repo, 'index.ts'), 'utf8')).toBe(
    'export const EIP_PRIVATE_SOURCE = 1;',
  );
});

it('rejects unauthorized, malformed, oversized and duplicate requests without disclosing other conversations', async () => {
  const fake = vi.fn(async () => output);
  const call = await start(providerOf(fake));
  expect((await call('/api/chat/projects', {}, 'wrong')).status).toBe(401);
  expect(
    (
      await call('/api/chat/projects', {
        headers: { Origin: 'https://elsewhere.invalid' },
      })
    ).status,
  ).toBe(403);
  expect((await call('/api/chat/beta/demo/threads')).status).toBe(404);
  const thread = await created(call);
  expect((await call(thread, {}, member)).status).toBe(404);
  expect((await call(thread, { method: 'DELETE' })).status).toBe(405);
  expect(
    (await call(thread + '/turns', { method: 'POST', body: '{invalid' }))
      .status,
  ).toBe(400);
  expect(
    (await call(thread + '/turns', { method: 'POST', body: 'x'.repeat(8500) }))
      .status,
  ).toBe(413);
  expect(
    (
      await call(thread + '/turns', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: '{}',
      })
    ).status,
  ).toBe(415);
  expect(
    (
      await call(thread + '/turns', {
        method: 'POST',
        body: JSON.stringify({ ...send('hello'), root: folder }),
      })
    ).status,
  ).toBe(400);
  const ask = { method: 'POST', body: JSON.stringify(send('hello')) };
  await events(await call(thread + '/turns', ask));
  expect((await call(thread + '/turns', ask)).status).toBe(409);
  expect(fake).toHaveBeenCalledTimes(1);
});

it('shows incomplete scans, fails safely on model failure and enforces the project budget', async () => {
  const fake = vi
    .fn<ModelProvider['generate']>()
    .mockRejectedValueOnce(new Error('PRIVATE_PROVIDER_ERROR'))
    .mockRejectedValueOnce(
      new DOMException('Provider deadline', 'TimeoutError'),
    );
  const call = await start(providerOf(fake));
  const thread = await created(call);
  await writeFile(path.join(repo, 'docker-compose.yml'), 'services: [');
  const scan = await events(
    await call(thread + '/turns', {
      method: 'POST',
      body: JSON.stringify(send('Scan', 'scan')),
    }),
  );
  expect(scan[1]).toMatchObject({
    type: 'evidence',
    evidence: { complete: false, warnings: 1 },
  });
  const failed = await events(
    await call(thread + '/turns', {
      method: 'POST',
      body: JSON.stringify(send('Ask')),
    }),
  );
  expect(failed.at(-1).type).toBe('failed');
  expect(JSON.stringify(failed)).not.toContain('PRIVATE_PROVIDER_ERROR');
  const timedOut = await events(
    await call(thread + '/turns', {
      method: 'POST',
      body: JSON.stringify(send('Time out')),
    }),
  );
  expect(timedOut.at(-1)).toMatchObject({
    type: 'failed',
    detail: 'The operation reached its time limit.',
  });
  await setGenerationLimits(file, 'alpha', {
    workspaceTokens: 1,
    projectTokens: 10000,
    userTokens: 10000,
    modelTokens: 10000,
    concurrent: 1,
  });
  const limited = await events(
    await call(thread + '/turns', {
      method: 'POST',
      body: JSON.stringify(send('Try again')),
    }),
  );
  expect(limited.at(-1).detail).toContain('token budget');
  expect(fake).toHaveBeenCalledTimes(2);
  expect((await generationUsageReport(file, scope())).runs).toMatchObject([
    { status: 'unknown', chargedTokens: 2048 },
    { status: 'unknown', chargedTokens: 2048 },
  ]);
  const saved = await (await call(thread)).json();
  expect(saved.turns.slice(1)).toMatchObject([
    { status: 'failed', answer: null },
    { status: 'failed', answer: null },
    { status: 'failed', answer: null },
  ]);
});

it('cancels a disconnected browser, blocks overlapping turns and recovers an abandoned lease', async () => {
  const started = Promise.withResolvers<void>();
  const startedCancel = Promise.withResolvers<void>();
  const fake = providerOf(async (request) => {
    started.resolve();
    try {
      await setTimeout(30_000, undefined, { signal: request.signal });
    } finally {
      startedCancel.resolve();
    }
    return output;
  });
  const call = await start(fake);
  const thread = await created(call);
  const controller = new AbortController();
  const response = await call(thread + '/turns', {
    method: 'POST',
    body: JSON.stringify(send('Long request')),
    signal: controller.signal,
  });
  await started.promise;
  expect(
    (
      await call(thread + '/turns', {
        method: 'POST',
        body: JSON.stringify(send('Overlap')),
      })
    ).status,
  ).toBe(409);
  controller.abort();
  await response.body?.cancel().catch(() => {});
  await startedCancel.promise;
  await vi.waitFor(async () => {
    const saved = await (await call(thread)).json();
    expect(saved.turns[0]).toMatchObject({ status: 'cancelled', answer: null });
  });
  const id = randomUUID();
  await beginChatTurn(
    file,
    scope(),
    thread.split('/').at(-1)!,
    { id, mode: 'ask', message: 'Expired' },
    Date.now() - 121_000,
  );
  expect((await (await call(thread)).json()).turns).toContainEqual(
    expect.objectContaining({ id, status: 'interrupted' }),
  );
  const scan = await events(
    await call(thread + '/turns', {
      method: 'POST',
      body: JSON.stringify(send('Recover', 'scan')),
    }),
  );
  expect(scan.at(-1).type).toBe('done');
  expect((await (await call(thread)).json()).turns).toContainEqual(
    expect.objectContaining({ id, status: 'interrupted', answer: null }),
  );
}, 15_000);

it('validates operator bindings and upgrades schema 3 with existing accounts intact', async () => {
  expect(() =>
    validateChatBindings([
      { workspace: 'alpha', project: 'demo', root: '../repo' },
    ]),
  ).toThrow(/absolute/);
  const binding = { workspace: 'alpha', project: 'demo', root: repo };
  expect(() => validateChatBindings([binding, binding])).toThrow(/Duplicate/);
  const old = new DatabaseSync(file);
  try {
    old.exec(
      'DROP TABLE pilot_events; DROP TABLE private_pilots; DROP TABLE extension_events; DROP TABLE project_extensions; DROP TABLE chat_builds; DROP TABLE mesh_audit; DROP TABLE mesh_jobs; DROP TABLE mesh_devices; DROP TABLE chat_turns; DROP TABLE chat_threads; PRAGMA user_version = 3;',
    );
  } finally {
    old.close();
  }
  await expect(initIdentityDatabase(file)).resolves.toEqual({
    previous: 3,
    version: identitySchemaVersion,
  });
  const call = await start();
  expect((await call('/api/chat/projects')).status).toBe(200);
  await created(call);
});

it('rejects a replaced repository and bounds oversized provider output', async () => {
  const fake = providerOf(async (request) => {
    await request.onText?.('x'.repeat(17_000), request.signal!);
    return output;
  });
  const call = await start(fake);
  const thread = await created(call);
  await rename(repo, path.join(folder, 'old-repo'));
  await mkdir(repo);
  const replaced = await events(
    await call(thread + '/turns', {
      method: 'POST',
      body: JSON.stringify(send('Scan replacement', 'scan')),
    }),
  );
  expect(replaced.at(-1)).toMatchObject({
    type: 'failed',
    detail: expect.stringContaining('repository changed'),
  });
  const oversized = await events(
    await call(thread + '/turns', {
      method: 'POST',
      body: JSON.stringify(send('Produce an oversized reply')),
    }),
  );
  expect(oversized.map((event) => event.type)).toEqual(['started', 'failed']);
  expect(oversized.at(-1).detail).toContain('size limit');
  expect((await (await call(thread)).json()).turns).toMatchObject([
    { status: 'failed', answer: null },
    { status: 'failed', answer: null },
  ]);
});
