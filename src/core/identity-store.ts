import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  identityTransaction,
  withIdentityDatabase,
} from './identity-database.js';

export function identifier(value: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/u.test(value))
    throw new Error(
      'Use lowercase letters, digits and hyphens for identifiers (up to 48 characters).',
    );
  return value;
}

function displayName(value: string) {
  if (!value.trim() || /\p{C}/u.test(value) || Buffer.byteLength(value) > 200)
    throw new Error(
      'Enter a nonblank display name of at most 200 UTF-8 bytes.',
    );
  return value.trim();
}

export function addIdentityUser(file: string, user: string, name: string) {
  const record = { id: identifier(user), displayName: displayName(name) };
  return withIdentityDatabase(file, false, (db) => {
    db.prepare('INSERT INTO users VALUES (?, ?)').run(
      record.id,
      record.displayName,
    );
    return record;
  });
}

export function addIdentityWorkspace(
  file: string,
  workspace: string,
  owner: string,
  name: string,
) {
  const record = {
    id: identifier(workspace),
    owner: identifier(owner),
    name: displayName(name),
  };
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      db.prepare('INSERT INTO workspaces VALUES (?, ?)').run(
        record.id,
        record.name,
      );
      db.prepare(
        "INSERT INTO workspace_memberships VALUES (?, ?, 'owner')",
      ).run(record.id, record.owner);
      return record;
    }),
  );
}

export function addIdentityMember(
  file: string,
  workspace: string,
  user: string,
) {
  return withIdentityDatabase(file, false, (db) => {
    db.prepare("INSERT INTO workspace_memberships VALUES (?, ?, 'member')").run(
      identifier(workspace),
      identifier(user),
    );
    return { workspace, user, role: 'member' };
  });
}

export function addIdentityProject(
  file: string,
  workspace: string,
  project: string,
  name: string,
) {
  const record = {
    workspace: identifier(workspace),
    id: identifier(project),
    name: displayName(name),
  };
  return withIdentityDatabase(file, false, (db) => {
    db.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(
      record.workspace,
      record.id,
      record.name,
    );
    return record;
  });
}

export function setIdentityProjectGrant(
  file: string,
  workspace: string,
  project: string,
  user: string,
  grant: boolean,
) {
  const values = [
    identifier(workspace),
    identifier(project),
    identifier(user),
  ] as const;
  return withIdentityDatabase(file, false, (db) => {
    const statement = grant
      ? 'INSERT INTO project_memberships VALUES (?, ?, ?) ON CONFLICT DO NOTHING'
      : 'DELETE FROM project_memberships WHERE workspace_id = ? AND project_id = ? AND user_id = ?';
    const result = db.prepare(statement).run(...values);
    return { workspace, project, user, changed: result.changes !== 0 };
  });
}

function hash(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export function issueIdentityToken(file: string, user: string) {
  return withIdentityDatabase(file, false, (db) => {
    const token = randomBytes(32).toString('base64url');
    db.prepare(
      `INSERT INTO credential_verifiers VALUES (?, ?)
      ON CONFLICT(user_id) DO UPDATE SET digest = excluded.digest`,
    ).run(identifier(user), hash(token));
    return { user, token };
  });
}

export function revokeIdentityToken(file: string, user: string) {
  return withIdentityDatabase(file, false, (db) => ({
    user,
    revoked:
      db
        .prepare('DELETE FROM credential_verifiers WHERE user_id = ?')
        .run(identifier(user)).changes !== 0,
  }));
}

function authenticate(db: DatabaseSync, token: string | undefined) {
  if (!token || !/^[A-Za-z0-9_-]{43}$/u.test(token))
    throw new Error('A valid EIP identity token is required.');
  const digest = hash(token);
  if (
    !db
      .prepare('SELECT 1 FROM credential_verifiers WHERE digest = ?')
      .get(digest)
  )
    throw new Error('A valid EIP identity token is required.');
  return digest;
}

const projectVisibility = `
    FROM projects p
    JOIN workspace_memberships w ON w.workspace_id = p.workspace_id
    JOIN credential_verifiers c ON c.user_id = w.user_id
    LEFT JOIN project_memberships g ON g.workspace_id = p.workspace_id
      AND g.project_id = p.id AND g.user_id = w.user_id
   WHERE c.digest = ? AND (w.role = 'owner' OR g.user_id IS NOT NULL)
`;
const visibleProjects = `
  SELECT p.workspace_id AS workspace, p.id, p.name,
         CASE WHEN w.role = 'owner' THEN 'owner' ELSE 'viewer' END AS access
  ${projectVisibility}
`;

export function requireIdentityProject(
  db: DatabaseSync,
  token: string | undefined,
  workspace: string,
  project: string,
  ownerOnly = false,
  ownerAction = 'manage builds',
) {
  const digest = authenticate(db, token);
  const result = db
    .prepare(
      'SELECT w.user_id AS principal, w.role ' +
        projectVisibility +
        ' AND p.workspace_id = ? AND p.id = ?',
    )
    .get(digest, identifier(workspace), identifier(project));
  if (!result || typeof result.principal !== 'string')
    throw new Error('Project is unavailable.');
  if (ownerOnly && result.role !== 'owner')
    throw new Error(`Only workspace owners can ${ownerAction}.`);
  return result.principal;
}

export function listIdentityProjects(file: string, token: string | undefined) {
  return withIdentityDatabase(file, true, (db) => {
    const digest = authenticate(db, token);
    const records = db
      .prepare(visibleProjects + ' ORDER BY p.workspace_id, p.id LIMIT 201')
      .all(digest);
    return { projects: records.slice(0, 200), truncated: records.length > 200 };
  });
}

export function getIdentityProject(
  file: string,
  token: string | undefined,
  workspace: string,
  project: string,
) {
  return withIdentityDatabase(file, true, (db) => {
    const digest = authenticate(db, token);
    const result = db
      .prepare(visibleProjects + ' AND p.workspace_id = ? AND p.id = ?')
      .get(digest, identifier(workspace), identifier(project));
    if (!result) throw new Error('Project is unavailable.');
    return result;
  });
}
