import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { link, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { readLocalJson } from './project-knowledge.js';
import {
  inspectUnlinkedPath,
  isSameFilesystemEntry,
} from './repository-path.js';

export interface DashboardProject {
  id: string;
  name: string;
  root: string;
  workflow?: string;
  requirements?: string;
}

export interface DashboardUser {
  id: string;
  role: 'viewer' | 'reviewer';
  projects: string[];
  tokenHash: string;
}

export interface DashboardConfig {
  projects: DashboardProject[];
  users: DashboardUser[];
}

const idFormat = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const hashFormat = /^[a-f0-9]{64}$/u;
const tokenFormat = /^[A-Za-z0-9_-]{43}$/u;
const configLimit = 32_768;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid dashboard configuration object.');
  return value as Record<string, unknown>;
}

function knownKeys(row: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(row).some((key) => !allowed.includes(key)))
    throw new Error('Dashboard configuration contains an unknown field.');
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !idFormat.test(value))
    throw new Error(
      'Use a lowercase dashboard identifier of up to 48 characters.',
    );
  return value;
}

function absolutePath(value: unknown): string {
  if (
    typeof value !== 'string' ||
    /\p{Cc}/u.test(value) ||
    value.length > 1024 ||
    !path.isAbsolute(value)
  )
    throw new Error(
      'Dashboard projects and reports require absolute local paths without control characters.',
    );
  const normalized = path.normalize(value);
  if (process.platform === 'win32' && !/^[a-z]:\\/iu.test(normalized))
    throw new Error('Dashboard paths must be on a local drive.');
  return normalized;
}

function rows(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32)
    throw new Error('Configure between 1 and 32 dashboard entries.');
  return (value as unknown[]).map(record);
}

export function validateDashboardConfig(input: unknown): DashboardConfig {
  const config = record(input);
  knownKeys(config, ['version', 'projects', 'users']);
  if (config.version !== 1 && config.version !== 2)
    throw new Error('Unsupported dashboard configuration version.');
  const projects = rows(config.projects).map((project): DashboardProject => {
    const { name, root } = project;
    let reports = project;
    if (config.version === 2) {
      knownKeys(project, ['id', 'name', 'root', 'reports']);
      reports = project.reports === undefined ? {} : record(project.reports);
      knownKeys(reports, ['workflow', 'requirements']);
    } else {
      knownKeys(project, ['id', 'name', 'root', 'workflow', 'requirements']);
    }
    const { workflow, requirements } = reports;
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 100 ||
      /\p{Cc}/u.test(name)
    )
      throw new Error('Invalid dashboard project name.');
    return {
      id: identifier(project.id),
      name,
      root: absolutePath(root),
      ...(workflow !== undefined && { workflow: absolutePath(workflow) }),
      ...(requirements !== undefined && {
        requirements: absolutePath(requirements),
      }),
    };
  });
  const ids = new Set(projects.map(({ id }) => id));
  const users = rows(config.users).map((user): DashboardUser => {
    knownKeys(user, ['id', 'role', 'projects', 'tokenHash']);
    const { role, tokenHash } = user;
    if (role !== 'viewer' && role !== 'reviewer')
      throw new Error('Unknown dashboard role.');
    if (typeof tokenHash !== 'string' || !hashFormat.test(tokenHash))
      throw new Error('Dashboard users need a SHA-256 credential digest.');
    const grants: unknown = user.projects;
    if (!Array.isArray(grants) || grants.length > ids.size)
      throw new Error('Invalid dashboard project grants.');
    const assigned = grants.map(identifier);
    if (
      new Set(assigned).size !== assigned.length ||
      assigned.some((id) => !ids.has(id))
    )
      throw new Error(
        'Dashboard grants must select unique configured projects.',
      );
    return { id: identifier(user.id), role, projects: assigned, tokenHash };
  });
  if (
    ids.size !== projects.length ||
    new Set(users.map((user) => user.id)).size !== users.length ||
    new Set(users.map((user) => user.tokenHash)).size !== users.length
  )
    throw new Error('Dashboard identifiers and token digests must be unique.');
  return { projects, users };
}

export async function loadDashboardConfig(file: string) {
  return validateDashboardConfig(
    await readLocalJson(path.resolve(file), configLimit),
  );
}

export async function migrateDashboardConfig(
  input: string,
  output: string,
  target: 1 | 2,
) {
  if (target !== 1 && target !== 2)
    throw new Error('Choose dashboard configuration version 1 or 2.');
  const source = record(await readLocalJson(path.resolve(input), configLimit));
  const config = validateDashboardConfig(source);
  if (source.version === target)
    throw new Error('Configuration already uses the requested version.');
  if (!output.trim() || !output.toLowerCase().endsWith('.json'))
    throw new Error('Choose a new local JSON destination.');
  const destination = absolutePath(path.resolve(output));
  const parent = path.dirname(destination);
  const directory = await inspectUnlinkedPath(parent);
  if (!directory.isDirectory())
    throw new Error(
      'Choose an existing local directory for the new configuration.',
    );
  const projects =
    target === 1
      ? config.projects
      : config.projects.map(({ workflow, requirements, ...project }) => ({
          ...project,
          ...(workflow !== undefined || requirements !== undefined
            ? { reports: { workflow, requirements } }
            : {}),
        }));
  const converted =
    JSON.stringify({ version: target, projects, users: config.users }) + '\n';
  if (Buffer.byteLength(converted) > configLimit)
    throw new Error(
      'Converted configuration exceeds the dashboard size limit.',
    );

  const temporary = path.join(
    parent,
    `.eip-dashboard-config-${randomUUID()}.tmp`,
  );
  const file = await open(temporary, 'wx', 0o600);
  let staged;
  try {
    try {
      staged = await file.stat();
      await file.writeFile(converted, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    if (!isSameFilesystemEntry(directory, await inspectUnlinkedPath(parent)))
      throw new Error('The output directory changed during conversion.');
    if (!isSameFilesystemEntry(staged, await inspectUnlinkedPath(temporary)))
      throw new Error('The temporary configuration changed during conversion.');
    // Linking a complete sibling fails if the destination already exists.
    try {
      await link(temporary, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new Error(
          'Destination already exists. Choose a new configuration file.',
          { cause: error },
        );
      throw error;
    }
  } finally {
    const current = await inspectUnlinkedPath(parent).catch(() => null);
    if (current && staged && isSameFilesystemEntry(directory, current)) {
      const entry = await inspectUnlinkedPath(temporary).catch(() => null);
      if (entry && isSameFilesystemEntry(staged, entry))
        await unlink(temporary);
    }
  }
  return {
    from: source.version,
    to: target,
    projects: config.projects.length,
    users: config.users.length,
  };
}

function hash(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export function createDashboardCredential() {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hash(token) };
}

export function dashboardUser(
  users: DashboardUser[],
  header: string | undefined,
) {
  const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
  if (!tokenFormat.test(token)) return undefined;
  const supplied = Buffer.from(hash(token), 'hex');
  let match: DashboardUser | undefined;
  for (const user of users) {
    if (timingSafeEqual(supplied, Buffer.from(user.tokenHash, 'hex')))
      match = user;
  }
  return match;
}
