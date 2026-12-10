import { spawnSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  copyIdentityDatabase,
  identitySchemaVersion,
  identityStatus,
  initIdentityDatabase,
} from '../../src/core/identity-database.js';
import {
  addIdentityMember,
  addIdentityProject,
  addIdentityUser,
  addIdentityWorkspace,
  getIdentityProject,
  issueIdentityToken,
  listIdentityProjects,
  revokeIdentityToken,
  setIdentityProjectGrant,
} from '../../src/core/identity-store.js';

let folder: string;
let file: string;
beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'eip identity café '));
  file = path.join(folder, 'controller.sqlite');
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

function edit(filePath: string, sql: string) {
  const db = new DatabaseSync(filePath, { enableForeignKeyConstraints: false });
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

async function setup() {
  await initIdentityDatabase(file);
  await addIdentityUser(file, 'alice', 'Alice');
  await addIdentityUser(file, 'bob', 'Bob');
  await addIdentityUser(file, 'other-owner', 'Other Owner');
  await addIdentityWorkspace(file, 'alpha', 'alice', 'Alpha');
  await addIdentityWorkspace(file, 'beta', 'other-owner', 'Beta');
  await addIdentityMember(file, 'alpha', 'bob');
  await addIdentityProject(file, 'alpha', 'inventory', 'Inventory');
  await addIdentityProject(file, 'alpha', 'other', 'Other Project');
  await addIdentityProject(file, 'beta', 'inventory', 'Private inventory');
}

it('initializes and upgrades a previous schema without changing existing identity records', async () => {
  await expect(initIdentityDatabase(file)).resolves.toEqual({
    previous: 0,
    version: identitySchemaVersion,
  });
  await expect(initIdentityDatabase(file)).resolves.toEqual({
    previous: identitySchemaVersion,
    version: identitySchemaVersion,
  });
  await addIdentityUser(file, 'owner', 'Original Owner');
  await addIdentityWorkspace(file, 'alpha', 'owner', 'Alpha');
  await addIdentityProject(file, 'alpha', 'inventory', 'Inventory');
  edit(
    file,
    `DROP TABLE pilot_events;
    DROP TABLE private_pilots;
    DROP TABLE extension_events;
    DROP TABLE project_extensions;
    DROP TABLE chat_builds;
    DROP TABLE mesh_audit;
    DROP TABLE mesh_jobs;
    DROP TABLE mesh_devices;
    DROP TABLE chat_turns;
    DROP TABLE chat_threads;
    DROP TABLE usage_runs;
    DROP TABLE usage_policies;
    DROP TABLE generation_profiles;
    DROP TABLE credential_verifiers;
    DROP TABLE project_memberships;
    DROP INDEX workspace_memberships_by_user;
    PRAGMA user_version = 1;`,
  );
  await expect(identityStatus(file)).resolves.toEqual({
    version: 1,
    expectedVersion: identitySchemaVersion,
    integrity: 'ok',
  });
  await expect(issueIdentityToken(file, 'owner')).rejects.toThrow(/upgrade/);
  const backup = path.join(folder, 'before-upgrade.sqlite');
  await expect(
    copyIdentityDatabase(file, backup, false),
  ).resolves.toMatchObject({ version: 1 });
  edit(
    file,
    "INSERT INTO projects VALUES ('missing-workspace', 'orphan', 'Invalid');",
  );
  await expect(initIdentityDatabase(file)).rejects.toThrow(
    /ownership check failed/,
  );
  edit(file, "DELETE FROM projects WHERE id = 'orphan';");
  await expect(identityStatus(file)).resolves.toMatchObject({ version: 1 });
  await expect(initIdentityDatabase(file)).resolves.toEqual({
    previous: 1,
    version: identitySchemaVersion,
  });
  const { token } = await issueIdentityToken(file, 'owner');
  await expect(
    getIdentityProject(file, token, 'alpha', 'inventory'),
  ).resolves.toEqual({
    workspace: 'alpha',
    id: 'inventory',
    name: 'Inventory',
    access: 'owner',
  });
  await expect(identityStatus(backup)).resolves.toMatchObject({ version: 1 });
});

it('rejects foreign, future, linked and hard-linked database files', async () => {
  edit(file, 'CREATE TABLE unrelated (id INTEGER);');
  const original = await readFile(file);
  await expect(initIdentityDatabase(file)).rejects.toThrow(/not an EIP/);
  expect(await readFile(file)).toEqual(original);
  const next = path.join(folder, 'future.sqlite');
  await initIdentityDatabase(next);
  edit(next, 'PRAGMA user_version = 999;');
  await expect(initIdentityDatabase(next)).rejects.toThrow(/schema version/);
  const linked = path.join(folder, 'linked');
  const real = path.join(folder, 'real');
  await mkdir(real);
  await symlink(
    real,
    linked,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  await expect(
    initIdentityDatabase(path.join(linked, 'blocked.sqlite')),
  ).rejects.toThrow(/link or junction/);
  const hard = path.join(folder, 'hard.sqlite');
  await link(next, hard);
  await expect(identityStatus(next)).rejects.toThrow(/unlinked/);
});

it('enforces owner access, member grants, token rotation, and isolation for identical project IDs', async () => {
  await setup();
  const alice = (await issueIdentityToken(file, 'alice')).token;
  const bob = (await issueIdentityToken(file, 'bob')).token;
  await expect(listIdentityProjects(file, alice)).resolves.toMatchObject({
    projects: [
      { id: 'inventory', workspace: 'alpha', access: 'owner' },
      { id: 'other', workspace: 'alpha', access: 'owner' },
    ],
  });
  await expect(listIdentityProjects(file, bob)).resolves.toEqual({
    projects: [],
    truncated: false,
  });
  await expect(
    setIdentityProjectGrant(file, 'beta', 'inventory', 'bob', true),
  ).rejects.toThrow(/FOREIGN KEY/);
  await expect(
    setIdentityProjectGrant(file, 'alpha', 'inventory', 'bob', true),
  ).resolves.toMatchObject({ changed: true });
  await expect(
    getIdentityProject(file, bob, 'alpha', 'inventory'),
  ).resolves.toMatchObject({ access: 'viewer' });
  await expect(
    getIdentityProject(file, bob, 'beta', 'inventory'),
  ).rejects.toThrow('Project is unavailable.');
  await expect(
    getIdentityProject(file, bob, 'alpha', 'missing'),
  ).rejects.toThrow('Project is unavailable.');
  await setIdentityProjectGrant(file, 'alpha', 'inventory', 'bob', false);
  await expect(
    getIdentityProject(file, bob, 'alpha', 'inventory'),
  ).rejects.toThrow(/unavailable/);
  const renewed = (await issueIdentityToken(file, 'bob')).token;
  await expect(listIdentityProjects(file, bob)).rejects.toThrow(/token/);
  await expect(listIdentityProjects(file, renewed)).resolves.toMatchObject({
    projects: [],
  });
  expect((await readFile(file)).includes(Buffer.from(renewed))).toBe(false);
  await revokeIdentityToken(file, 'bob');
  await expect(listIdentityProjects(file, renewed)).rejects.toThrow(/token/);
});

it('backs up and restores grants without overwriting files or resurrecting old credentials', async () => {
  await setup();
  const backup = path.join(folder, 'backup with spaces.sqlite');
  const restored = path.join(folder, 'restored.sqlite');
  const token = (await issueIdentityToken(file, 'bob')).token;
  await setIdentityProjectGrant(file, 'alpha', 'inventory', 'bob', true);
  await expect(copyIdentityDatabase(file, backup, false)).resolves.toEqual({
    version: identitySchemaVersion,
    integrity: 'ok',
    credentialsCleared: false,
  });
  await revokeIdentityToken(file, 'bob');
  await setIdentityProjectGrant(file, 'alpha', 'inventory', 'bob', false);
  const original = await readFile(file);
  await expect(copyIdentityDatabase(backup, file, true)).rejects.toThrow(
    /already exists/,
  );
  await expect(copyIdentityDatabase(backup, restored, true)).resolves.toEqual({
    version: identitySchemaVersion,
    integrity: 'ok',
    credentialsCleared: true,
  });
  expect(await readFile(file)).toEqual(original);
  await expect(
    getIdentityProject(restored, token, 'alpha', 'inventory'),
  ).rejects.toThrow(/token/);
  const replacementToken = (await issueIdentityToken(restored, 'bob')).token;
  await expect(
    getIdentityProject(restored, replacementToken, 'alpha', 'inventory'),
  ).resolves.toMatchObject({ access: 'viewer' });
  await expect(
    getIdentityProject(restored, replacementToken, 'beta', 'inventory'),
  ).rejects.toThrow(/unavailable/);
});

it('exposes the database lifecycle through the CLI and refuses missing credentials', () => {
  const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
  const loader = import.meta.resolve('tsx');
  const invoke = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ['--import', loader, cli, 'identity', '--db', file, ...args],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, EIP_IDENTITY_TOKEN: '' },
      },
    );
  const init = invoke('init');
  expect(init.status, init.stderr).toBe(0);
  expect(JSON.parse(init.stdout)).toEqual({
    previous: 0,
    version: identitySchemaVersion,
  });
  const status = invoke('status');
  expect(status.status, status.stderr).toBe(0);
  expect(JSON.parse(status.stdout)).toMatchObject({ integrity: 'ok' });
  const denied = invoke('projects');
  expect(denied.status).toBe(1);
  expect(denied.stdout).toBe('');
  expect(denied.stderr).toContain('A valid EIP identity token is required.');
}, 35_000);
