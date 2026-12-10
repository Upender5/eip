import type { Command } from 'commander';

export function registerPilotCommand(program: Command, signal?: AbortSignal) {
  const pilot = program
    .command('pilot')
    .description('Run the scoped local inventory pilot')
    .requiredOption('--db <path>', 'Local EIP controller database');
  const db = () => pilot.opts<{ db: string }>().db;
  const scope = (workspace: string, project: string) => ({
    workspace,
    project,
    token: process.env.EIP_IDENTITY_TOKEN,
  });
  const json = (value: unknown) => console.log(JSON.stringify(value));

  for (const action of ['review', 'approve'] as const) {
    const command = pilot
      .command(`${action} <workspace> <project> <proposal>`)
      .description(
        action === 'review'
          ? 'Preview the exact participant, repository, device and data scope'
          : 'Authorize the exact reviewed pilot proposal',
      )
      .requiredOption(
        '--repo <path>',
        'Sanitized or synthetic local repository',
      );
    if (action === 'approve')
      command.requiredOption(
        '--approve <digest>',
        'Exact digest from pilot review',
      );
    command.action(
      async (
        workspace: string,
        project: string,
        file: string,
        options: { repo: string; approve?: string },
      ) => {
        const { loadPilotProposal, reviewPilot, approvePilot } =
          await import('./core/private-pilot.js');
        const proposal = await loadPilotProposal(file);
        const context = scope(workspace, project);
        json(
          action === 'review'
            ? await reviewPilot(db(), context, options.repo, proposal)
            : await approvePilot(
                db(),
                context,
                options.repo,
                proposal,
                options.approve ?? '',
              ),
        );
      },
    );
  }

  for (const action of ['invite', 'status', 'revoke'] as const) {
    pilot
      .command(`${action} <workspace> <project>`)
      .description(
        {
          invite: 'Issue a one-time invitation for the approved device',
          status: 'Show the pilot state and content-free receipts as the owner',
          revoke: 'Revoke the pilot and its device access',
        }[action],
      )
      .action(async (workspace: string, project: string) => {
        const { invitePilotDevice, pilotStatus, revokePilot } =
          await import('./core/private-pilot.js');
        const run = {
          invite: invitePilotDevice,
          status: pilotStatus,
          revoke: revokePilot,
        }[action];
        json(await run(db(), scope(workspace, project)));
      });
  }

  pilot
    .command('run <workspace> <project> <quantity>')
    .description('Classify a stock observation in the approved local pilot')
    .action(async (workspace: string, project: string, quantity: string) => {
      const { runPilot } = await import('./core/private-pilot.js');
      json(await runPilot(db(), scope(workspace, project), quantity, signal));
    });
}
