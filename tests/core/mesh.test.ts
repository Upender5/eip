import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
  mkdir,
} from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  copyIdentityDatabase,
  initIdentityDatabase,
  withIdentityDatabase,
} from '../../src/core/identity-database.js';
import {
  addIdentityProject,
  addIdentityUser,
  addIdentityWorkspace,
} from '../../src/core/identity-store.js';
import {
  meshAudit,
  meshClaim,
  meshInvite,
  meshPair,
  meshQueue,
  meshResult,
  meshRevoke,
  meshStatus,
} from '../../src/core/mesh-store.js';
import {
  createMeshController,
  meshClient,
  meshEndpoint,
} from '../../src/core/mesh-transport.js';
import { pairMeshWorker, runMeshWorker } from '../../src/core/mesh-worker.js';

let root: string;
let db: string;
const evidence = {
  fileCount: 1,
  warningCount: 0,
  complete: true,
  technologies: ['Node.js'],
};

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'eip-mesh-'));
  db = path.join(root, 'controller.sqlite');
  await initIdentityDatabase(db);
  await addIdentityUser(db, 'owner', 'Owner');
  await addIdentityWorkspace(db, 'workspace', 'owner', 'Workspace');
  await addIdentityProject(db, 'workspace', 'project', 'Project');
  await addIdentityProject(db, 'workspace', 'other', 'Other');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function pair(device = 'device', project = 'project') {
  const { code } = await meshInvite(db, 'workspace', project, device, 100);
  return (await meshPair(db, code, 101)).credential;
}

describe('Stage 15 mesh controller state', () => {
  it('upgrades a Stage 14 database without losing project registrations', async () => {
    await withIdentityDatabase(db, false, (db) =>
      db.exec(
        'DROP TABLE pilot_events; DROP TABLE private_pilots; DROP TABLE extension_events; DROP TABLE project_extensions; DROP TABLE chat_builds; DROP TABLE mesh_audit; DROP TABLE mesh_jobs; DROP TABLE mesh_devices; PRAGMA user_version = 4;',
      ),
    );
    await expect(initIdentityDatabase(db)).resolves.toEqual({
      previous: 4,
      version: 8,
    });
    await expect(
      meshInvite(db, 'workspace', 'project', 'worker'),
    ).resolves.toMatchObject({ device: 'worker' });
  });

  it('consumes invitations once even when redemption races, and expires unused invitations', async () => {
    const { code, expiresAt } = await meshInvite(
      db,
      'workspace',
      'project',
      'worker',
      100,
    );
    const results = await Promise.allSettled([
      meshPair(db, code, 101),
      meshPair(db, code, 101),
    ]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(
      1,
    );
    expect(results.filter(({ status }) => status === 'rejected')).toHaveLength(
      1,
    );
    await expect(
      meshInvite(db, 'workspace', 'project', 'worker', 102),
    ).rejects.toThrow(/revoke/iu);
    const second = await meshInvite(db, 'workspace', 'project', 'second', 100);
    await expect(meshPair(db, second.code, expiresAt)).rejects.toMatchObject({
      status: 403,
    });
    const renewed = await meshInvite(
      db,
      'workspace',
      'project',
      'second',
      expiresAt,
    );
    expect(renewed.code).not.toEqual(second.code);
  });

  it('enforces project, device, and credential scope during job assignment and submission', async () => {
    const token = await pair();
    const other = await pair('other-device', 'other');
    await expect(meshQueue(db, 'workspace', 'other', 'device')).rejects.toThrow(
      /selected project/iu,
    );
    await expect(meshClaim(db, 'a'.repeat(64))).rejects.toMatchObject({
      status: 403,
    });
    const queued = await meshQueue(db, 'workspace', 'project', 'device', 200);
    await expect(meshClaim(db, other, 201)).resolves.toBeNull();
    const claims = await Promise.all([
      meshClaim(db, token, 201),
      meshClaim(db, token, 201),
    ]);
    const job = claims.find((entry) => entry !== null)!;
    expect(claims.filter((entry) => entry !== null)).toHaveLength(1);
    expect(job).toMatchObject({ id: queued.id, project: 'project' });
    await expect(
      meshResult(db, other, job.id, job.lease, evidence, 202),
    ).rejects.toMatchObject({ status: 409 });
    await meshResult(db, token, job.id, job.lease, evidence, 203);
    await expect(
      meshResult(db, token, job.id, job.lease, evidence, 204),
    ).rejects.toMatchObject({ status: 409 });
    await expect(meshStatus(db, job.id, 205)).resolves.toMatchObject({
      state: 'completed',
      result: evidence,
    });
  });

  it('requeues after a disconnect, rejects a stale lease, and fails after the retry limit', async () => {
    const token = await pair();
    const queued = await meshQueue(db, 'workspace', 'project', 'device', 200);
    const initial = (await meshClaim(db, token, 201))!;
    await expect(meshStatus(db, queued.id, 60_201)).resolves.toMatchObject({
      state: 'queued',
      attempts: 1,
    });
    const retry = (await meshClaim(db, token, 60_202))!;
    expect(retry.id).toBe(initial.id);
    expect(retry.lease).not.toBe(initial.lease);
    await expect(
      meshResult(db, token, retry.id, initial.lease, evidence, 60_203),
    ).rejects.toMatchObject({ status: 409 });
    await expect(meshClaim(db, token, 120_202)).resolves.toBeNull();
    await expect(meshStatus(db, queued.id, 120_203)).resolves.toMatchObject({
      state: 'failed',
      attempts: 2,
    });
  });

  it('cancels unfinished jobs on revocation and accepts only the rotated credential', async () => {
    const token = await pair();
    const queued = await meshQueue(db, 'workspace', 'project', 'device', 200);
    const claimed = (await meshClaim(db, token, 201))!;
    await expect(meshRevoke(db, 'device')).resolves.toMatchObject({
      cancelled: 1,
    });
    await expect(meshStatus(db, queued.id)).resolves.toMatchObject({
      state: 'cancelled',
    });
    await expect(
      meshResult(db, token, claimed.id, claimed.lease, evidence, 202),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      meshQueue(db, 'workspace', 'project', 'device'),
    ).rejects.toThrow(/paired device/iu);
    const replacement = await pair();
    expect(replacement).not.toBe(token);
    await expect(meshClaim(db, token)).rejects.toMatchObject({ status: 403 });
    await expect(meshClaim(db, replacement)).resolves.toBeNull();
    expect((await meshAudit(db, 'device')).map(({ event }) => event)).toEqual([
      'paired',
      'invited',
      'revoked',
      'paired',
      'invited',
    ]);
  });

  it('invalidates restored credentials and invitations and cancels outstanding work', async () => {
    const token = await pair();
    const invited = await meshInvite(db, 'workspace', 'project', 'second');
    const queued = await meshQueue(db, 'workspace', 'project', 'device');
    const restored = path.join(root, 'restored.sqlite');
    await copyIdentityDatabase(db, restored, true);
    await expect(meshClaim(restored, token)).rejects.toMatchObject({
      status: 403,
    });
    await expect(meshPair(restored, invited.code)).rejects.toMatchObject({
      status: 403,
    });
    await expect(meshStatus(restored, queued.id)).resolves.toMatchObject({
      state: 'cancelled',
    });
    await expect(meshClaim(db, token)).resolves.toMatchObject({
      id: queued.id,
    });
  });

  it('caps the active queue and rejects non-private or ambiguous endpoints', async () => {
    await pair();
    for (let i = 0; i < 16; i++)
      await meshQueue(db, 'workspace', 'project', 'device');
    await expect(
      meshQueue(db, 'workspace', 'project', 'device'),
    ).rejects.toThrow(/limit/iu);
    for (const url of [
      'http://127.0.0.1:4190',
      'https://8.8.8.8:4190',
      'https://127.1:4190',
      'https://127.0.0.1:4190/path',
      'https://127.0.0.1:4190?token=value',
      'https://127.0.0.1:65536',
    ])
      expect(() => meshEndpoint(url)).toThrow();
    expect(meshEndpoint('https://192.168.1.2:4190').hostname).toBe(
      '192.168.1.2',
    );
  });
});

const openssl = [
  process.env.EIP_TEST_OPENSSL,
  'openssl',
  'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
].find((file) => {
  if (!file) return false;
  try {
    execFileSync(file, ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
});

it.skipIf(!openssl)(
  'runs a read-only worker over real HTTPS and rejects untrusted certificates and unsafe evidence',
  async () => {
    const cert = path.join(root, 'cert.pem');
    const key = path.join(root, 'key.pem');
    const wrongCert = path.join(root, 'wrong.pem');
    for (const file of [cert, wrongCert]) {
      execFileSync(
        openssl!,
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-days',
          '1',
          '-keyout',
          file === cert ? key : path.join(root, 'wrong.key'),
          '-out',
          file,
          '-subj',
          '/CN=EIP test',
          '-addext',
          'subjectAltName=IP:127.0.0.1',
        ],
        { stdio: 'ignore' },
      );
    }
    const workerRepo = path.join(root, 'private-project-root');
    await mkdir(workerRepo);
    await writeFile(path.join(workerRepo, 'package.json'), '{}');
    await writeFile(
      path.join(workerRepo, 'worker-only-name.js'),
      'export const workerOnlySource = 1;',
    );
    const server = createMeshController(
      db,
      await readFile(cert),
      await readFile(key),
    );
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const controller = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const options = {
        controller,
        cert,
        identity: path.join(root, 'device.json'),
        workspace: 'workspace',
        project: 'project',
        repo: workerRepo,
      };
      const invitation = await meshInvite(db, 'workspace', 'project', 'worker');
      await expect(
        pairMeshWorker({ ...options, cert: wrongCert }, invitation.code),
      ).rejects.toThrow(/certificate/iu);
      await expect(
        pairMeshWorker(options, invitation.code),
      ).resolves.toMatchObject({ device: 'worker' });
      await expect(pairMeshWorker(options, invitation.code)).rejects.toThrow(
        /already exists/iu,
      );
      const { credential } = JSON.parse(
        await readFile(options.identity, 'utf8'),
      ) as { credential: string };
      const client = meshClient(controller, await readFile(cert));
      await expect(
        client('claim', { query: 'ignored' }, undefined, credential),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        client('claim', 'a'.repeat(5000), undefined, credential),
      ).rejects.toMatchObject({ status: 413 });
      await expect(client('claim', {})).rejects.toMatchObject({ status: 403 });
      const queued = await meshQueue(db, 'workspace', 'project', 'worker');
      await expect(
        runMeshWorker({ ...options, project: 'other' }, () => {}),
      ).rejects.toThrow(/project binding/iu);
      await expect(meshStatus(db, queued.id)).resolves.toMatchObject({
        state: 'queued',
      });
      await expect(runMeshWorker(options, () => {})).resolves.toBe(true);
      const result = await meshStatus(db, queued.id);
      expect(result).toMatchObject({
        state: 'completed',
        result: { fileCount: 2, warningCount: 0, technologies: ['Node.js'] },
      });
      expect(JSON.stringify(result)).not.toMatch(
        /worker-only-name|private-project-root|workerOnlySource/iu,
      );
      expect((await readdir(workerRepo)).sort()).toEqual([
        'package.json',
        'worker-only-name.js',
      ]);
      expect(
        await readFile(path.join(workerRepo, 'worker-only-name.js'), 'utf8'),
      ).toBe('export const workerOnlySource = 1;');
      const next = await meshQueue(db, 'workspace', 'project', 'worker');
      const claimed = (await meshClaim(db, credential))!;
      await expect(
        client(
          'result',
          {
            id: next.id,
            lease: claimed.lease,
            evidence: { ...evidence, source: 'local content' },
          },
          undefined,
          credential,
        ),
      ).rejects.toMatchObject({ status: 400 });
      await meshRevoke(db, 'worker');
      await expect(runMeshWorker(options, () => {})).rejects.toMatchObject({
        status: 403,
      });
    } finally {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  },
  15_000,
);
