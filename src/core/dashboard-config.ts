import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { readLocalJson } from './project-knowledge.js';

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
  if (config.version !== 1)
    throw new Error('Unsupported dashboard configuration version.');
  const projects = rows(config.projects).map((project): DashboardProject => {
    knownKeys(project, ['id', 'name', 'root', 'workflow', 'requirements']);
    const { name, root, workflow, requirements } = project;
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
  return validateDashboardConfig(await readLocalJson(path.resolve(file)));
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
