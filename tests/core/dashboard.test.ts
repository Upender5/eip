import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  createDashboardCredential,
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

it('serves authentic project views while enforcing read-only role and project boundaries', async () => {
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
  const config = validateDashboardConfig({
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
  });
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
});
