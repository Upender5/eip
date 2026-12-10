import { once } from 'node:events';
import type { Command } from 'commander';

export function registerDashboardCommand(program: Command) {
  const command = program
    .command('dashboard')
    .description('Serve local, read-only engineering reports');
  command
    .command('token')
    .description('Generate a dashboard token and its configuration digest')
    .action(async () => {
      const { createDashboardCredential } =
        await import('./core/dashboard-config.js');
      console.log(JSON.stringify(createDashboardCredential()));
    });
  command
    .command('users')
    .description('List configured dashboard users and permissions')
    .requiredOption('--config <path>', 'Dashboard configuration JSON')
    .action(async (options: { config: string }) => {
      const { loadDashboardConfig } =
        await import('./core/dashboard-config.js');
      const config = await loadDashboardConfig(options.config);
      console.log(
        JSON.stringify(
          config.users.map(({ id, role, projects }) => ({
            id,
            role,
            projects,
          })),
        ),
      );
    });
  command
    .command('migrate')
    .description('Convert a dashboard configuration into a new local file')
    .requiredOption('--config <path>', 'Original dashboard JSON file')
    .requiredOption('--output <path>', 'New JSON file in a private directory')
    .requiredOption('--to <version>', 'Target format version 1 or 2')
    .action(
      async ({
        config,
        output,
        to,
      }: {
        config: string;
        output: string;
        to: string;
      }) => {
        if (to !== '1' && to !== '2')
          throw new Error('Choose dashboard configuration version 1 or 2.');
        const { migrateDashboardConfig } =
          await import('./core/dashboard-config.js');
        console.log(
          JSON.stringify(
            await migrateDashboardConfig(config, output, to === '1' ? 1 : 2),
          ),
        );
      },
    );
  command
    .command('serve')
    .description('Start the local HTTP dashboard')
    .requiredOption('--config <path>', 'Dashboard configuration JSON')
    .option('--port <number>', 'HTTP port', '4170')
    .option(
      '--container',
      'Listen on the container interface for loopback port publishing',
    )
    .action(
      async (options: {
        config: string;
        port: string;
        container?: boolean;
      }) => {
        const port = Number(options.port);
        if (!/^\d{1,5}$/u.test(options.port) || port < 1 || port > 65535)
          throw new Error('Choose an HTTP port from 1 to 65535.');
        const { loadDashboardConfig } =
          await import('./core/dashboard-config.js');
        const { createDashboardServer } =
          await import('./core/dashboard-server.js');
        const server = await createDashboardServer(
          await loadDashboardConfig(options.config),
        );
        server.listen(port, options.container ? '0.0.0.0' : '127.0.0.1');
        await once(server, 'listening');
        const close = () => server.close();
        process.once('SIGINT', close);
        process.once('SIGTERM', close);
        console.log(`Dashboard listening at http://127.0.0.1:${port}/`);
        try {
          await once(server, 'close');
        } finally {
          process.removeListener('SIGINT', close);
          process.removeListener('SIGTERM', close);
        }
      },
    );
}
