import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  identityTransaction,
  withIdentityDatabase,
} from './identity-database.js';
import { identifier } from './identity-store.js';

const invitationLifetime = 5 * 60_000;
const leaseLifetime = 60_000;
export const meshEntryLimit = 2000;
export const meshTechnologies = [
  'Docker',
  'Docker Compose',
  'GitHub Actions',
  'Go',
  'Gradle',
  'Maven',
  'Node.js',
  'Python',
  'Rust',
  'TypeScript',
  'npm',
] as const;

export interface MeshEvidence {
  fileCount: number;
  warningCount: number;
  complete: boolean;
  technologies: string[];
}

export interface MeshJob {
  id: string;
  workspace: string;
  project: string;
  lease: string;
}

export class MeshRequestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function validMeshSecret(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
}

export function validMeshJobId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value)
  );
}

function secret() {
  return randomBytes(32).toString('hex');
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function auditDevice(
  db: DatabaseSync,
  device: string,
  event: 'invited' | 'paired' | 'revoked',
  now: number,
) {
  db.prepare(
    'INSERT INTO mesh_audit (device_id, event, created_at) VALUES (?, ?, ?)',
  ).run(device, event, now);
}

export function meshAudit(file: string, device: string) {
  return withIdentityDatabase(file, true, (db) =>
    db
      .prepare(
        'SELECT event, created_at AS createdAt FROM mesh_audit WHERE device_id = ? ORDER BY id DESC LIMIT 50',
      )
      .all(identifier(device)),
  );
}

export function meshInvite(
  file: string,
  workspace: string,
  project: string,
  device: string,
  now = Date.now(),
) {
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () =>
      inviteMeshDevice(db, workspace, project, device, now),
    ),
  );
}

function deviceAllowsWork(db: DatabaseSync, device: string, now: number) {
  return !db
    .prepare(
      `SELECT 1 FROM private_pilots p WHERE p.device_id = ? AND (
    p.enabled = 0 OR p.expires_at <= ? OR NOT EXISTS (
      SELECT 1 FROM project_memberships g WHERE g.workspace_id = p.workspace_id AND g.project_id = p.project_id AND g.user_id = p.participant
    ))`,
    )
    .get(device, now);
}

export function inviteMeshDevice(
  db: DatabaseSync,
  workspace: string,
  project: string,
  device: string,
  now: number,
) {
  if (!deviceAllowsWork(db, device, now))
    throw new Error('The device has no active pilot approval.');
  const pilot = db
    .prepare(
      'SELECT workspace_id, project_id FROM private_pilots WHERE device_id = ?',
    )
    .get(device);
  if (
    pilot &&
    (pilot.workspace_id !== workspace || pilot.project_id !== project)
  )
    throw new Error('The device is reserved for another project.');
  const code = secret();
  const expiresAt = now + invitationLifetime;
  const inserted = db
    .prepare(
      `
      INSERT INTO mesh_devices VALUES (?, ?, ?, 'invited', ?, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET state = 'invited', invitation = excluded.invitation,
        invite_until = excluded.invite_until
      WHERE mesh_devices.workspace_id = excluded.workspace_id AND mesh_devices.project_id = excluded.project_id
        AND (state = 'revoked' OR (state = 'invited' AND invite_until <= ?))
    `,
    )
    .run(
      identifier(device),
      identifier(workspace),
      identifier(project),
      digest(code),
      expiresAt,
      now,
    );
  if (inserted.changes !== 1)
    throw new Error(
      'Device already registered. Revoke it before rotating its credential.',
    );
  auditDevice(db, device, 'invited', now);
  return { device, code, expiresAt };
}

export function meshPair(file: string, code: string, now = Date.now()) {
  if (!validMeshSecret(code))
    throw new MeshRequestError(400, 'Invalid invitation format.');
  const credential = secret();
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      const paired = db
        .prepare(
          `
      UPDATE mesh_devices SET state = 'paired', invitation = NULL, invite_until = NULL, credential = ?
      WHERE invitation = ? AND state = 'invited' AND invite_until > ?
      RETURNING id AS device, workspace_id AS workspace, project_id AS project
    `,
        )
        .get(digest(credential), digest(code), now);
      if (
        typeof paired?.device !== 'string' ||
        !deviceAllowsWork(db, paired.device, now)
      )
        throw new MeshRequestError(
          403,
          'Invitation expired, already used, or revoked.',
        );
      auditDevice(db, paired.device, 'paired', now);
      return { ...paired, credential };
    }),
  );
}

export function meshRevoke(file: string, device: string) {
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => revokeMeshDevice(db, device, Date.now())),
  );
}

export function revokeMeshDevice(
  db: DatabaseSync,
  device: string,
  now: number,
) {
  const changed = db
    .prepare(
      `
      UPDATE mesh_devices SET state = 'revoked', invitation = NULL, invite_until = NULL, credential = NULL WHERE id = ?
    `,
    )
    .run(identifier(device));
  if (changed.changes !== 1) throw new Error('Device was not found.');
  auditDevice(db, device, 'revoked', now);
  const { changes } = db
    .prepare(
      `
      UPDATE mesh_jobs SET state = 'cancelled', lease = NULL, lease_until = NULL
      WHERE device_id = ? AND state IN ('queued','running')
    `,
    )
    .run(device);
  return { device, cancelled: changes };
}

export function meshQueue(
  file: string,
  workspace: string,
  project: string,
  device: string,
  now = Date.now(),
) {
  const id = randomUUID();
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      const paired = db
        .prepare(
          `SELECT id FROM mesh_devices WHERE id = ? AND workspace_id = ? AND project_id = ? AND state = 'paired'`,
        )
        .get(identifier(device), identifier(workspace), identifier(project));
      if (!paired || !deviceAllowsWork(db, device, now))
        throw new Error(
          'No paired device with active access in the selected project.',
        );
      settleExpired(db, device, now);
      const limit = db
        .prepare(
          `SELECT count(*) AS active FROM mesh_jobs WHERE device_id = ? AND state IN ('queued','running')`,
        )
        .get(device)?.active;
      if (Number(limit) >= 16)
        throw new Error('The worker queue has reached its limit of 16 jobs.');
      db.prepare(
        `INSERT INTO mesh_jobs (id, device_id, workspace_id, project_id, state, created_at) VALUES (?, ?, ?, ?, 'queued', ?)`,
      ).run(id, device, workspace, project, now);
      return { id, state: 'queued' };
    }),
  );
}

function pairedDevice(db: DatabaseSync, credential: string, now: number) {
  if (validMeshSecret(credential)) {
    const row = db
      .prepare(
        `SELECT id FROM mesh_devices WHERE credential = ? AND state = 'paired'`,
      )
      .get(digest(credential));
    if (typeof row?.id === 'string' && deviceAllowsWork(db, row.id, now))
      return row.id;
  }
  throw new MeshRequestError(403, 'Worker credential is invalid or revoked.');
}

function settleExpired(db: DatabaseSync, device: string, now: number) {
  db.prepare(
    `
    UPDATE mesh_jobs SET state = CASE WHEN attempts < 2 THEN 'queued' ELSE 'failed' END, lease = NULL, lease_until = NULL
    WHERE device_id = ? AND state = 'running' AND lease_until <= ?
  `,
  ).run(device, now);
}

export function meshClaim(file: string, credential: string, now = Date.now()) {
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      const device = pairedDevice(db, credential, now);
      settleExpired(db, device, now);
      const running = db
        .prepare(
          `SELECT id FROM mesh_jobs WHERE device_id = ? AND state = 'running'`,
        )
        .get(device);
      if (running) return null;
      const job = db
        .prepare(
          `
      UPDATE mesh_jobs SET state = 'running', attempts = attempts + 1, lease = ?, lease_until = ?
      WHERE id = (SELECT id FROM mesh_jobs WHERE device_id = ? AND state = 'queued' ORDER BY created_at, id LIMIT 1)
      RETURNING id, workspace_id AS workspace, project_id AS project, lease
    `,
        )
        .get(secret(), now + leaseLifetime, device);
      return job ? (job as unknown as MeshJob) : null;
    }),
  );
}

export function meshResult(
  file: string,
  credential: string,
  job: string,
  lease: string,
  evidence: MeshEvidence | null,
  now = Date.now(),
) {
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      const device = pairedDevice(db, credential, now);
      const result = db
        .prepare(
          `
      UPDATE mesh_jobs SET state = ?, lease = NULL, lease_until = NULL, result = ?
      WHERE id = ? AND device_id = ? AND state = 'running' AND lease = ? AND lease_until > ?
    `,
        )
        .run(
          evidence ? 'completed' : 'failed',
          evidence ? JSON.stringify(evidence) : null,
          job,
          device,
          lease,
          now,
        );
      if (result.changes !== 1)
        throw new MeshRequestError(
          409,
          'Job lease is stale or outside the worker scope.',
        );
    }),
  );
}

export function meshStatus(file: string, job: string, now = Date.now()) {
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      if (!validMeshJobId(job))
        throw new Error('Use the job ID returned when queueing a scan.');
      const assigned = db
        .prepare('SELECT device_id FROM mesh_jobs WHERE id = ?')
        .get(job);
      if (typeof assigned?.device_id !== 'string')
        throw new Error('Job was not found.');
      settleExpired(db, assigned.device_id, now);
      const row = db
        .prepare(
          `
      SELECT id, device_id AS device, workspace_id AS workspace, project_id AS project, state, attempts, result
      FROM mesh_jobs WHERE id = ?
    `,
        )
        .get(job)!;
      return {
        ...row,
        result:
          typeof row.result === 'string'
            ? (JSON.parse(row.result) as MeshEvidence)
            : null,
      };
    }),
  );
}
