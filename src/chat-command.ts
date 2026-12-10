import { once } from 'node:events';
import path from 'node:path';
import type { Command } from 'commander';

export function registerChatCommand(program: Command) {
  program
    .command('chat')
    .description('Open the local project chat')
    .command('serve')
    .requiredOption('--db <path>', 'Local controller identity database')
    .requiredOption(
      '--bindings <path>',
      'JSON array of trusted local repository bindings',
    )
    .option('--port <number>', 'Loopback HTTP port', '4180')
    .option(
      '--build-audit <path>',
      'Separate private directory for browser build receipts',
    )
    .action(
      async (options: {
        db: string;
        bindings: string;
        port: string;
        buildAudit?: string;
      }) => {
        const port = Number(options.port);
        if (!/^\d{1,5}$/u.test(options.port) || port < 1 || port > 65535)
          throw new Error('Choose an HTTP port from 1 to 65535.');
        const { readLocalJson } = await import('./core/project-knowledge.js');
        const { identityStatus } = await import('./core/identity-database.js');
        const { createChatServer, validateChatBindings } =
          await import('./core/chat-server.js');
        const state = await identityStatus(options.db);
        if (state.version !== state.expectedVersion)
          throw new Error(
            'Run identity init to upgrade the database before serving chat.',
          );
        const server = await createChatServer(
          path.resolve(options.db),
          validateChatBindings(
            await readLocalJson(path.resolve(options.bindings)),
          ),
          undefined,
          options.buildAudit,
        );
        server.listen(port, '127.0.0.1');
        await once(server, 'listening');
        const shutdown = () => {
          server.close();
          server.closeAllConnections();
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
        console.log(`Project chat listening at http://127.0.0.1:${port}/`);
        try {
          await once(server, 'close');
        } finally {
          process.removeListener('SIGINT', shutdown);
          process.removeListener('SIGTERM', shutdown);
        }
      },
    );
}
