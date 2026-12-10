import type { Command } from 'commander';

export function registerExtensionsCommand(
  program: Command,
  signal?: AbortSignal,
) {
  const command = program
    .command('extensions')
    .description('Review and run local project skills and plugins')
    .requiredOption('--db <path>', 'Local EIP identity database');
  const db = () => command.opts<{ db: string }>().db;
  const write = (output: unknown) => console.log(JSON.stringify(output));
  const scope = (workspace: string, project: string) => ({
    workspace,
    project,
    token: process.env.EIP_IDENTITY_TOKEN,
  });

  command
    .command('inspect-skill <file>')
    .description('Validate a skill and show its requested steps')
    .action(async (file: string) => {
      const { loadSkillManifest, permissions } =
        await import('./core/extension-manifest.js');
      const skill = await loadSkillManifest(file);
      write({
        ...skill,
        grantsAccess: false,
        requested: skill.steps.map((tool) => ({
          capability: tool,
          permission: permissions[tool],
        })),
      });
    });

  command
    .command('review <workspace> <project> <manifest>')
    .description('Review a plugin version and requested project permissions')
    .requiredOption('--repo <path>', 'Explicit local repository binding')
    .action(
      async (
        workspace: string,
        project: string,
        file: string,
        options: { repo: string },
      ) => {
        const { loadPluginManifest } =
          await import('./core/extension-manifest.js');
        const { reviewPlugin } = await import('./core/project-extensions.js');
        write(
          await reviewPlugin(
            db(),
            scope(workspace, project),
            options.repo,
            await loadPluginManifest(file),
          ),
        );
      },
    );

  command
    .command('enable <workspace> <project> <manifest>')
    .description('Enable or upgrade the exact reviewed plugin version')
    .requiredOption('--repo <path>', 'Exact reviewed repository binding')
    .requiredOption(
      '--approve <digest>',
      'Exact digest returned by extensions review',
    )
    .action(
      async (
        workspace: string,
        project: string,
        file: string,
        options: { repo: string; approve: string },
      ) => {
        const { loadPluginManifest } =
          await import('./core/extension-manifest.js');
        const { enablePlugin } = await import('./core/project-extensions.js');
        write(
          await enablePlugin(
            db(),
            scope(workspace, project),
            options.repo,
            await loadPluginManifest(file),
            options.approve,
          ),
        );
      },
    );

  for (const operation of ['status', 'disable', 'audit'] as const) {
    command
      .command(`${operation} <workspace> <project>`)
      .description(
        {
          status: 'Show a project plugin grant and version',
          disable:
            'Disable the project grant and invalidate outstanding approval',
          audit: 'Show the latest project extension activity as an owner',
        }[operation],
      )
      .action(async (workspace: string, project: string) => {
        const { pluginStatus, disablePlugin, pluginActivity } =
          await import('./core/project-extensions.js');
        const act = {
          status: pluginStatus,
          disable: disablePlugin,
          audit: pluginActivity,
        }[operation];
        write(await act(db(), scope(workspace, project)));
      });
  }

  for (const operation of ['run', 'run-skill'] as const) {
    command
      .command(
        `${operation} <workspace> <project> <${operation === 'run' ? 'capability' : 'file'}>`,
      )
      .description(
        operation === 'run'
          ? 'Run one approved local capability'
          : 'Run each locally approved step in a skill',
      )
      .option(
        '--max-entries <count>',
        'Maximum directory entries for this run',
        '500',
      )
      .action(
        async (
          workspace: string,
          project: string,
          input: string,
          options: { maxEntries: string },
        ) => {
          const { capability, loadSkillManifest } =
            await import('./core/extension-manifest.js');
          const { runProjectExtension } =
            await import('./core/project-extensions.js');
          const skill =
            operation === 'run-skill' ? await loadSkillManifest(input) : null;
          const count = /^\d{1,4}$/u.test(options.maxEntries)
            ? Number(options.maxEntries)
            : Number.NaN;
          const result = await runProjectExtension(
            db(),
            scope(workspace, project),
            skill?.steps ?? [capability(input)],
            count,
            signal,
          );
          write({
            ...result,
            ...(skill && { skill: { id: skill.id, version: skill.version } }),
          });
        },
      );
  }
}
