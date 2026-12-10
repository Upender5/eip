import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prepareGenerationContext } from '../../src/core/generation-context.js';
import {
  generationProfile,
  generateWithUsage,
  generationUsageReport,
  previewGeneration,
  setGenerationLimits,
} from '../../src/core/generation-usage.js';
import {
  identitySchemaVersion,
  initIdentityDatabase,
} from '../../src/core/identity-database.js';
import {
  addIdentityProject,
  addIdentityUser,
  addIdentityWorkspace,
  issueIdentityToken,
} from '../../src/core/identity-store.js';
import type { GenerationResult } from '../../src/core/model-provider.js';

const date = Date.UTC(2026, 11, 9, 12);
const clock = () => date;
let folder: string;
let file: string;
let token: string;
const scope = () => ({ workspace: 'alpha', project: 'demo', token });
const request = () => ({
  ...scope(),
  prompt: 'Sensitive synthetic prompt',
  evidence: [],
  contextTokens: 2048,
  replyTokens: 16,
});
const answer: GenerationResult = {
  model: 'qwen3.5:2b',
  text: 'Synthetic answer',
  finishReason: 'stop',
  usage: { promptTokens: 18, outputTokens: 2, loadMs: 5, totalMs: 10 },
};
const limits = (count: number, concurrent = 2) => ({
  workspaceTokens: count,
  projectTokens: count,
  userTokens: count,
  modelTokens: count,
  concurrent,
});
const provider = (generate = vi.fn(async () => answer)) => ({
  generate,
  listModels: async () => [answer.model],
});
beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'eip usage '));
  file = path.join(folder, 'controller.sqlite');
  await initIdentityDatabase(file);
  await addIdentityUser(file, 'owner', 'Owner');
  await addIdentityWorkspace(file, 'alpha', 'owner', 'Alpha');
  await addIdentityProject(file, 'alpha', 'demo', 'Demo');
  token = (await issueIdentityToken(file, 'owner')).token;
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

it('migrates a Stage 12 database without losing identity tokens and initializes the versioned profile', async () => {
  const old = new DatabaseSync(file);
  try {
    old.exec(
      'DROP TABLE pilot_events; DROP TABLE private_pilots; DROP TABLE extension_events; DROP TABLE project_extensions; DROP TABLE chat_builds; DROP TABLE mesh_audit; DROP TABLE mesh_jobs; DROP TABLE mesh_devices; DROP TABLE chat_turns; DROP TABLE chat_threads; DROP TABLE usage_runs; DROP TABLE usage_policies; DROP TABLE generation_profiles; PRAGMA user_version = 2;',
    );
  } finally {
    old.close();
  }
  await expect(initIdentityDatabase(file)).resolves.toEqual({
    previous: 2,
    version: identitySchemaVersion,
  });
  await expect(generationProfile(file)).resolves.toMatchObject({
    id: 'local-qwen',
    revision: 1,
    model: 'qwen3.5:2b',
    contextTokens: 2048,
  });
  await expect(
    generationUsageReport(file, scope(), date),
  ).resolves.toMatchObject({ runs: [] });
});

it('reserves reply space and reports omitted evidence without dispatching an oversized required prompt', async () => {
  const planned = prepareGenerationContext(
    'Explain café',
    ['Short evidence', '🚀'.repeat(120)],
    360,
    20,
  );
  expect(planned.context).toMatchObject({
    included: [1],
    omitted: [2],
    inputBudget: 340,
  });
  expect(planned.prepared).not.toContain('🚀');
  await expect(
    previewGeneration(
      file,
      { ...request(), evidence: ['short'], contextTokens: 380 },
      date,
    ),
  ).resolves.toMatchObject({
    reserveTokens: 2048,
    blockedBy: null,
    context: { included: [1] },
  });
  const local = provider();
  await expect(
    generateWithUsage(file, { ...request(), contextTokens: 280 }, local, clock),
  ).rejects.toThrow(/too large/);
  expect(local.generate).not.toHaveBeenCalled();
  expect((await generationUsageReport(file, scope(), date)).runs).toEqual([]);
});

it('settles measured usage, stores no prompt or answer, and blocks reused request IDs', async () => {
  const local = provider();
  const id = 'a1111111-1111-1111-1111-111111111111';
  const args = {
    ...request(),
    requestId: id,
    evidence: ['Optional confidential evidence'],
  };
  await expect(
    generateWithUsage(file, args, local, clock),
  ).resolves.toMatchObject({ requestId: id, chargedTokens: 20 });
  await expect(generateWithUsage(file, args, local, clock)).rejects.toThrow(
    /already been used/,
  );
  const report = await generationUsageReport(file, scope(), date);
  expect(report.remaining.user).toBe(8192 - 20);
  expect(report.runs).toMatchObject([
    {
      profileRevision: 1,
      chargedTokens: 20,
      reservedTokens: 2048,
      status: 'completed',
      promptTokens: 18,
      outputTokens: 2,
      evidenceIncluded: 1,
    },
  ]);
  const bytes = await readFile(file);
  for (const text of [args.prompt, args.evidence[0]!, answer.text])
    expect(bytes.includes(Buffer.from(text))).toBe(false);
  expect(local.generate).toHaveBeenCalledTimes(1);
});

it('atomically checks quotas while another request is in flight and releases unused tokens after settlement', async () => {
  await setGenerationLimits(file, 'alpha', limits(2068));
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<GenerationResult>();
  const first = generateWithUsage(
    file,
    request(),
    {
      listModels: async () => [],
      generate() {
        started.resolve();
        return finish.promise;
      },
    },
    clock,
  );
  await started.promise;
  try {
    const local = provider();
    await expect(
      generateWithUsage(file, request(), local, clock),
    ).rejects.toThrow(/Daily workspace token budget/);
    expect(local.generate).not.toHaveBeenCalled();
  } finally {
    finish.resolve(answer);
    await first;
  }
  await expect(
    generateWithUsage(file, request(), provider(), clock),
  ).resolves.toMatchObject({ chargedTokens: 20 });
});

it.each(['workspace', 'project', 'user', 'model'] as const)(
  'enforces the %s cap and resets daily accounting',
  async (name) => {
    const policy = { ...limits(10000), [name + 'Tokens']: 2048 };
    await setGenerationLimits(file, 'alpha', policy);
    await generateWithUsage(file, request(), provider(), clock);
    await expect(
      generateWithUsage(file, request(), provider(), clock),
    ).rejects.toThrow('Daily ' + name + ' token budget');
    const tomorrow = () => date + 86_400_000;
    await expect(
      generateWithUsage(file, request(), provider(), tomorrow),
    ).resolves.toMatchObject({ chargedTokens: 20 });
  },
);

it('keeps unknown charges on failure and cancellation and frees the concurrency slot', async () => {
  await setGenerationLimits(file, 'alpha', limits(10000, 1));
  const error = new Error('Local provider stopped');
  const local = provider(
    vi.fn(async () => {
      throw error;
    }),
  );
  await expect(generateWithUsage(file, request(), local, clock)).rejects.toBe(
    error,
  );
  const controller = new AbortController();
  const aborting = provider(
    vi.fn(async () => {
      controller.abort();
      return answer;
    }),
  );
  await expect(
    generateWithUsage(
      file,
      { ...request(), signal: controller.signal },
      aborting,
      clock,
    ),
  ).rejects.toThrow();
  const report = await generationUsageReport(file, scope(), date);
  expect(report.active).toBe(0);
  expect(report.remaining.user).toBe(10000 - 4096);
  expect(report.runs.map((run) => run.status).sort()).toEqual([
    'cancelled',
    'unknown',
  ]);
  expect(
    report.runs.every(
      (run) => run.promptTokens === null && run.chargedTokens === 2048,
    ),
  ).toBe(true);
});

it('holds concurrency until a lease expires, then keeps the charge and rejects late settlement', async () => {
  await setGenerationLimits(file, 'alpha', limits(12000, 1));
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<GenerationResult>();
  let now = date;
  const live = generateWithUsage(
    file,
    request(),
    {
      listModels: async () => [],
      generate() {
        started.resolve();
        return finish.promise;
      },
    },
    () => now,
  );
  const rejection = expect(live).rejects.toThrow(/expired/);
  await started.promise;
  try {
    await expect(
      generateWithUsage(file, request(), provider(), clock),
    ).rejects.toThrow(/concurrency/);
    now += 121_000;
    await generateWithUsage(file, request(), provider(), () => now);
  } finally {
    finish.resolve(answer);
    await rejection;
  }
  const report = await generationUsageReport(file, scope(), now);
  expect(report.runs).toMatchObject([
    { status: 'completed', chargedTokens: 20 },
    { status: 'unknown', chargedTokens: 2048 },
  ]);
});

it('denies generation and usage reports outside the token’s workspace', async () => {
  await addIdentityUser(file, 'other', 'Other');
  await addIdentityWorkspace(file, 'beta', 'other', 'Beta');
  await addIdentityProject(file, 'beta', 'demo', 'Private');
  const local = provider();
  const denied = { ...request(), workspace: 'beta' };
  await expect(generateWithUsage(file, denied, local, clock)).rejects.toThrow(
    /unavailable/,
  );
  await expect(generationUsageReport(file, denied, date)).rejects.toThrow(
    /unavailable/,
  );
  expect(local.generate).not.toHaveBeenCalled();
});
