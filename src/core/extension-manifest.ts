import path from 'node:path';
import { identifier } from './identity-store.js';
import { readLocalJson } from './project-knowledge.js';
import { secretLines } from './quality-review.js';

export const repositoryPlugin = 'repository-insights';
export const permissions = {
  'inventory-summary': 'Read repository entries and return aggregate counts.',
  'technology-summary':
    'Read supported manifests and return recognized technology names.',
} as const;
export type Capability = keyof typeof permissions;

export interface PluginManifest {
  schemaVersion: 1;
  id: typeof repositoryPlugin;
  version: string;
  description: string;
  capabilities: Capability[];
}

function fields(value: unknown, allowed: string[]) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== allowed.length ||
    !allowed.every((key) => Object.hasOwn(value, key))
  )
    throw new Error(`Provide exactly these fields: ${allowed.join(', ')}.`);
  return value as Record<string, unknown>;
}

function description(value: unknown) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    Buffer.byteLength(value) > 240 ||
    /\p{C}/u.test(value) ||
    secretLines(value).length
  )
    throw new Error('Provide a short, secret-free description.');
  return value.trim();
}

function version(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^(?:0|[1-9]\d{0,3})(?:\.(?:0|[1-9]\d{0,3})){2}$/u.test(value)
  )
    throw new Error('Use a numeric major.minor.patch version.');
  return value;
}

export function versionOrder(left: string, right: string) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
}

export function capability(value: unknown): Capability {
  if (typeof value !== 'string' || !Object.hasOwn(permissions, value))
    throw new Error(
      'Unknown local capability. Use inventory-summary or technology-summary.',
    );
  return value as Capability;
}

export function pluginManifest(value: unknown): PluginManifest {
  const item = fields(value, [
    'schemaVersion',
    'id',
    'version',
    'description',
    'capabilities',
  ]);
  if (item.schemaVersion !== 1 || item.id !== repositoryPlugin)
    throw new Error(
      'Use schema version 1 for the built-in repository-insights plugin.',
    );
  if (
    !Array.isArray(item.capabilities) ||
    !item.capabilities.length ||
    item.capabilities.length > 2
  )
    throw new Error('Declare one or two distinct built-in capabilities.');
  const capabilities = item.capabilities.map(capability).sort();
  if (new Set(capabilities).size !== capabilities.length)
    throw new Error('Duplicate plugin capability.');
  return {
    schemaVersion: 1,
    id: repositoryPlugin,
    version: version(item.version),
    description: description(item.description),
    capabilities,
  };
}

export function skillManifest(value: unknown) {
  const item = fields(value, [
    'schemaVersion',
    'id',
    'version',
    'description',
    'steps',
  ]);
  if (item.schemaVersion !== 1 || typeof item.id !== 'string')
    throw new Error('Use skill schema version 1 and a skill identifier.');
  if (!Array.isArray(item.steps) || !item.steps.length || item.steps.length > 2)
    throw new Error('Use one or two distinct skill steps.');
  const steps = item.steps.map(capability);
  if (new Set(steps).size !== steps.length)
    throw new Error('Duplicate skill step.');
  return {
    schemaVersion: 1,
    id: identifier(item.id),
    version: version(item.version),
    description: description(item.description),
    steps,
  };
}

export async function loadPluginManifest(file: string) {
  return pluginManifest(await readLocalJson(path.resolve(file), 4096));
}

export async function loadSkillManifest(file: string) {
  return skillManifest(await readLocalJson(path.resolve(file), 4096));
}
