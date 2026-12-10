import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyFileChange,
  approvalFor,
  loadFilePlan,
} from '../../src/core/file-workflow.js';
import {
  checkInventoryStock,
  planInventoryBuild,
  planInventoryRollback,
  reviewInventoryPlan,
} from '../../src/core/inventory-build.js';

const initial = '{\r\n  "lowStockThreshold": 5\r\n}\r\n';
let repo: string;
let workspace: string;
let target: string;

function git(...args: string[]) {
  return execFileSync(
    'git',
    ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args],
    { cwd: repo, encoding: 'utf8' },
  ).trim();
}

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), 'eip inventory '));
  repo = path.join(workspace, 'fixture');
  execFileSync('git', ['init', '-b', 'feat/inventory', 'fixture'], {
    cwd: workspace,
    stdio: 'ignore',
  });
  git('config', 'user.name', 'EIP Fixture');
  git('config', 'user.email', 'eip@example.invalid');
  target = path.join(repo, 'inventory-settings.json');
  await writeFile(target, initial);
  git('add', 'inventory-settings.json');
  git('commit', '-m', 'Add fixture policy');
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true, maxRetries: 3 });
});

describe('Stage 16 inventory feature', () => {
  it('previews the tracked change and verifies the exact approved application and rollback', async () => {
    const preview = await planInventoryBuild(
      repo,
      'Set low stock threshold to 8.',
    );
    expect(preview.git?.head).toBe(git('rev-parse', 'HEAD'));
    expect(preview.diff).toContain('+  "lowStockThreshold": 8');
    expect(preview.findings).toEqual([
      {
        rule: 'stock-policy-changed',
        path: 'inventory-settings.json',
        line: 2,
        before: 5,
        after: 8,
      },
    ]);
    expect(preview.acceptance).toMatchObject([
      { quantity: 7, passed: true },
      { quantity: 8, passed: true },
      { quantity: 9, passed: true },
    ]);
    expect(await readFile(target, 'utf8')).toBe(initial);
    const stored = path.join(workspace, 'plan.json');
    await writeFile(stored, JSON.stringify(preview));
    const plan = await loadFilePlan(stored);
    expect(approvalFor(plan)).toBe(preview.approval);
    const auditPath = path.join(workspace, 'apply.jsonl');
    const apply = await applyFileChange(
      plan,
      preview.approval,
      repo,
      undefined,
      { auditPath, riskApproval: preview.riskApproval! },
    );
    expect(apply.completed).toEqual([
      'approved',
      'precondition-checked',
      'applied',
      'verified',
    ]);
    expect(await checkInventoryStock(repo, '8')).toEqual({
      quantity: 8,
      threshold: 8,
      status: 'low',
    });
    expect(await checkInventoryStock(repo, '9')).toMatchObject({
      status: 'normal',
    });
    const rollback = await planInventoryRollback(plan, repo);
    const inverse = path.join(workspace, 'rollback.json');
    await writeFile(inverse, JSON.stringify(rollback));
    const reversed = await applyFileChange(
      await loadFilePlan(inverse),
      rollback.approval,
      repo,
      undefined,
      {
        auditPath: path.join(workspace, 'rollback.jsonl'),
        riskApproval: rollback.riskApproval!,
      },
    );
    expect(reversed.completed).toContain('verified');
    expect(await readFile(target, 'utf8')).toBe(initial);
    expect(await checkInventoryStock(repo, '8')).toMatchObject({
      status: 'normal',
    });
    expect(await readFile(auditPath, 'utf8')).toContain(
      '"phase":"authorized-write"',
    );
    expect(git('status', '--porcelain')).toBe('');
  }, 15_000);

  it('refuses a wrong digest, missing risk approval, and a stale source revision', async () => {
    const preview = await planInventoryBuild(
      repo,
      'Set low stock threshold to 8',
    );
    const file = path.join(workspace, 'plan.json');
    await writeFile(file, JSON.stringify(preview));
    const plan = await loadFilePlan(file);
    expect((await applyFileChange(plan, 'wrong', repo)).error).toMatch(
      /approval/iu,
    );
    expect((await applyFileChange(plan, preview.approval, repo)).error).toMatch(
      /risk approval/iu,
    );
    git('commit', '--allow-empty', '-m', 'Advance revision');
    const result = await applyFileChange(
      plan,
      preview.approval,
      repo,
      undefined,
      {
        auditPath: path.join(workspace, 'stale.jsonl'),
        riskApproval: preview.riskApproval!,
      },
    );
    expect(result.error).toMatch(/differs from the preview/iu);
    expect(await readFile(target, 'utf8')).toBe(initial);
  }, 15_000);

  it('refuses unsupported requests, protected branches, noncanonical settings, and tampered content', async () => {
    await expect(
      planInventoryBuild(repo, 'Set low stock threshold to 0'),
    ).rejects.toThrow(/request/iu);
    const preview = await planInventoryBuild(
      repo,
      'Set low stock threshold to 8',
    );
    expect(() =>
      reviewInventoryPlan({
        ...preview,
        after: preview.after.replace('8', '9'),
      }),
    ).toThrow(/requested threshold/iu);
    await expect(checkInventoryStock(repo, '-1')).rejects.toThrow(/quantity/iu);
    git('branch', '-m', 'main');
    await expect(
      planInventoryBuild(repo, 'Set low stock threshold to 8'),
    ).rejects.toThrow(/feature branch/iu);
    git('branch', '-m', 'feat/inventory');
    await writeFile(target, '{"lowStockThreshold":5,"extra":true}');
    await expect(
      planInventoryBuild(repo, 'Set low stock threshold to 8'),
    ).rejects.toThrow(/settings format/iu);
  }, 15_000);

  it('preserves intervening file changes and refuses to roll them back', async () => {
    const preview = await planInventoryBuild(
      repo,
      'Set low stock threshold to 8',
    );
    const saved = path.join(workspace, 'plan.json');
    await writeFile(saved, JSON.stringify(preview));
    const plan = await loadFilePlan(saved);
    const intervening = initial.replace('5', '7');
    await writeFile(target, intervening);
    const result = await applyFileChange(
      plan,
      preview.approval,
      repo,
      undefined,
      {
        auditPath: path.join(workspace, 'stale-bytes.jsonl'),
        riskApproval: preview.riskApproval!,
      },
    );
    expect(result.error).toMatch(/file differs/iu);
    await expect(planInventoryRollback(plan, repo)).rejects.toThrow(
      /changed since application/iu,
    );
    expect(await readFile(target, 'utf8')).toBe(intervening);
  }, 15_000);
});
