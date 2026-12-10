import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { discoverFiles } from './file-discovery.js';
import {
  identityTransaction,
  withIdentityDatabase,
} from './identity-database.js';
import { requireIdentityProject } from './identity-store.js';
import {
  capability,
  permissions,
  pluginManifest,
  repositoryPlugin,
  versionOrder,
  type Capability,
  type PluginManifest,
} from './extension-manifest.js';
import {
  inspectUnlinkedPath,
  resolveRepositoryDirectory,
} from './repository-path.js';
import { detectDiscoveredTechnologies } from './technology-detection.js';

export interface ExtensionScope {
  workspace: string;
  project: string;
  token: string | undefined;
}

type Binding = { root: string; root_key: string };
type Grant = Binding & {
  manifest: string;
  revision: number;
  enabled: number;
  run_id: string | null;
  run_until: number | null;
};
const entryLimit = 1000;
const executionMs = 10_000;
const leaseMs = 20_000;

function authorized(db: DatabaseSync, scope: ExtensionScope, owner = false) {
  return requireIdentityProject(
    db,
    scope.token,
    scope.workspace,
    scope.project,
    owner,
    'manage project plugins',
  );
}

function grant(db: DatabaseSync, scope: ExtensionScope) {
  return db
    .prepare(
      'SELECT * FROM project_extensions WHERE workspace_id = ? AND project_id = ?',
    )
    .get(scope.workspace, scope.project) as Grant | undefined;
}

function activity(
  db: DatabaseSync,
  scope: ExtensionScope,
  actor: string,
  event: string,
  version: string | null,
  run: string | null = null,
  tools: Capability[] = [],
) {
  db.prepare(
    `INSERT INTO extension_events
    (workspace_id, project_id, actor, event, version, run_id, capabilities, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    scope.workspace,
    scope.project,
    actor,
    event,
    version,
    run,
    JSON.stringify(tools),
    Date.now(),
  );
}

async function bind(repo: string): Promise<Binding> {
  const root = await resolveRepositoryDirectory(repo);
  if (process.platform === 'win32' && !/^[a-z]:\\/iu.test(root))
    throw new Error('Select a repository on a local drive.');
  const entry = await inspectUnlinkedPath(root);
  if (!entry.isDirectory())
    throw new Error('Select a local repository directory.');
  return { root, root_key: `${entry.dev}:${entry.ino}` };
}

function contains(parent: string, child: string) {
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
  scope: ExtensionScope,
  actor: string,
  binding: Binding,
  next: PluginManifest,
) {
  const current = grant(db, scope);
  if (
    current &&
    (path.relative(current.root, binding.root) !== '' ||
      current.root_key !== binding.root_key)
  )
    throw new Error('Repository differs from the approved project binding.');
  if (!current) {
    const bindings = db
      .prepare('SELECT root, root_key FROM project_extensions')
      .iterate() as Iterable<Binding>;
    for (const other of bindings) {
      if (
        other.root_key === binding.root_key ||
        contains(other.root, binding.root) ||
        contains(binding.root, other.root)
      )
        throw new Error('This repository overlaps another registered project.');
    }
  }
  const previous = current
    ? pluginManifest(JSON.parse(current.manifest))
    : null;
  const order = previous ? versionOrder(next.version, previous.version) : 1;
  if (order < 0) throw new Error('Plugin downgrades are blocked.');
  if (order === 0 && current?.manifest !== JSON.stringify(next))
    throw new Error(
      'The existing version has different manifest content. Increment the version.',
    );
  if (order === 0 && current?.enabled)
    throw new Error('This plugin version is already enabled.');
  const action = !previous ? 'enabled' : order > 0 ? 'upgraded' : 're-enabled';
  const approval = createHash('sha256')
    .update(
      JSON.stringify([
        'eip-plugin-approval-v1',
        path.resolve(file),
        scope.workspace,
        scope.project,
        actor,
        binding.root,
        binding.root_key,
        current?.revision ?? 0,
        next,
      ]),
    )
    .digest('hex');
  return {
    workspace: scope.workspace,
    project: scope.project,
    repository: binding.root,
    action,
    previousVersion: previous?.version ?? null,
    version: next.version,
    approval,
    requested: next.capabilities.map((tool) => ({
      capability: tool,
      permission: permissions[tool],
    })),
    added: next.capabilities.filter(
      (tool) => !previous?.capabilities.includes(tool),
    ),
    removed:
      previous?.capabilities.filter(
        (tool) => !next.capabilities.includes(tool),
      ) ?? [],
    limits: { maxEntries: entryLimit, timeoutMs: executionMs, concurrent: 1 },
  };
}

export async function reviewPlugin(
  file: string,
  scope: ExtensionScope,
  repo: string,
  manifest: PluginManifest,
) {
  await withIdentityDatabase(file, true, (db) => authorized(db, scope, true));
  const binding = await bind(repo);
  return withIdentityDatabase(file, true, (db) =>
    preview(
      db,
      file,
      scope,
      authorized(db, scope, true),
      binding,
      pluginManifest(manifest),
    ),
  );
}

export async function enablePlugin(
  file: string,
  scope: ExtensionScope,
  repo: string,
  manifest: PluginManifest,
  approval: string,
) {
  await withIdentityDatabase(file, true, (db) => authorized(db, scope, true));
  const binding = await bind(repo);
  const candidate = pluginManifest(manifest);
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      const actor = authorized(db, scope, true);
      const proposed = preview(db, file, scope, actor, binding, candidate);
      if (approval !== proposed.approval)
        throw new Error(
          'Approval differs from the reviewed plugin manifest, project, or grant.',
        );
      db.prepare(
        `INSERT INTO project_extensions
      (workspace_id, project_id, root, root_key, manifest, revision, enabled) VALUES (?, ?, ?, ?, ?, 1, 1)
      ON CONFLICT(workspace_id, project_id) DO UPDATE SET manifest = excluded.manifest, enabled = 1,
      revision = project_extensions.revision + 1`,
      ).run(
        scope.workspace,
        scope.project,
        binding.root,
        binding.root_key,
        JSON.stringify(candidate),
      );
      activity(
        db,
        scope,
        actor,
        proposed.action,
        candidate.version,
        null,
        candidate.capabilities,
      );
      return {
        plugin: repositoryPlugin,
        state: 'enabled',
        version: candidate.version,
        action: proposed.action,
      };
    }),
  );
}

export function disablePlugin(file: string, scope: ExtensionScope) {
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      const actor = authorized(db, scope, true);
      const current = grant(db, scope);
      if (!current?.enabled)
        throw new Error('No active plugin grant for this project.');
      db.prepare(
        'UPDATE project_extensions SET enabled = 0, revision = revision + 1 WHERE workspace_id = ? AND project_id = ?',
      ).run(scope.workspace, scope.project);
      activity(
        db,
        scope,
        actor,
        'disabled',
        pluginManifest(JSON.parse(current.manifest)).version,
      );
      return { plugin: repositoryPlugin, state: 'disabled' };
    }),
  );
}

export function pluginStatus(file: string, scope: ExtensionScope) {
  return withIdentityDatabase(file, true, (db) => {
    authorized(db, scope);
    const current = grant(db, scope);
    return current
      ? {
          state: current.enabled ? 'enabled' : 'disabled',
          manifest: pluginManifest(JSON.parse(current.manifest)),
        }
      : { state: 'unconfigured' };
  });
}

export function pluginActivity(file: string, scope: ExtensionScope) {
  return withIdentityDatabase(file, true, (db) => {
    authorized(db, scope, true);
    return db
      .prepare(
        `SELECT actor, event, version, run_id AS runId, capabilities, created_at AS createdAt
      FROM extension_events WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT 100`,
      )
      .all(scope.workspace, scope.project)
      .map(({ actor, event, version, runId, capabilities, createdAt }) => ({
        actor,
        event,
        version,
        runId,
        createdAt,
        capabilities:
          typeof capabilities === 'string'
            ? (JSON.parse(capabilities) as Capability[])
            : [],
      }));
  });
}

export async function runProjectExtension(
  file: string,
  scope: ExtensionScope,
  requested: Capability[],
  maxEntries: number,
  cancel?: AbortSignal,
) {
  if (
    !Number.isInteger(maxEntries) ||
    maxEntries < 1 ||
    maxEntries > entryLimit
  )
    throw new Error(`Choose an entry limit from 1 to ${entryLimit}.`);
  if (
    !requested.length ||
    requested.length > 2 ||
    new Set(requested).size !== requested.length
  )
    throw new Error('Choose one or two distinct capabilities.');
  const tools = requested.map(capability);
  cancel?.throwIfAborted();
  const started = await withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      const actor = authorized(db, scope);
      const current = grant(db, scope);
      const manifest = current
        ? pluginManifest(JSON.parse(current.manifest))
        : undefined;
      const now = Date.now();
      if (
        !current?.enabled ||
        !manifest ||
        tools.some((tool) => !manifest.capabilities.includes(tool))
      ) {
        activity(
          db,
          scope,
          actor,
          'run-denied',
          manifest?.version ?? null,
          null,
          tools,
        );
        return {
          error: 'The requested capabilities are not enabled for this project.',
        } as const;
      }
      if (current.run_until !== null && current.run_until > now) {
        activity(db, scope, actor, 'run-denied', manifest.version, null, tools);
        return {
          error: 'One extension run is already active for this project.',
        } as const;
      }
      const run = randomUUID();
      db.prepare(
        'UPDATE project_extensions SET run_id = ?, run_until = ? WHERE workspace_id = ? AND project_id = ?',
      ).run(run, now + leaseMs, scope.workspace, scope.project);
      activity(db, scope, actor, 'run-started', manifest.version, run, tools);
      return { actor, current, version: manifest.version, run } as const;
    }),
  );
  if ('error' in started) throw new Error(started.error);
  const { actor, current, version, run } = started;
  const deadline = AbortSignal.timeout(executionMs);
  const signal = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
  let failed = true;
  let output: Record<string, unknown>[] = [];
  try {
    const assertBound = async () => {
      const bound = await bind(current.root);
      if (bound.root_key !== current.root_key)
        throw new Error('Repository binding changed.');
    };
    await assertBound();
    const discovery = await discoverFiles(current.root, {
      signal,
      maxEntries,
      strictIgnoreFiles: true,
    });
    for (const tool of tools) {
      if (tool === 'inventory-summary') {
        output.push({
          capability: tool,
          fileCount: discovery.files.length,
          complete: !discovery.warnings.length,
          warningCount: discovery.warnings.length,
        });
      } else {
        const detection = await detectDiscoveredTechnologies(discovery, signal);
        output.push({
          capability: tool,
          technologies: [
            ...new Set(detection.signals.map(({ technology }) => technology)),
          ].sort(),
          complete: !detection.warnings.length,
          warningCount: detection.warnings.length,
        });
      }
    }
    await assertBound();
    signal.throwIfAborted();
    failed = false;
  } catch {
    output = [];
  }
  const allowed = await withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      const active = grant(db, scope);
      let stillAuthorized = false;
      try {
        stillAuthorized = authorized(db, scope) === actor;
      } catch {
        /* Credentials or project access may have changed. */
      }
      const stillCurrent =
        active?.enabled === 1 &&
        active.revision === current.revision &&
        active.run_id === run &&
        (active.run_until ?? 0) > Date.now();
      if (active?.run_id === run)
        db.prepare(
          'UPDATE project_extensions SET run_id = NULL, run_until = NULL WHERE workspace_id = ? AND project_id = ?',
        ).run(scope.workspace, scope.project);
      const valid = stillAuthorized && stillCurrent;
      activity(
        db,
        scope,
        actor,
        valid
          ? failed || signal.aborted
            ? 'run-failed'
            : 'run-completed'
          : 'run-denied',
        version,
        run,
        tools,
      );
      return valid;
    }),
  );
  cancel?.throwIfAborted();
  if (!allowed)
    throw new Error(
      'Project authorization or the plugin grant changed during execution.',
    );
  if (failed || signal.aborted)
    throw new Error(
      'The bounded extension run could not finish. Check the local binding, timeout, and audit.',
    );
  return {
    plugin: repositoryPlugin,
    version,
    workspace: scope.workspace,
    project: scope.project,
    runId: run,
    output,
  };
}
