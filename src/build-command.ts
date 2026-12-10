import path from 'node:path';
import type { Command } from 'commander';

interface BuildOptions {
  repo: string;
  plan: string;
}

function print(result: unknown) {
  console.log(JSON.stringify(result));
}

export function registerBuildCommand(program: Command, signal?: AbortSignal) {
  const build = program
    .command('build')
    .description('Review and approve an inventory feature change');
  const target = (command: Command) =>
    command.requiredOption('--repo <path>', 'Local inventory project');
  const savedPlan = (command: Command) =>
    target(command).requiredOption('--plan <path>', 'Saved build plan JSON');

  target(
    build
      .command('plan <request>')
      .description('Preview a low-stock threshold change'),
  ).action(async (request: string, { repo }: { repo: string }) => {
    const { planInventoryBuild } = await import('./core/inventory-build.js');
    print(await planInventoryBuild(repo, request, signal));
  });

  savedPlan(
    build
      .command('rollback')
      .description('Preview restoration of the original settings'),
  ).action(async ({ repo, plan }: BuildOptions) => {
    const { planInventoryRollback } = await import('./core/inventory-build.js');
    const { loadFilePlan } = await import('./core/file-workflow.js');
    print(
      await planInventoryRollback(
        await loadFilePlan(plan, signal),
        repo,
        signal,
      ),
    );
  });

  savedPlan(
    build
      .command('apply')
      .description(
        'Apply the reviewed feature or rollback and record the result',
      ),
  )
    .requiredOption('--approve <digest>', 'Exact plan digest from the preview')
    .requiredOption(
      '--approve-risk <digest>',
      'Separate configuration-write approval',
    )
    .requiredOption(
      '--audit <path>',
      'New audit file outside the target repository',
    )
    .action(
      async (
        options: BuildOptions & {
          approve: string;
          approveRisk: string;
          audit: string;
        },
      ) => {
        const { applyFileChange, loadFilePlan } =
          await import('./core/file-workflow.js');
        const { reviewInventoryPlan } =
          await import('./core/inventory-build.js');
        const plan = await loadFilePlan(options.plan, signal);
        const review = reviewInventoryPlan(plan);
        if (!review.acceptance.every(({ passed }) => passed))
          throw new Error('The proposed settings failed acceptance checks.');
        const audit = path.relative(plan.root, path.resolve(options.audit));
        if (!(
          path.isAbsolute(audit) ||
          audit === '..' ||
          audit.startsWith('..' + path.sep)
        ))
          throw new Error(
            'Choose an audit file outside the target repository.',
          );
        const result = await applyFileChange(
          plan,
          options.approve,
          options.repo,
          signal,
          {
            riskApproval: options.approveRisk,
            auditPath: options.audit,
          },
        );
        print({
          ...result,
          acceptance: result.completed.includes('verified')
            ? review.acceptance
            : [],
        });
        if (result.error)
          process.exitCode =
            signal?.aborted && !result.completed.includes('applied') ? 130 : 1;
      },
    );

  target(
    build
      .command('stock <quantity>')
      .description('Check stock using the current inventory settings'),
  ).action(async (quantity: string, { repo }: { repo: string }) => {
    const { checkInventoryStock } = await import('./core/inventory-build.js');
    print(await checkInventoryStock(repo, quantity, signal));
  });
}
