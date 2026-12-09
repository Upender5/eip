import { once } from 'node:events';
import path from 'node:path';
import type { Command } from 'commander';

function print(result: unknown) {
  console.log(JSON.stringify(result));
}

interface WorkerOptions {
  controller: string;
  cert: string;
  identity: string;
}

function workerOptions(command: Command) {
  return command
    .requiredOption('--controller <url>', 'Private HTTPS controller URL')
    .requiredOption('--cert <path>', 'Trusted controller certificate PEM')
    .requiredOption('--identity <path>', 'Private worker credential file');
}

export function registerMeshCommand(program: Command, signal?: AbortSignal) {
  const mesh = program
    .command('mesh')
    .description('Pair local devices and run scoped read-only scans');
  const operator = (name: string, description: string) =>
    mesh
      .command(name)
      .description(description)
      .requiredOption('--db <path>', 'Local controller identity database');

  operator('serve', 'Start the HTTPS controller')
    .requiredOption('--cert <path>', 'Controller certificate PEM')
    .requiredOption('--key <path>', 'Private controller key PEM')
    .option('--listen <ip>', 'Bind to a private IPv4 address', '127.0.0.1')
    .option('--port <number>', 'HTTPS port', '4190')
    .action(
      async (options: {
        db: string;
        cert: string;
        key: string;
        listen: string;
        port: string;
      }) => {
        const { createMeshController, meshAddress, readMeshFile } =
          await import('./core/mesh-transport.js');
        const { identityStatus } = await import('./core/identity-database.js');
        const port = Number(options.port);
        if (!/^[1-9]\d{0,4}$/u.test(options.port) || port > 65535)
          throw new Error('Choose an HTTPS port from 1 to 65535.');
        const address = meshAddress(options.listen);
        const db = path.resolve(options.db);
        const state = await identityStatus(db);
        if (state.version !== state.expectedVersion)
          throw new Error(
            'Run identity init to upgrade the controller database.',
          );
        const [cert, key] = await Promise.all([
          readMeshFile(path.resolve(options.cert), 32_768),
          readMeshFile(path.resolve(options.key), 32_768),
        ]);
        signal?.throwIfAborted();
        const server = createMeshController(db, cert, key);
        server.listen(port, address);
        await once(server, 'listening');
        const shutdown = () => {
          server.close();
          server.closeAllConnections();
        };
        const closed = once(server, 'close');
        signal?.addEventListener('abort', shutdown, { once: true });
        process.once('SIGTERM', shutdown);
        if (signal?.aborted) shutdown();
        console.log(`Mesh controller listening at https://${address}:${port}/`);
        try {
          await closed;
        } finally {
          signal?.removeEventListener('abort', shutdown);
          process.removeListener('SIGTERM', shutdown);
        }
      },
    );

  operator(
    'invite <workspace> <project> <device>',
    'Issue a single-use worker invitation',
  ).action(
    async (
      workspace: string,
      project: string,
      device: string,
      { db }: { db: string },
    ) => {
      const { meshInvite } = await import('./core/mesh-store.js');
      print(await meshInvite(db, workspace, project, device));
    },
  );
  operator(
    'revoke <device>',
    'Revoke a worker and cancel unfinished jobs',
  ).action(async (device: string, { db }: { db: string }) => {
    const { meshRevoke } = await import('./core/mesh-store.js');
    print(await meshRevoke(db, device));
  });
  operator(
    'queue <workspace> <project> <device>',
    'Queue a read-only repository scan',
  ).action(
    async (
      workspace: string,
      project: string,
      device: string,
      { db }: { db: string },
    ) => {
      const { meshQueue } = await import('./core/mesh-store.js');
      print(await meshQueue(db, workspace, project, device));
    },
  );
  operator('status <job>', 'Show job state and aggregate evidence').action(
    async (job: string, { db }: { db: string }) => {
      const { meshStatus } = await import('./core/mesh-store.js');
      print(await meshStatus(db, job));
    },
  );
  operator(
    'audit <device>',
    'Read recent device enrollment and revocation events',
  ).action(async (device: string, { db }: { db: string }) => {
    const { meshAudit } = await import('./core/mesh-store.js');
    print(await meshAudit(db, device));
  });

  workerOptions(
    mesh
      .command('pair')
      .description('Redeem EIP_MESH_INVITATION and store a worker credential'),
  ).action(async (options: WorkerOptions) => {
    const { pairMeshWorker } = await import('./core/mesh-worker.js');
    print(
      await pairMeshWorker(options, process.env.EIP_MESH_INVITATION, signal),
    );
  });
  workerOptions(
    mesh
      .command('work')
      .description('Run a read-only scan for a locally bound project'),
  )
    .requiredOption('--workspace <id>', 'Worker workspace binding')
    .requiredOption('--project <id>', 'Worker project binding')
    .requiredOption('--repo <path>', 'Worker-local repository directory')
    .option(
      '--watch',
      'Poll for work and reconnect after a network interruption',
    )
    .action(
      async (
        options: WorkerOptions & {
          workspace: string;
          project: string;
          repo: string;
          watch?: boolean;
        },
      ) => {
        const { runMeshWorker } = await import('./core/mesh-worker.js');
        if (!(await runMeshWorker(options, print, signal)))
          process.exitCode = 1;
      },
    );
}
