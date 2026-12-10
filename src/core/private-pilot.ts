import { createHash } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  identityTransaction,
  withIdentityDatabase,
} from './identity-database.js';
import { identifier, requireIdentityProject } from './identity-store.js';
import { checkInventoryStock } from './inventory-build.js';
import { inviteMeshDevice, revokeMeshDevice } from './mesh-store.js';
import { readLocalJson } from './project-knowledge.js';
import {
  inspectUnlinkedPath,
  resolveRepositoryDirectory,
} from './repository-path.js';

interface Scope {
  workspace: string;
  project: string;
  token: string | undefined;
}

interface Binding {
  root: string;
  root_key: string;
}
interface Pilot extends Binding {
  participant: string;
  device_id: string;
  data_class: 'synthetic' | 'sanitized';
  revision: number;
  enabled: number;
  expires_at: number;
}

export function pilotProposal(value: unknown) {
  const keys = [
    'schemaVersion',
    'workflow',
    'participant',
    'device',
    'dataClass',
    'durationMinutes',
  ];
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  )
    throw new Error('Use the versioned private-pilot proposal fields.');
  const row = value as Record<string, unknown>;
  if (
    row.schemaVersion !== 1 ||
    row.workflow !== 'inventory-threshold-review' ||
    typeof row.participant !== 'string' ||
    typeof row.device !== 'string' ||
    (row.dataClass !== 'synthetic' && row.dataClass !== 'sanitized') ||
    typeof row.durationMinutes !== 'number' ||
    !Number.isInteger(row.durationMinutes) ||
    row.durationMinutes < 1 ||
    row.durationMinutes > 120
  )
    throw new Error(
      'Choose the inventory workflow, synthetic or sanitized data, and a duration of 1 to 120 minutes.',
    );
  return {
    schemaVersion: 1,
    workflow: row.workflow,
    participant: identifier(row.participant),
    device: identifier(row.device),
    dataClass: row.dataClass,
    durationMinutes: row.durationMinutes,
  };
}

export async function loadPilotProposal(file: string) {
  return pilotProposal(await readLocalJson(path.resolve(file), 4096));
}

type Proposal = ReturnType<typeof pilotProposal>;

function owner(db: DatabaseSync, scope: Scope) {
  return requireIdentityProject(
    db,
    scope.token,
    scope.workspace,
    scope.project,
    true,
    'manage private pilots',
  );
}

function currentPilot(db: DatabaseSync, scope: Scope) {
  return db
    .prepare(
      'SELECT * FROM private_pilots WHERE workspace_id = ? AND project_id = ?',
    )
    .get(scope.workspace, scope.project) as Pilot | undefined;
}

function approved(db: DatabaseSync, scope: Scope, now: number) {
  const pilot = currentPilot(db, scope);
  if (!pilot?.enabled || pilot.expires_at <= now)
    throw new Error('No active pilot approval for this project.');
  return pilot;
}

function event(
  db: DatabaseSync,
  scope: Scope,
  actor: string,
  name: string,
  now: number,
) {
  db.prepare(
    'INSERT INTO pilot_events (workspace_id, project_id, actor, event, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(scope.workspace, scope.project, actor, name, now);
}

async function binding(repo: string): Promise<Binding> {
  const root = await resolveRepositoryDirectory(repo);
  if (
    root === path.parse(root).root ||
    (process.platform === 'win32' && !/^[a-z]:\\/iu.test(root))
  )
    throw new Error('Choose a project directory on a local drive.');
  const directory = await inspectUnlinkedPath(root);
  if (!directory.isDirectory())
    throw new Error('The pilot repository must be a local directory.');
  return { root, root_key: `${directory.dev}:${directory.ino}` };
}

function describesSameRoot(left: Binding, right: Binding) {
  return (
    path.relative(left.root, right.root) === '' &&
    left.root_key === right.root_key
  );
}

function nested(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return (
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep)
  );
}

function preview(
  db: DatabaseSync,
  file: string,
  scope: Scope,
  actor: string,
  proposal: Proposal,
  root: Binding,
  now: number,
) {
  if (
    proposal.participant === actor ||
    !db
      .prepare(
        'SELECT 1 FROM project_memberships WHERE workspace_id = ? AND project_id = ? AND user_id = ?',
      )
      .get(scope.workspace, scope.project, proposal.participant)
  )
    throw new Error(
      'Select a separate participant with an explicit grant for this project.',
    );
  const existing = currentPilot(db, scope);
  if (existing) {
    if (
      !describesSameRoot(existing, root) ||
      existing.device_id !== proposal.device ||
      existing.participant !== proposal.participant ||
      existing.data_class !== proposal.dataClass
    )
      throw new Error(
        'Use a separate project for a different pilot repository, participant, device, or data boundary.',
      );
    if (existing.enabled && existing.expires_at > now)
      throw new Error('This project already has an active pilot.');
  } else {
    if (
      db
        .prepare('SELECT 1 FROM private_pilots WHERE device_id = ?')
        .get(proposal.device) ||
      db.prepare('SELECT 1 FROM mesh_devices WHERE id = ?').get(proposal.device)
    )
      throw new Error(
        'Choose a device identifier reserved only for this pilot.',
      );
    const others = db
      .prepare('SELECT root, root_key FROM private_pilots')
      .iterate() as Iterable<Binding>;
    for (const other of others) {
      if (
        other.root_key === root.root_key ||
        nested(other.root, root.root) ||
        nested(root.root, other.root)
      )
        throw new Error('The repository overlaps another private pilot.');
    }
  }
  const approval = createHash('sha256')
    .update(
      JSON.stringify([
        'eip-pilot-v1',
        path.resolve(file),
        scope.workspace,
        scope.project,
        actor,
        root,
        proposal,
        existing?.revision ?? 0,
      ]),
    )
    .digest('hex');
  return {
    workspace: scope.workspace,
    project: scope.project,
    repository: root.root,
    ...proposal,
    actions: ['aggregate-repository-scan', 'local-inventory-threshold-review'],
    dataBoundary: {
      repository: 'approved-local-copies',
      deviceResult: 'aggregate-only',
      externalServices: false,
    },
    approval,
  };
}

export async function reviewPilot(
  file: string,
  scope: Scope,
  repo: string,
  proposal: Proposal,
  now = Date.now(),
) {
  await withIdentityDatabase(file, true, (db) => owner(db, scope));
  const root = await binding(repo);
  return withIdentityDatabase(file, true, (db) =>
    preview(
      db,
      file,
      scope,
      owner(db, scope),
      pilotProposal(proposal),
      root,
      now,
    ),
  );
}

export async function approvePilot(
  file: string,
  scope: Scope,
  repo: string,
  proposed: Proposal,
  approval: string,
  now = Date.now(),
) {
  await withIdentityDatabase(file, true, (db) => owner(db, scope));
  const root = await binding(repo);
  const proposal = pilotProposal(proposed);
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      const actor = owner(db, scope);
      const reviewed = preview(db, file, scope, actor, proposal, root, now);
      if (reviewed.approval !== approval)
        throw new Error('Approval differs from the reviewed pilot scope.');
      if (
        db
          .prepare('SELECT 1 FROM mesh_devices WHERE id = ?')
          .get(proposal.device)
      )
        revokeMeshDevice(db, proposal.device, now);
      const expiresAt = now + proposal.durationMinutes * 60_000;
      db.prepare(
        `INSERT INTO private_pilots VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 1)
      ON CONFLICT(workspace_id, project_id) DO UPDATE SET revision = private_pilots.revision + 1,
        approved_by = excluded.approved_by, approved_at = excluded.approved_at, expires_at = excluded.expires_at, enabled = 1`,
      ).run(
        scope.workspace,
        scope.project,
        proposal.participant,
        proposal.device,
        root.root,
        root.root_key,
        proposal.dataClass,
        actor,
        now,
        expiresAt,
      );
      event(db, scope, actor, 'approved', now);
      return {
        state: 'approved',
        expiresAt,
        participant: proposal.participant,
        device: proposal.device,
      };
    }),
  );
}

export function invitePilotDevice(
  file: string,
  scope: Scope,
  now = Date.now(),
) {
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      const actor = owner(db, scope);
      const pilot = approved(db, scope, now);
      const invite = inviteMeshDevice(
        db,
        scope.workspace,
        scope.project,
        pilot.device_id,
        now,
      );
      event(db, scope, actor, 'device-invited', now);
      return invite;
    }),
  );
}

export function revokePilot(file: string, scope: Scope, now = Date.now()) {
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      const actor = owner(db, scope);
      const pilot = currentPilot(db, scope);
      if (!pilot?.enabled) throw new Error('No enabled pilot to revoke.');
      db.prepare(
        'UPDATE private_pilots SET enabled = 0, revision = revision + 1 WHERE workspace_id = ? AND project_id = ?',
      ).run(scope.workspace, scope.project);
      if (
        db
          .prepare('SELECT 1 FROM mesh_devices WHERE id = ?')
          .get(pilot.device_id)
      )
        revokeMeshDevice(db, pilot.device_id, now);
      event(db, scope, actor, 'revoked', now);
      return { state: 'revoked', device: pilot.device_id };
    }),
  );
}

export function pilotStatus(file: string, scope: Scope, now = Date.now()) {
  return withIdentityDatabase(file, true, (db) => {
    owner(db, scope);
    const pilot = currentPilot(db, scope);
    if (!pilot) return { state: 'unconfigured' };
    return {
      state: !pilot.enabled
        ? 'disabled'
        : pilot.expires_at <= now
          ? 'expired'
          : 'approved',
      participant: pilot.participant,
      device: pilot.device_id,
      expiresAt: pilot.expires_at,
      events: db
        .prepare(
          'SELECT actor, event, created_at AS createdAt FROM pilot_events WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT 50',
        )
        .all(scope.workspace, scope.project),
    };
  });
}

function authorizeParticipant(db: DatabaseSync, scope: Scope, now: number) {
  const actor = requireIdentityProject(
    db,
    scope.token,
    scope.workspace,
    scope.project,
  );
  const pilot = approved(db, scope, now);
  if (actor !== pilot.participant)
    throw new Error(
      'Only the approved pilot participant can run this workflow.',
    );
  if (
    !db
      .prepare(
        "SELECT 1 FROM mesh_devices WHERE id = ? AND workspace_id = ? AND project_id = ? AND state = 'paired'",
      )
      .get(pilot.device_id, scope.workspace, scope.project)
  )
    throw new Error(
      'Pair the approved pilot device before running the workflow.',
    );
  return { actor, pilot };
}

export async function runPilot(
  file: string,
  scope: Scope,
  quantity: string,
  signal?: AbortSignal,
  clock = Date.now,
) {
  signal?.throwIfAborted();
  const { pilot } = await withIdentityDatabase(file, true, (db) =>
    authorizeParticipant(db, scope, clock()),
  );
  const verifyRoot = async () => {
    if (!describesSameRoot(pilot, await binding(pilot.root)))
      throw new Error('The approved pilot repository changed.');
  };
  await verifyRoot();
  const result = await checkInventoryStock(pilot.root, quantity, signal);
  await verifyRoot();
  signal?.throwIfAborted();
  await withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      const now = clock();
      const authorization = authorizeParticipant(db, scope, now);
      if (authorization.pilot.revision !== pilot.revision)
        throw new Error('Pilot approval changed during the workflow.');
      signal?.throwIfAborted();
      event(db, scope, authorization.actor, 'workflow-completed', now);
    }),
  );
  return { workflow: 'inventory-threshold-review', ...result, readOnly: true };
}
