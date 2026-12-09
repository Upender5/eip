import { randomUUID } from 'node:crypto';
import { link, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inspectUnlinkedPath } from './repository-path.js';

const applicationId = 0x45495031;
const migrations = [
  `
    CREATE TABLE users (
      id TEXT PRIMARY KEY, display_name TEXT NOT NULL
    ) STRICT;
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY, name TEXT NOT NULL
    ) STRICT;
    CREATE TABLE workspace_memberships (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
      PRIMARY KEY (workspace_id, user_id)
    ) STRICT;
    CREATE TABLE projects (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      id TEXT NOT NULL, name TEXT NOT NULL,
      PRIMARY KEY (workspace_id, id)
    ) STRICT;
  `,
  `
    CREATE TABLE project_memberships (
      workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, user_id TEXT NOT NULL,
      PRIMARY KEY (workspace_id, project_id, user_id),
      FOREIGN KEY (workspace_id, project_id) REFERENCES projects(workspace_id, id),
      FOREIGN KEY (workspace_id, user_id) REFERENCES workspace_memberships(workspace_id, user_id)
    ) STRICT;
    CREATE TABLE credential_verifiers (
      user_id TEXT PRIMARY KEY REFERENCES users(id),
      digest TEXT NOT NULL UNIQUE CHECK (length(digest) = 64)
    ) STRICT;
    CREATE INDEX workspace_memberships_by_user
      ON workspace_memberships(user_id, workspace_id);
    CREATE INDEX project_memberships_by_user
      ON project_memberships(workspace_id, user_id, project_id);
  `,
] as const;
export const identitySchemaVersion = migrations.length;

async function databasePath(input: string) {
  const file = path.resolve(input);
  if (
    !input.trim() ||
    /\p{Cc}/u.test(input) ||
    !file.toLowerCase().endsWith('.sqlite') ||
    (process.platform === 'win32' &&
      (!/^[a-z]:\\/iu.test(file) || file.slice(2).includes(':')))
  )
    throw new Error(
      'Select a local .sqlite file in an existing private directory.',
    );
  if (!(await inspectUnlinkedPath(path.dirname(file))).isDirectory())
    throw new Error('Select an existing directory for the database.');
  return file;
}

async function fileExists(file: string) {
  try {
    const entry = await inspectUnlinkedPath(file);
    if (!entry.isFile() || entry.nlink !== 1)
      throw new Error('Expected a regular, unlinked database file.');
    return true;
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return false;
    throw error;
  }
}

function connect(file: string, readOnly: boolean) {
  const db = new DatabaseSync(file, {
    readOnly,
    enableForeignKeyConstraints: true,
    allowExtension: false,
    timeout: 2000,
  });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function schemaVersion(db: DatabaseSync) {
  if (
    db.prepare('PRAGMA application_id').get()?.application_id !== applicationId
  )
    throw new Error('This is not an EIP identity database.');
  const version = db.prepare('PRAGMA user_version').get()?.user_version;
  if (
    typeof version !== 'number' ||
    version < 1 ||
    version > identitySchemaVersion
  )
    throw new Error('Unsupported EIP identity database schema version.');
  return version;
}

export function identityTransaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
}

function checkIntegrity(db: DatabaseSync) {
  if (
    db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' ||
    db.prepare('PRAGMA foreign_key_check').get() !== undefined
  )
    throw new Error(
      'EIP identity database integrity or ownership check failed.',
    );
}

function migrate(db: DatabaseSync, fresh = false) {
  return identityTransaction(db, () => {
    const previous = fresh ? 0 : schemaVersion(db);
    if (fresh) db.exec(`PRAGMA application_id = ${applicationId}`);
    for (const [index, sql] of migrations.entries()) {
      if (index < previous) continue;
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${index + 1}`);
    }
    checkIntegrity(db);
    return { previous, version: schemaVersion(db) };
  });
}

async function publishNew<T>(file: string, create: (temp: string) => T) {
  if (await fileExists(file))
    throw new Error('Destination already exists. Select a new file.');
  const temp = path.join(
    path.dirname(file),
    `.identity-${randomUUID()}.sqlite`,
  );
  const handle = await open(temp, 'wx', 0o600);
  await handle.close();
  try {
    const result = create(temp);
    // Publish a verified copy without replacing a file created concurrently.
    await link(temp, file);
    return result;
  } finally {
    await unlink(temp);
  }
}

export async function initIdentityDatabase(input: string) {
  const file = await databasePath(input);
  if (!(await fileExists(file))) {
    return publishNew(file, (temp) => {
      const db = connect(temp, false);
      try {
        return migrate(db, true);
      } finally {
        db.close();
      }
    });
  }
  const db = connect(file, false);
  try {
    return migrate(db);
  } finally {
    db.close();
  }
}

export async function withIdentityDatabase<T>(
  input: string,
  readOnly: boolean,
  operation: (db: DatabaseSync) => T,
) {
  const file = await databasePath(input);
  if (!(await fileExists(file)))
    throw new Error('Identity database is missing. Run identity init first.');
  const db = connect(file, readOnly);
  try {
    if (schemaVersion(db) !== identitySchemaVersion)
      throw new Error(
        'Run identity init to upgrade the database before using it.',
      );
    return operation(db);
  } finally {
    db.close();
  }
}

export async function identityStatus(input: string) {
  const file = await databasePath(input);
  if (!(await fileExists(file)))
    throw new Error('Identity database is missing. Run identity init first.');
  const db = connect(file, true);
  try {
    const version = schemaVersion(db);
    checkIntegrity(db);
    return { version, expectedVersion: identitySchemaVersion, integrity: 'ok' };
  } finally {
    db.close();
  }
}

export async function copyIdentityDatabase(
  input: string,
  output: string,
  restore: boolean,
) {
  const source = await databasePath(input);
  const destination = await databasePath(output);
  if (!(await fileExists(source)))
    throw new Error('The source identity database is missing.');
  const sourceDb = connect(source, true);
  try {
    schemaVersion(sourceDb);
    checkIntegrity(sourceDb);
    return await publishNew(destination, (temp) => {
      sourceDb.prepare('VACUUM INTO ?').run(temp);
      const snapshot = connect(temp, false);
      try {
        const version = schemaVersion(snapshot);
        const credentialsCleared = restore && version >= 2;
        if (credentialsCleared)
          snapshot.exec('DELETE FROM credential_verifiers');
        checkIntegrity(snapshot);
        return { version, integrity: 'ok', credentialsCleared };
      } finally {
        snapshot.close();
      }
    });
  } finally {
    sourceDb.close();
  }
}
