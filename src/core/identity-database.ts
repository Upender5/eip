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
  `
    CREATE TABLE generation_profiles (
      id TEXT NOT NULL, revision INTEGER NOT NULL, model TEXT NOT NULL,
      model_digest TEXT NOT NULL CHECK (length(model_digest) = 64),
      context_tokens INTEGER NOT NULL, max_reply_tokens INTEGER NOT NULL,
      PRIMARY KEY (id, revision)
    ) STRICT;
    INSERT INTO generation_profiles VALUES (
      'local-qwen', 1, 'qwen3.5:2b',
      '0689d44085e06d165161a8a9a1731344278cfb5aade63a3c3dbdb48ab54b130a', 2048, 256
    );
    CREATE TABLE usage_policies (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
      workspace_tokens INTEGER NOT NULL CHECK (workspace_tokens >= 0),
      project_tokens INTEGER NOT NULL CHECK (project_tokens >= 0),
      user_tokens INTEGER NOT NULL CHECK (user_tokens >= 0),
      model_tokens INTEGER NOT NULL CHECK (model_tokens >= 0),
      concurrent INTEGER NOT NULL CHECK (concurrent BETWEEN 0 AND 16)
    ) STRICT;
    CREATE TABLE usage_runs (
      workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, user_id TEXT NOT NULL,
      request_id TEXT NOT NULL, profile_id TEXT NOT NULL, profile_revision INTEGER NOT NULL,
      model TEXT NOT NULL, day TEXT NOT NULL, expires_at INTEGER NOT NULL,
      context_tokens INTEGER NOT NULL, reply_tokens INTEGER NOT NULL,
      estimated_prompt_tokens INTEGER NOT NULL, evidence_included INTEGER NOT NULL,
      evidence_omitted INTEGER NOT NULL, reserved_tokens INTEGER NOT NULL CHECK (reserved_tokens > 0),
      charged_tokens INTEGER NOT NULL CHECK (charged_tokens BETWEEN 0 AND reserved_tokens),
      prompt_tokens INTEGER, output_tokens INTEGER,
      status TEXT NOT NULL CHECK (status IN ('reserved','completed','cancelled','unknown')),
      PRIMARY KEY (workspace_id, user_id, request_id),
      FOREIGN KEY (workspace_id, project_id) REFERENCES projects(workspace_id, id),
      FOREIGN KEY (workspace_id, user_id) REFERENCES workspace_memberships(workspace_id, user_id),
      FOREIGN KEY (profile_id, profile_revision) REFERENCES generation_profiles(id, revision)
    ) STRICT;
    CREATE INDEX usage_runs_by_day ON usage_runs(workspace_id, day);
    CREATE INDEX usage_runs_by_expiry ON usage_runs(workspace_id, status, expires_at);
  `,
  `
    CREATE TABLE chat_threads (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, user_id TEXT NOT NULL,
      title TEXT NOT NULL, updated_at INTEGER NOT NULL,
      FOREIGN KEY (workspace_id, project_id) REFERENCES projects(workspace_id, id),
      FOREIGN KEY (workspace_id, user_id) REFERENCES workspace_memberships(workspace_id, user_id)
    ) STRICT;
    CREATE TABLE chat_turns (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES chat_threads(id),
      mode TEXT NOT NULL CHECK (mode IN ('ask','scan')), message TEXT NOT NULL,
      answer TEXT, evidence TEXT, detail TEXT, created_at INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running','completed','failed','cancelled','interrupted'))
    ) STRICT;
    CREATE INDEX chat_threads_owner ON chat_threads(workspace_id, project_id, user_id, updated_at);
    CREATE INDEX chat_turns_thread ON chat_turns(thread_id, created_at);
    CREATE UNIQUE INDEX chat_single_running_turn ON chat_turns(thread_id) WHERE status = 'running';
  `,
  `
    CREATE TABLE mesh_devices (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('invited','paired','revoked')),
      invitation TEXT UNIQUE, invite_until INTEGER, credential TEXT UNIQUE,
      FOREIGN KEY (workspace_id, project_id) REFERENCES projects(workspace_id, id),
      UNIQUE(id, workspace_id, project_id),
      CHECK ((state = 'invited' AND invitation IS NOT NULL AND invite_until IS NOT NULL AND credential IS NULL)
          OR (state = 'paired' AND invitation IS NULL AND invite_until IS NULL AND credential IS NOT NULL)
          OR (state = 'revoked' AND invitation IS NULL AND invite_until IS NULL AND credential IS NULL))
    ) STRICT;
    CREATE TABLE mesh_jobs (
      id TEXT PRIMARY KEY, device_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL, project_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('queued','running','completed','failed','cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 2),
      lease TEXT, lease_until INTEGER, result TEXT, created_at INTEGER NOT NULL,
      FOREIGN KEY (device_id, workspace_id, project_id) REFERENCES mesh_devices(id, workspace_id, project_id),
      CHECK ((state = 'running' AND lease IS NOT NULL AND lease_until IS NOT NULL)
          OR (state <> 'running' AND lease IS NULL AND lease_until IS NULL)),
      CHECK ((state = 'completed') = (result IS NOT NULL))
    ) STRICT;
    CREATE INDEX mesh_job_queue ON mesh_jobs(device_id, state, created_at, id);
    CREATE TABLE mesh_audit (
      id INTEGER PRIMARY KEY, device_id TEXT NOT NULL REFERENCES mesh_devices(id),
      event TEXT NOT NULL CHECK (event IN ('invited','paired','revoked','restore-revoked')),
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX mesh_audit_device ON mesh_audit(device_id, id);
  `,
  `
    CREATE TABLE chat_builds (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES chat_threads(id),
      original_id TEXT REFERENCES chat_builds(id), root_key TEXT NOT NULL,
      plan TEXT NOT NULL, created_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending','applying','applied','failed')),
      receipt TEXT
    ) STRICT;
    CREATE INDEX chat_builds_thread ON chat_builds(thread_id, created_at);
  `,
  `
    CREATE TABLE project_extensions (
      workspace_id TEXT NOT NULL, project_id TEXT NOT NULL,
      root TEXT NOT NULL, root_key TEXT NOT NULL, manifest TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
      run_id TEXT, run_until INTEGER,
      PRIMARY KEY (workspace_id, project_id),
      FOREIGN KEY (workspace_id, project_id) REFERENCES projects(workspace_id, id),
      CHECK ((run_id IS NULL) = (run_until IS NULL))
    ) STRICT;
    CREATE TABLE extension_events (
      id INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL,
      actor TEXT REFERENCES users(id), event TEXT NOT NULL,
      version TEXT, run_id TEXT, capabilities TEXT, created_at INTEGER NOT NULL,
      FOREIGN KEY (workspace_id, project_id) REFERENCES projects(workspace_id, id)
    ) STRICT;
    CREATE INDEX extension_events_project ON extension_events(workspace_id, project_id, id);
  `,
  `
    CREATE TABLE private_pilots (
      workspace_id TEXT NOT NULL, project_id TEXT NOT NULL,
      participant TEXT NOT NULL, device_id TEXT NOT NULL UNIQUE,
      root TEXT NOT NULL, root_key TEXT NOT NULL,
      data_class TEXT NOT NULL CHECK (data_class IN ('synthetic','sanitized')),
      revision INTEGER NOT NULL, approved_by TEXT NOT NULL REFERENCES users(id),
      approved_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
      PRIMARY KEY (workspace_id, project_id),
      FOREIGN KEY (workspace_id, project_id) REFERENCES projects(workspace_id, id),
      FOREIGN KEY (workspace_id, participant) REFERENCES workspace_memberships(workspace_id, user_id)
    ) STRICT;
    CREATE TABLE pilot_events (
      id INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL,
      actor TEXT REFERENCES users(id), event TEXT NOT NULL, created_at INTEGER NOT NULL,
      FOREIGN KEY (workspace_id, project_id) REFERENCES private_pilots(workspace_id, project_id)
    ) STRICT;
    CREATE INDEX pilot_events_project ON pilot_events(workspace_id, project_id, id);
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
        if (restore && version >= 5) {
          snapshot
            .prepare(
              `
            INSERT INTO mesh_audit (device_id, event, created_at)
            SELECT id, 'restore-revoked', ? FROM mesh_devices WHERE state <> 'revoked';
          `,
            )
            .run(Date.now());
          snapshot.exec(`
            UPDATE mesh_devices SET state = 'revoked', invitation = NULL, invite_until = NULL, credential = NULL;
            UPDATE mesh_jobs SET state = 'cancelled', lease = NULL, lease_until = NULL WHERE state IN ('queued','running');
          `);
        }
        if (restore && version >= 6)
          snapshot.exec(
            "UPDATE chat_builds SET state = 'failed' WHERE state IN ('pending','applying');",
          );
        if (restore && version >= 7) {
          snapshot
            .prepare(
              `
            INSERT INTO extension_events (workspace_id, project_id, event, created_at)
            SELECT workspace_id, project_id, 'restore-disabled', ? FROM project_extensions WHERE enabled = 1;
          `,
            )
            .run(Date.now());
          snapshot.exec(`
            UPDATE project_extensions SET enabled = 0, revision = revision + 1, run_id = NULL, run_until = NULL;
          `);
        }
        if (restore && version >= 8) {
          snapshot
            .prepare(
              `INSERT INTO pilot_events (workspace_id, project_id, event, created_at)
            SELECT workspace_id, project_id, 'restore-disabled', ? FROM private_pilots WHERE enabled = 1`,
            )
            .run(Date.now());
          snapshot.exec(
            'UPDATE private_pilots SET enabled = 0, revision = revision + 1;',
          );
        }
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
