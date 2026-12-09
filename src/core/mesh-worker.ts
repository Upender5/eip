import { X509Certificate } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { identifier } from './identity-store.js';
import {
  meshEntryLimit,
  validMeshJobId,
  validMeshSecret,
  type MeshEvidence,
} from './mesh-store.js';
import {
  meshClient,
  meshEndpoint,
  MeshConnectionError,
  objectWith,
  readMeshFile,
} from './mesh-transport.js';
import { analyzeRepository } from './repository-analysis.js';
import {
  inspectUnlinkedPath,
  isSameFilesystemEntry,
  resolveRepositoryDirectory,
} from './repository-path.js';

interface WorkerConnection {
  controller: string;
  cert: string;
  identity: string;
}

function returnedIdentifier(value: unknown) {
  if (typeof value !== 'string')
    throw new Error(
      'Controller returned an invalid device or project identifier.',
    );
  return identifier(value);
}

async function workerConnection(options: WorkerConnection) {
  const endpoint = meshEndpoint(options.controller);
  const certificate = await readMeshFile(path.resolve(options.cert), 32_768);
  return {
    call: meshClient(options.controller, certificate),
    controller: endpoint.origin,
    fingerprint: new X509Certificate(certificate).fingerprint256,
  };
}

export async function pairMeshWorker(
  options: WorkerConnection,
  code: unknown,
  signal?: AbortSignal,
) {
  if (!validMeshSecret(code))
    throw new Error(
      'Set EIP_MESH_INVITATION to the controller invitation code.',
    );
  const destination = path.resolve(options.identity);
  const parent = await inspectUnlinkedPath(path.dirname(destination));
  if (!parent.isDirectory())
    throw new Error(
      'Choose a private existing directory for the worker credential.',
    );
  // Check for existing credentials before consuming the invitation. Exclusive creation also handles a concurrent writer.
  try {
    await inspectUnlinkedPath(destination);
    throw new Error(
      'Worker credential file already exists. Choose a new file.',
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const { call, controller, fingerprint } = await workerConnection(options);
  const response = await call('pair', { code }, signal);
  if (
    !objectWith(response, ['device', 'workspace', 'project', 'credential']) ||
    !validMeshSecret(response.credential)
  )
    throw new Error('Controller returned an invalid worker credential.');
  const device = returnedIdentifier(response.device);
  const workspace = returnedIdentifier(response.workspace);
  const project = returnedIdentifier(response.project);
  await writeFile(
    destination,
    JSON.stringify({
      device,
      workspace,
      project,
      controller,
      fingerprint,
      credential: response.credential,
    }),
    { flag: 'wx', mode: 0o600 },
  );
  return { device, workspace, project };
}

async function openMeshWorker(
  options: WorkerConnection & {
    workspace: string;
    project: string;
    repo: string;
  },
  signal?: AbortSignal,
) {
  const workspace = identifier(options.workspace);
  const project = identifier(options.project);
  const { call, controller, fingerprint } = await workerConnection(options);
  const identity = JSON.parse(
    (await readMeshFile(path.resolve(options.identity), 4096)).toString('utf8'),
  ) as unknown;
  if (
    !objectWith(identity, [
      'device',
      'workspace',
      'project',
      'controller',
      'fingerprint',
      'credential',
    ]) ||
    !validMeshSecret(identity.credential) ||
    identity.workspace !== workspace ||
    identity.project !== project ||
    identity.controller !== controller ||
    identity.fingerprint !== fingerprint
  )
    throw new Error(
      'Worker credential does not match this controller certificate or project binding.',
    );
  const { credential } = identity;
  const root = await resolveRepositoryDirectory(options.repo);
  const initial = await inspectUnlinkedPath(root);
  return async () => {
    signal?.throwIfAborted();
    const claim = await call('claim', {}, signal, credential);
    if (claim === null) return { state: 'idle' } as const;
    if (
      !objectWith(claim, ['id', 'workspace', 'project', 'lease']) ||
      claim.workspace !== workspace ||
      claim.project !== project ||
      !validMeshJobId(claim.id) ||
      !validMeshSecret(claim.lease)
    )
      throw new Error(
        'Worker refused a job outside its configured project scope or protocol.',
      );
    const scanDeadline = AbortSignal.timeout(20_000);
    const scanSignal = signal
      ? AbortSignal.any([signal, scanDeadline])
      : scanDeadline;
    const verifyRoot = async () => {
      if (!isSameFilesystemEntry(initial, await inspectUnlinkedPath(root)))
        throw new Error('Worker repository changed during operation.');
    };
    let evidence: MeshEvidence | null = null;
    try {
      await verifyRoot();
      const analysis = await analyzeRepository(root, {
        maxEntries: meshEntryLimit,
        signal: scanSignal,
      });
      await verifyRoot();
      scanSignal.throwIfAborted();
      evidence = {
        fileCount: analysis.structure.fileCount,
        warningCount: analysis.warnings.length,
        complete: analysis.complete,
        technologies: [
          ...new Set(analysis.signals.map(({ technology }) => technology)),
        ].sort(),
      };
    } catch {
      signal?.throwIfAborted();
      // Report failure without sending system errors, local paths or filenames.
    }
    signal?.throwIfAborted();
    const response = await call(
      'result',
      { id: claim.id, lease: claim.lease, evidence },
      signal,
      credential,
    );
    if (!objectWith(response, ['accepted']) || response.accepted !== true)
      throw new Error('Controller did not acknowledge the result.');
    return { id: claim.id, state: evidence ? 'completed' : 'failed' } as const;
  };
}

export async function runMeshWorker(
  options: WorkerConnection & {
    workspace: string;
    project: string;
    repo: string;
    watch?: boolean;
  },
  report: (state: unknown) => void,
  signal?: AbortSignal,
) {
  const run = await openMeshWorker(options, signal);
  if (!options.watch) {
    const result = await run();
    report(result);
    return result.state !== 'failed';
  }
  let disconnected = false;
  for (;;) {
    try {
      const result = await run();
      if (disconnected) report({ state: 'reconnected' });
      disconnected = false;
      if (result.state !== 'idle') report(result);
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof MeshConnectionError)) throw error;
      if (!disconnected) report({ state: 'disconnected' });
      disconnected = true;
    }
    await delay(disconnected ? 5000 : 2000, undefined, { signal });
  }
}
