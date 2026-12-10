import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  createDashboardCredential,
  loadDashboardConfig,
  migrateDashboardConfig,
  validateDashboardConfig,
} from '../../src/core/dashboard-config.js';
import { createDashboardServer } from '../../src/core/dashboard-server.js';
import {
  executeRun,
  newRun,
  type WorkerInput,
} from '../../src/core/orchestration.js';
import { openRunState } from '../../src/core/orchestration-state.js';
import { questionnaire } from '../../src/core/project-knowledge.js';

it('rejects bad version, path, roles, grants and duplicate dashboard credentials', () => {
  const { tokenHash } = createDashboardCredential();
  const root = path.resolve('fixture');
  const project = { id: 'alpha', name: 'Alpha', root };
  const user = {
    id: 'engineer',
    role: 'reviewer',
    projects: ['alpha'],
    tokenHash,
  };
  const base = { version: 1, projects: [project], users: [user] };
  expect(validateDashboardConfig(base).users[0]?.role).toBe('reviewer');
  expect(() => validateDashboardConfig({ ...base, version: 0 })).toThrow(
    /version/,
  );
  expect(() =>
    validateDashboardConfig({
      ...base,
      projects: [{ ...project, root: '../outside' }],
    }),
  ).toThrow(/absolute/);
  for (const field of ['root', 'workflow', 'requirements']) {
    expect(() =>
      validateDashboardConfig({
        ...base,
        projects: [{ ...project, [field]: `${root}\r\ninvalid` }],
      }),
    ).toThrow(/without control characters/);
  }
  expect(() =>
    validateDashboardConfig({ ...base, users: [{ ...user, role: 'admin' }] }),
  ).toThrow(/role/);
  expect(() =>
    validateDashboardConfig({
      ...base,
      users: [{ ...user, projects: ['unknown'] }],
    }),
  ).toThrow(/grants/);
  expect(() =>
    validateDashboardConfig({
      ...base,
      users: [user, { ...user, id: 'other' }],
    }),
  ).toThrow(/unique/);
});

it('rejects malformed and mixed report shapes in dashboard v2', () => {
  const root = path.resolve('project');
  const project = { id: 'alpha', name: 'Alpha', root };
  const user = {
    id: 'viewer',
    role: 'viewer',
    projects: ['alpha'],
    tokenHash: createDashboardCredential().tokenHash,
  };
  for (const reports of [null, [], { extra: true }]) {
    expect(() =>
      validateDashboardConfig({
        version: 2,
        projects: [{ ...project, reports }],
        users: [user],
      }),
    ).toThrow(/configuration/iu);
  }
  expect(() =>
    validateDashboardConfig({
      version: 2,
      projects: [{ ...project, workflow: root }],
      users: [user],
    }),
  ).toThrow(/unknown field/iu);
  expect(() =>
    validateDashboardConfig({
      version: 1,
      projects: [{ ...project, reports: {} }],
      users: [user],
    }),
  ).toThrow(/unknown field/iu);
  expect(() =>
    validateDashboardConfig({
      version: 2,
      projects: [{ ...project, reports: { workflow: root + '\u0009invalid' } }],
      users: [user],
    }),
  ).toThrow(/control characters/iu);
  expect(() =>
    validateDashboardConfig({
      version: 2,
      projects: [project],
      users: [{ ...user, projects: ['other'] }],
    }),
  ).toThrow(/unique configured projects/iu);
  expect(
    validateDashboardConfig({
      version: 2,
      projects: [{ ...project, reports: {} }],
      users: [user],
    }).projects,
  ).toEqual([project]);
});

async function migrationFixture(
  run: (files: {
    original: string;
    candidate: string;
    rollback: string;
    folder: string;
    config: object;
  }) => Promise<void>,
) {
  const folder = await mkdtemp(
    path.join(tmpdir(), 'eip dashboard migration café '),
  );
  const original = path.join(folder, 'legacy configuration.json');
  const candidate = path.join(folder, 'candidate.json');
  const rollback = path.join(folder, 'rollback.json');
  const config = {
    version: 1,
    projects: [
      {
        id: 'alpha',
        name: 'Alpha',
        root: path.join(folder, 'project café'),
        workflow: path.join(folder, 'workflow.json'),
        requirements: path.join(folder, 'requirements.json'),
      },
      { id: 'beta', name: 'Beta', root: path.join(folder, 'other') },
    ],
    users: [
      {
        id: 'reviewer',
        role: 'reviewer',
        projects: ['alpha'],
        tokenHash: createDashboardCredential().tokenHash,
      },
    ],
  };
  try {
    await writeFile(original, JSON.stringify(config, null, 2));
    await run({ original, candidate, rollback, folder, config });
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

it('converts v1 to v2 and back with identical paths, roles, credential hashes, and grants', async () => {
  await migrationFixture(async ({ original, candidate, rollback, config }) => {
    const bytes = await readFile(original, 'utf8');
    const receipt = await migrateDashboardConfig(original, candidate, 2);
    expect(receipt).toEqual({ from: 1, to: 2, projects: 2, users: 1 });
    const v2 = JSON.parse(await readFile(candidate, 'utf8')) as {
      version: number;
      projects: Record<string, unknown>[];
    };
    expect(v2.version).toBe(2);
    expect(v2.projects[0]).toHaveProperty('reports.workflow');
    expect(v2.projects[0]).not.toHaveProperty('workflow');
    expect(v2.projects[1]).not.toHaveProperty('reports');
    expect(await loadDashboardConfig(candidate)).toEqual(
      await loadDashboardConfig(original),
    );
    await expect(
      migrateDashboardConfig(candidate, rollback, 1),
    ).resolves.toMatchObject({ from: 2, to: 1 });
    expect(JSON.parse(await readFile(rollback, 'utf8'))).toEqual(config);
    expect(await readFile(original, 'utf8')).toBe(bytes);
  });
});

it('never overwrites the source or an existing destination, even when converters race', async () => {
  await migrationFixture(async ({ original, candidate, folder }) => {
    const bytes = await readFile(original, 'utf8');
    await expect(migrateDashboardConfig(original, original, 2)).rejects.toThrow(
      /destination already exists/iu,
    );
    await expect(
      migrateDashboardConfig(original, candidate, 1),
    ).rejects.toThrow(/already uses/iu);
    const racing = await Promise.allSettled([
      migrateDashboardConfig(original, candidate, 2),
      migrateDashboardConfig(original, candidate, 2),
    ]);
    expect(racing.filter(({ status }) => status === 'fulfilled')).toHaveLength(
      1,
    );
    expect(racing).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining({
        message: expect.stringMatching(/destination already exists/iu),
      }),
    });
    const published = await readFile(candidate, 'utf8');
    await expect(
      migrateDashboardConfig(original, candidate, 2),
    ).rejects.toThrow(/destination already exists/iu);
    expect(await readFile(candidate, 'utf8')).toBe(published);
    expect(await readFile(original, 'utf8')).toBe(bytes);
    expect((await readdir(folder)).sort()).toEqual([
      'candidate.json',
      'legacy configuration.json',
    ]);
  });
});

it('rejects malformed, missing and oversized paths or inputs before publishing a candidate', async () => {
  await migrationFixture(async ({ original, candidate, folder }) => {
    await expect(
      migrateDashboardConfig(original, path.join(folder, 'candidate.txt'), 2),
    ).rejects.toThrow(/JSON destination/iu);
    await expect(
      migrateDashboardConfig(
        original,
        path.join(folder, 'missing', 'candidate.json'),
        2,
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const alias = path.join(folder, 'alias');
    const actual = path.join(folder, 'actual');
    await mkdir(actual);
    await symlink(actual, alias, 'junction');
    await expect(
      migrateDashboardConfig(
        original,
        path.join(alias, 'through-alias.json'),
        2,
      ),
    ).rejects.toThrow(/symbolic link or junction/iu);
    await writeFile(original, '{');
    await expect(
      migrateDashboardConfig(original, candidate, 2),
    ).rejects.toThrow(/valid UTF-8 JSON/iu);
    await writeFile(original, ' '.repeat(32_769));
    await expect(
      migrateDashboardConfig(original, candidate, 2),
    ).rejects.toThrow(/bounded/iu);
    expect(await readdir(actual)).toEqual([]);
    expect((await readdir(folder)).sort()).toEqual([
      'actual',
      'alias',
      'legacy configuration.json',
    ]);
  });
});

it.each([1, 2])(
  'serves the same project views and authorization with dashboard configuration v%i',
  checkDashboardViews,
);

async function checkDashboardViews(version: number) {
  const folder = await mkdtemp(path.join(tmpdir(), 'eip dashboard café '));
  const root = path.join(folder, 'repo');
  const state = path.join(folder, 'run.json');
  const requirements = path.join(folder, 'requirements.json');
  const reviewer = createDashboardCredential();
  const viewer = createDashboardCredential();
  await mkdir(root);
  await writeFile(path.join(root, 'package.json'), '{}');
  await writeFile(
    path.join(root, 'index.js'),
    'export const NO_SOURCE_CONTENT = 1;',
  );
  await writeFile(
    requirements,
    JSON.stringify({
      ...questionnaire,
      objective: 'Compare runtime options',
      category: 'programming-language-runtime',
      candidates: ['nodejs', 'go'],
      asOf: '2026-12-04',
      versions: { nodejs: '24' },
    }),
  );
  const store = await openRunState(root, state);
  const run = newRun(
    'Review the test fixture',
    store.root,
    store.originalIdentity,
  );
  const finish = (input: WorkerInput) => ({
    schema: 1 as const,
    task: input.task,
    summary: 'Ready',
    needsAttention: false,
  });
  await executeRun(
    run,
    () => ({
      research: finish,
      product: finish,
      architecture: finish,
      development: finish,
      qa: finish,
    }),
    store.save,
  );
  const original = path.join(folder, 'dashboard-v1.json');
  const next = path.join(folder, 'dashboard-v2.json');
  await writeFile(
    original,
    JSON.stringify({
      version: 1,
      projects: [
        { id: 'alpha', name: 'Alpha', root, workflow: state, requirements },
        {
          id: 'broken',
          name: 'Missing project',
          root: path.join(folder, 'PRIVATE_PATH_MARKER'),
        },
        { id: 'other', name: 'Hidden project', root },
      ],
      users: [
        {
          id: 'reviewer',
          role: 'reviewer',
          tokenHash: reviewer.tokenHash,
          projects: ['alpha', 'broken'],
        },
        {
          id: 'viewer',
          role: 'viewer',
          tokenHash: viewer.tokenHash,
          projects: ['alpha'],
        },
      ],
    }),
  );
  if (version === 2) await migrateDashboardConfig(original, next, 2);
  const config = await loadDashboardConfig(version === 1 ? original : next);
  const server = await createDashboardServer(config);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('No test port');
    const base = `http://127.0.0.1:${address.port}`;
    const get = (endpoint: string, token?: string, options?: RequestInit) =>
      fetch(base + endpoint, {
        ...options,
        headers: {
          ...(options?.headers ?? {}),
          ...(token && { Authorization: 'Bearer ' + token }),
        },
      });
    const page = await get('/');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain(
      "frame-ancestors 'none'",
    );
    expect(await page.text()).toContain('EIP Workspace');
    expect((await get('/dashboard.css')).status).toBe(200);
    expect((await get('/dashboard.js')).status).toBe(200);
    expect((await get('/healthz')).status).toBe(200);
    expect((await get('/api/projects')).status).toBe(401);
    expect(
      (await get('/api/projects', createDashboardCredential().token)).status,
    ).toBe(401);
    const profile = await (await get('/api/projects', viewer.token)).json();
    expect(profile).toEqual({
      user: { id: 'viewer', role: 'viewer' },
      projects: [{ id: 'alpha', name: 'Alpha' }],
    });
    expect(
      (await get('/api/projects/other/analysis', reviewer.token)).status,
    ).toBe(404);
    expect(
      (await get('/api/projects/alpha/%2e%2e%2fworkflow', reviewer.token))
        .status,
    ).toBe(404);
    expect(
      (await get('/api/projects/alpha/workflow', viewer.token)).status,
    ).toBe(403);
    expect(
      (await get('/api/projects/alpha/recommendations', viewer.token)).status,
    ).toBe(403);
    expect(
      (
        await get('/api/projects/alpha/workflow', reviewer.token, {
          method: 'POST',
        })
      ).status,
    ).toBe(405);
    expect(
      (
        await get('/api/projects', reviewer.token, {
          headers: { Origin: 'https://example.invalid' },
        })
      ).status,
    ).toBe(403);
    const invalidHost = await new Promise<number | undefined>(
      (resolve, reject) => {
        const outgoing = request(
          base + '/api/projects',
          {
            headers: {
              Host: 'example.invalid',
              Authorization: 'Bearer ' + reviewer.token,
            },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        );
        outgoing.on('error', reject);
        outgoing.end();
      },
    );
    expect(invalidHost).toBe(403);

    const analysis = await get('/api/projects/alpha/analysis', viewer.token);
    expect(analysis.status).toBe(200);
    expect(analysis.headers.get('cache-control')).toBe('no-store');
    const rawAnalysis = await analysis.text();
    expect(rawAnalysis).not.toContain('NO_SOURCE_CONTENT');
    expect(JSON.parse(rawAnalysis)).toMatchObject({
      complete: true,
      fileCount: 2,
      evidence: [{ manifest: 'package.json' }],
    });
    const workflow = await (
      await get('/api/projects/alpha/workflow', reviewer.token)
    ).json();
    expect(workflow).toMatchObject({
      status: 'awaiting-approval',
      tasks: expect.arrayContaining([
        {
          id: 'qa',
          attempts: 1,
          state: 'succeeded',
          durationMs: expect.any(Number),
          failure: null,
          needsAttention: false,
        },
      ]),
    });
    expect(workflow).not.toHaveProperty('approval');
    const comparison = await (
      await get('/api/projects/alpha/recommendations', reviewer.token)
    ).json();
    expect(comparison).toMatchObject({
      leaders: ['nodejs'],
      alternatives: expect.arrayContaining([
        expect.objectContaining({
          id: 'nodejs',
          provenance: expect.stringContaining('github.com'),
          reviewStatus: 'baseline',
        }),
      ]),
    });
    expect(
      (await get('/api/projects/broken/workflow', reviewer.token)).status,
    ).toBe(404);
    const missing = await get('/api/projects/broken/analysis', reviewer.token);
    expect(missing.status).toBe(503);
    expect(await missing.text()).not.toContain('PRIVATE_PATH_MARKER');
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
    await rm(folder, { recursive: true, force: true });
  }
}
