import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { planInventoryBuild } from '../../src/core/inventory-build.js';
import {
  inspectSystemDesign,
  loadSystemDesign,
  reviewSystemDesign,
} from '../../src/core/system-design.js';
import sample from '../../docs/examples/inventory-system-design.json' with { type: 'json' };

describe('Stage 17 architecture specification', () => {
  it('captures the design, alternatives, and diagram with a deterministic digest', () => {
    const report = inspectSystemDesign(sample);
    expect(report.design).toMatchObject({
      goals: sample.goals,
      constraints: sample.constraints,
      assumptions: sample.assumptions,
      questions: sample.questions,
      decisions: sample.decisions,
      interfaces: sample.interfaces,
      schemas: sample.schemas,
    });
    expect(report.diagram).toContain('subgraph zone_operator_device');
    expect(report.diagram).toContain(
      'node_browser -->|preview-build| node_chat_service',
    );
    expect(report.diagram).toContain(
      'node_chat_service -->|inventory-settings-access| node_project_settings',
    );
    expect(
      inspectSystemDesign(JSON.parse(JSON.stringify(sample))).designDigest,
    ).toBe(report.designDigest);
    expect(
      inspectSystemDesign({ ...sample, questions: [] }).designDigest,
    ).not.toBe(report.designDigest);
  });

  it.each([
    ['unsupported version', { ...sample, version: 2 }, /version/iu],
    [
      'unknown top-level field',
      { ...sample, executable: 'malformed' },
      /exactly these fields/iu,
    ],
    ['missing assumptions', { ...sample, assumptions: null }, /assumptions/iu],
    [
      'nonblank goal',
      { ...sample, goals: [{ ...sample.goals[0], statement: ' ' }] },
      /nonblank/iu,
    ],
    [
      'duplicate IDs',
      { ...sample, components: [...sample.components, sample.components[0]] },
      /duplicate identifier/iu,
    ],
    [
      'unknown trust zone',
      {
        ...sample,
        components: sample.components.map((item) => ({
          ...item,
          zone: 'missing-zone',
        })),
      },
      /trust zone reference/iu,
    ],
    [
      'disconnected endpoint',
      {
        ...sample,
        interfaces: [{ ...sample.interfaces[0], to: 'missing-node' }],
      },
      /interface destination/iu,
    ],
    [
      'unprotected crossing',
      {
        ...sample,
        interfaces: sample.interfaces.map((item, i) =>
          i === 0 ? { ...item, control: null } : item,
        ),
      },
      /without a control/iu,
    ],
    [
      'invalid alternative',
      {
        ...sample,
        decisions: [{ ...sample.decisions[0], selected: 'missing-option' }],
      },
      /selected alternative/iu,
    ],
    [
      'one alternative',
      {
        ...sample,
        decisions: [
          {
            ...sample.decisions[0],
            alternatives: sample.decisions[0]!.alternatives.slice(0, 1),
          },
        ],
      },
      /2 to 24 entries/iu,
    ],
    [
      'unknown trace interface',
      {
        ...sample,
        traces: [{ ...sample.traces[0], interfaces: ['missing-interface'] }],
      },
      /trace interface/iu,
    ],
    [
      'duplicate schema reference',
      {
        ...sample,
        traces: [
          {
            ...sample.traces[0],
            schemas: ['inventory-settings', 'inventory-settings'],
          },
        ],
      },
      /duplicate reference/iu,
    ],
    [
      'trace without storage path',
      {
        ...sample,
        traces: [{ ...sample.traces[0], interfaces: ['preview-build'] }],
      },
      /disconnected/iu,
    ],
    [
      'unknown implementation requirement',
      {
        ...sample,
        implementation: [
          { ...sample.implementation[0], requirement: 'missing' },
        ],
      },
      /implementation requirement/iu,
    ],
    [
      'duplicate check quantity',
      {
        ...sample,
        implementation: [
          {
            ...sample.implementation[0],
            checks: [
              { quantity: 8, expected: 'low' },
              { quantity: 8, expected: 'normal' },
            ],
          },
        ],
      },
      /duplicate inventory quantity/iu,
    ],
    [
      'negative check quantity',
      {
        ...sample,
        implementation: [
          {
            ...sample.implementation[0],
            checks: [{ quantity: -1, expected: 'low' }],
          },
        ],
      },
      /invalid inventory acceptance/iu,
    ],
    [
      'unsafe diagram identifier',
      { ...sample, zones: [{ ...sample.zones[0], id: 'x\nclick x' }] },
      /lowercase identifier/iu,
    ],
    [
      'secret-like text',
      { ...sample, questions: ['password = "synthetic-never-publish"'] },
      /secret-free/iu,
    ],
  ])('rejects %s', (_case, spec, message) => {
    expect(() => inspectSystemDesign(spec)).toThrow(message);
  });
});

const initial = '{\n  "lowStockThreshold": 5\n}\n';

describe('Stage 17 traceability to reviewed implementation', () => {
  let folder: string;
  let repo: string;
  let design: string;
  let plan: string;
  let target: string;

  function git(...args: string[]) {
    return execFileSync(
      'git',
      ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args],
      { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
  }

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'eip architecture '));
    repo = path.join(folder, 'stock fixture');
    execFileSync('git', ['init', '-b', 'feat/stock-design', 'stock fixture'], {
      cwd: folder,
      stdio: 'ignore',
    });
    git('config', 'user.name', 'EIP Test');
    git('config', 'user.email', 'eip@example.invalid');
    design = path.join(folder, 'design.json');
    plan = path.join(folder, 'plan.json');
    target = path.join(repo, 'inventory-settings.json');
    await writeFile(target, initial);
    await writeFile(design, JSON.stringify(sample));
    git('add', 'inventory-settings.json');
    git('commit', '-m', 'Add initial inventory policy');
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  });

  async function inputs() {
    const build = await planInventoryBuild(
      repo,
      'Set low stock threshold to 8',
    );
    await writeFile(plan, JSON.stringify(build));
    return {
      design,
      requirement: 'low-stock-boundary',
      plan,
      repo,
      expectDesign: (await loadSystemDesign(design)).designDigest,
      approvePlan: build.approval,
    };
  }

  it('links one requirement through its design artifacts to an approved current diff without writing', async () => {
    const result = await reviewSystemDesign(await inputs());
    expect(result).toMatchObject({
      status: 'verified',
      readOnly: true,
      requirement: { id: 'low-stock-boundary' },
      trace: {
        interfaces: sample.traces[0]!.interfaces,
        schemas: sample.traces[0]!.schemas,
        decisions: sample.traces[0]!.decisions,
      },
      implementation: {
        revision: git('rev-parse', 'HEAD'),
        acceptance: [
          { quantity: 7, passed: true },
          { quantity: 8, passed: true },
          { quantity: 9, passed: true },
        ],
      },
    });
    expect(result.implementation.diff).toContain('+  "lowStockThreshold": 8');
    expect(await readFile(target, 'utf8')).toBe(initial);
    expect(git('status', '--porcelain')).toBe('');
  }, 15_000);

  it('rejects unknown mappings, wrong approvals, and a changed design', async () => {
    const args = await inputs();
    await expect(
      reviewSystemDesign({ ...args, requirement: 'unknown' }),
    ).rejects.toThrow(/implementation mapping/iu);
    await expect(
      reviewSystemDesign({ ...args, approvePlan: '0'.repeat(64) }),
    ).rejects.toThrow(/approval differs/iu);
    await writeFile(design, JSON.stringify({ ...sample, questions: [] }));
    await expect(reviewSystemDesign(args)).rejects.toThrow(
      /design digest differs/iu,
    );
    expect(await readFile(target, 'utf8')).toBe(initial);
  }, 15_000);

  it('rejects both an edited file and a changed Git revision', async () => {
    const args = await inputs();
    const intervening = initial.replace('5', '7');
    await writeFile(target, intervening);
    await expect(reviewSystemDesign(args)).rejects.toThrow(
      /snapshot or Git revision/iu,
    );
    expect(await readFile(target, 'utf8')).toBe(intervening);
    await writeFile(target, initial);
    git('commit', '--allow-empty', '-m', 'Change revision');
    await expect(reviewSystemDesign(args)).rejects.toThrow(
      /snapshot or Git revision/iu,
    );
    expect(await readFile(target, 'utf8')).toBe(initial);
  }, 20_000);

  it('rejects a valid plan for another request or a contradictory acceptance case', async () => {
    const args = await inputs();
    const comparison = await planInventoryBuild(
      repo,
      'Set low stock threshold to 9',
    );
    await writeFile(plan, JSON.stringify(comparison));
    await expect(
      reviewSystemDesign({ ...args, approvePlan: comparison.approval }),
    ).rejects.toThrow(/request differs/iu);
    const original = await planInventoryBuild(
      repo,
      'Set low stock threshold to 8',
    );
    await writeFile(plan, JSON.stringify(original));
    await writeFile(
      design,
      JSON.stringify({
        ...sample,
        implementation: [
          {
            ...sample.implementation[0],
            checks: [{ quantity: 8, expected: 'normal' }],
          },
        ],
      }),
    );
    await expect(
      reviewSystemDesign({
        ...args,
        expectDesign: (await loadSystemDesign(design)).designDigest,
      }),
    ).rejects.toThrow(/does not verify the design acceptance/iu);
  }, 20_000);

  it('rejects malformed and oversized design files', async () => {
    await writeFile(design, '{');
    await expect(loadSystemDesign(design)).rejects.toThrow(
      /valid UTF-8 JSON/iu,
    );
    await writeFile(design, ' '.repeat(65_537));
    await expect(loadSystemDesign(design)).rejects.toThrow(/bounded/iu);
  });
});
