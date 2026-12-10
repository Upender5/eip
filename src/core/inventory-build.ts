import path from 'node:path';
import { readTextFile } from './file-content.js';
import {
  approvalFor,
  planFileChange,
  planRollback,
  riskApprovalFor,
  type FileTaskPlan,
} from './file-workflow.js';
import { isProtectedBranch } from './git-write-safety.js';
import { resolveRepositoryDirectory } from './repository-path.js';

const settingsFile = 'inventory-settings.json';
const rollbackRequirement = 'Restore the original reviewed file bytes.';

function requirement(threshold: number) {
  return `Set low stock threshold to ${threshold}`;
}

function settings(text: string) {
  const format =
    /^\{(\r?\n) {2}"lowStockThreshold": ([1-9]\d{0,3})\1\}\1$/u.exec(text);
  if (!format || format[0] !== text)
    throw new Error(
      'Use the three-line inventory settings format with an integer threshold from 1 to 9999.',
    );
  return { threshold: Number(format[2]), newline: format[1] };
}

function classifyStock(quantity: number, threshold: number) {
  return quantity <= threshold ? 'low' : 'normal';
}

export function reviewInventoryPlan(plan: FileTaskPlan) {
  if (
    plan.task.file !== settingsFile ||
    !plan.git?.index ||
    isProtectedBranch(plan.git.branch)
  )
    throw new Error(
      'Use the tracked inventory settings file on an attached, committed feature branch.',
    );
  const before = settings(plan.before);
  const after = settings(plan.after);
  const rollback = plan.task.requirement === rollbackRequirement;
  if (
    before.newline !== after.newline ||
    before.threshold === after.threshold ||
    (!rollback && plan.task.requirement !== requirement(after.threshold))
  )
    throw new Error(
      'The feature plan must change only the requested threshold.',
    );

  const acceptance = [
    { quantity: after.threshold - 1, expected: 'low' },
    { quantity: after.threshold, expected: 'low' },
    { quantity: after.threshold + 1, expected: 'normal' },
  ].map(({ quantity, expected }) => {
    const actual = classifyStock(quantity, after.threshold);
    return { quantity, expected, actual, passed: expected === actual };
  });
  return {
    ...plan,
    approval: approvalFor(plan),
    riskApproval: riskApprovalFor(plan),
    state: 'awaiting-approval',
    requirements: [
      plan.task.requirement,
      'Classify quantities at or below the configured threshold as low stock.',
      'Classify quantities above the threshold as normal.',
    ],
    steps: [
      'review-diff-and-acceptance',
      'approve-exact-plan-and-risk',
      'replace-tracked-settings',
      'verify-exact-bytes',
    ],
    diff: [
      `--- a/${settingsFile}`,
      `+++ b/${settingsFile}`,
      '@@ -1,3 +1,3 @@',
      ' {',
      `-  "lowStockThreshold": ${before.threshold}`,
      `+  "lowStockThreshold": ${after.threshold}`,
      ' }',
      '',
    ].join('\n'),
    findings: [
      {
        rule: 'stock-policy-changed',
        path: settingsFile,
        line: 2,
        before: before.threshold,
        after: after.threshold,
      },
    ],
    acceptance,
  };
}

export async function planInventoryBuild(
  repo: string,
  request: string,
  signal?: AbortSignal,
) {
  const matched = /^set low stock threshold to ([1-9]\d{0,3})\.?$/iu.exec(
    request.trim(),
  );
  if (!matched)
    throw new Error(
      'Use a request like "Set low stock threshold to 8" with a value from 1 to 9999.',
    );
  const threshold = Number(matched[1]);
  const plan = await planFileChange({
    repo,
    file: settingsFile,
    requirement: requirement(threshold),
    replacement: {
      transform: (text) => {
        const { newline } = settings(text);
        return ['{', `  "lowStockThreshold": ${threshold}`, '}', ''].join(
          newline,
        );
      },
    },
    signal,
  });
  return reviewInventoryPlan(plan);
}

export async function planInventoryRollback(
  plan: FileTaskPlan,
  repo: string,
  signal?: AbortSignal,
) {
  reviewInventoryPlan(plan);
  if (plan.task.requirement === rollbackRequirement)
    throw new Error('Pass the original build plan when requesting rollback.');
  return reviewInventoryPlan(await planRollback(plan, repo, signal));
}

export async function checkInventoryStock(
  repo: string,
  quantity: string,
  signal?: AbortSignal,
) {
  const stock = Number(quantity);
  if (!/^\d{1,10}$/u.test(quantity) || stock > 1_000_000_000)
    throw new Error('Use a whole stock quantity from 0 to 1000000000.');
  const root = await resolveRepositoryDirectory(repo);
  const input = await readTextFile(path.join(root, settingsFile), {
    repositoryRoot: root,
    maxBytes: 128,
    signal,
  });
  if (input.status !== 'ok')
    throw new Error('Could not read the inventory settings.');
  const { threshold } = settings(input.text);
  return {
    quantity: stock,
    threshold,
    status: classifyStock(stock, threshold),
  };
}
