import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdtemp,
  mkdir,
  readFile,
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

async function start(provider?: ModelProvider) {
  server = await createChatServer(
    file,
    [{ workspace: 'alpha', project: 'demo', root: repo }],
    provider,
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
      'DROP TABLE mesh_audit; DROP TABLE mesh_jobs; DROP TABLE mesh_devices; DROP TABLE chat_turns; DROP TABLE chat_threads; PRAGMA user_version = 3;',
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
