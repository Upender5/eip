import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as discovery from '../../src/core/file-discovery.js';
import {
  loadPluginManifest,
  loadSkillManifest,
  pluginManifest,
  skillManifest,
} from '../../src/core/extension-manifest.js';
import {
  copyIdentityDatabase,
  initIdentityDatabase,
  withIdentityDatabase,
} from '../../src/core/identity-database.js';
import {
  addIdentityMember,
  addIdentityProject,
  addIdentityUser,
  addIdentityWorkspace,
  issueIdentityToken,
  revokeIdentityToken,
  setIdentityProjectGrant,
} from '../../src/core/identity-store.js';
import {
  disablePlugin,
  enablePlugin,
  pluginActivity,
  pluginStatus,
  reviewPlugin,
  runProjectExtension,
} from '../../src/core/project-extensions.js';
import v1File from '../../docs/examples/repository-insights-v1.json' with { type: 'json' };
import v2File from '../../docs/examples/repository-insights-v2.json' with { type: 'json' };
import skillFile from '../../docs/examples/repository-overview-skill.json' with { type: 'json' };

const v1 = pluginManifest(v1File);
const v2 = pluginManifest(v2File);
const skill = skillManifest(skillFile);

describe('Stage 18 skill and plugin formats', () => {
  it('validates a versioned manifest and ordered skill without assigning capabilities', () => {
    expect(v1.capabilities).toEqual(['inventory-summary']);
    expect(v2.capabilities).toEqual([
      'inventory-summary',
      'technology-summary',
    ]);
    expect(skill.steps).toEqual(['inventory-summary', 'technology-summary']);
  });

  it.each([
    ['unknown schema', { ...v1File, schemaVersion: 2 }, /schema version/iu],
    ['unknown plugin', { ...v1File, id: 'external' }, /built-in/iu],
    [
      'invalid version',
      { ...v1File, version: '1.01.0' },
      /major.minor.patch/iu,
    ],
    [
      'duplicate capability',
      { ...v1File, capabilities: ['inventory-summary', 'inventory-summary'] },
      /duplicate/iu,
    ],
    ['empty capability list', { ...v1File, capabilities: [] }, /distinct/iu],
    [
      'undeclared capability',
      { ...v1File, capabilities: ['shell'] },
      /unknown local capability/iu,
    ],
    [
      'executable field',
      { ...v1File, entrypoint: 'external.js' },
      /exactly these fields/iu,
    ],
    [
      'secret-like text',
      { ...v1File, description: 'password = "synthetic-non-secret-test"' },
      /secret-free/iu,
    ],
  ])('rejects a plugin with %s', (_case, input, expected) => {
    expect(() => pluginManifest(input)).toThrow(expected);
  });

  it('rejects steps with embedded authority, paths, unknown tools, or duplicates', () => {
    expect(() => skillManifest({ ...skillFile, grant: 'owner' })).toThrow(
      /exactly these fields/iu,
    );
    expect(() =>
      skillManifest({
        ...skillFile,
        steps: [{ capability: 'inventory-summary', repo: './other' }],
      }),
    ).toThrow(/unknown local capability/iu);
    expect(() =>
      skillManifest({ ...skillFile, steps: ['network-fetch'] }),
    ).toThrow(/unknown local capability/iu);
    expect(() =>
      skillManifest({
        ...skillFile,
        steps: ['inventory-summary', 'inventory-summary'],
      }),
    ).toThrow(/duplicate skill step/iu);
  });
});

describe('Stage 18 extension authorization and lifecycle', () => {
  let root: string;
  let file: string;
  let repo: string;
  let other: string;
  let owner: string;
  let viewer: string;
  let outside: string;
  const scope = () => ({ workspace: 'alpha', project: 'stock', token: owner });
  const useViewer = () => ({ ...scope(), token: viewer });

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'eip-extension '));
    repo = path.join(root, 'approved repo');
    other = path.join(root, 'other repo');
    file = path.join(root, 'controller.sqlite');
    await mkdir(repo);
    await mkdir(other);
    await writeFile(path.join(repo, 'package.json'), '{}');
    await writeFile(
      path.join(repo, 'private-file.js'),
      'export const PRIVATE_MARKER = 1;',
    );
    await writeFile(path.join(other, 'Cargo.toml'), '[package]');
    await initIdentityDatabase(file);
    for (const id of ['owner', 'viewer', 'outside'])
      await addIdentityUser(file, id, id);
    await addIdentityWorkspace(file, 'alpha', 'owner', 'Alpha');
    await addIdentityWorkspace(file, 'beta', 'outside', 'Beta');
    await addIdentityProject(file, 'alpha', 'stock', 'Stock');
    await addIdentityProject(file, 'alpha', 'other', 'Other');
    await addIdentityProject(file, 'beta', 'stock', 'Different stock');
    await addIdentityMember(file, 'alpha', 'viewer');
    await setIdentityProjectGrant(file, 'alpha', 'stock', 'viewer', true);
    owner = (await issueIdentityToken(file, 'owner')).token;
    viewer = (await issueIdentityToken(file, 'viewer')).token;
    outside = (await issueIdentityToken(file, 'outside')).token;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  async function install(manifest = v1) {
    const review = await reviewPlugin(file, scope(), repo, manifest);
    await enablePlugin(file, scope(), repo, manifest, review.approval);
    return review;
  }

  it('shows requested access before enablement and denies an unauthorized skill without starting a scan', async () => {
    const review = await reviewPlugin(file, scope(), repo, v1);
    expect(review).toMatchObject({
      action: 'enabled',
      added: ['inventory-summary'],
      limits: { maxEntries: 1000, timeoutMs: 10000, concurrent: 1 },
    });
    expect(review.requested[0]?.permission).toMatch(/aggregate/iu);
    await expect(pluginStatus(file, scope())).resolves.toEqual({
      state: 'unconfigured',
    });
    await expect(
      runProjectExtension(file, scope(), skill.steps, 500),
    ).rejects.toThrow(/not enabled/iu);
    await expect(
      enablePlugin(file, scope(), repo, v1, 'wrong'),
    ).rejects.toThrow(/approval differs/iu);
    await enablePlugin(file, scope(), repo, v1, review.approval);
    const spy = vi.spyOn(discovery, 'discoverFiles');
    await expect(
      runProjectExtension(file, useViewer(), skill.steps, 500),
    ).rejects.toThrow(/not enabled/iu);
    expect(spy).not.toHaveBeenCalled();
    const result = await runProjectExtension(
      file,
      useViewer(),
      ['inventory-summary'],
      500,
    );
    expect(result).toMatchObject({
      version: '1.0.0',
      output: [
        { capability: 'inventory-summary', fileCount: 2, complete: true },
      ],
    });
    expect(JSON.stringify(result)).not.toMatch(
      /PRIVATE_MARKER|private-file|approved repo/iu,
    );
    expect((await readdir(repo)).sort()).toEqual([
      'package.json',
      'private-file.js',
    ]);
    expect(await readFile(path.join(repo, 'private-file.js'), 'utf8')).toBe(
      'export const PRIVATE_MARKER = 1;',
    );
    expect(
      (await pluginActivity(file, scope())).map(({ event }) => event),
    ).toEqual([
      'run-completed',
      'run-started',
      'run-denied',
      'enabled',
      'run-denied',
    ]);
  });

  it('requires renewed approval for expansion, rejects tampering and downgrade, and honors removal', async () => {
    const initial = await install();
    const expanded = await reviewPlugin(file, scope(), repo, v2);
    expect(expanded).toMatchObject({
      action: 'upgraded',
      previousVersion: '1.0.0',
      version: '2.0.0',
      added: ['technology-summary'],
      removed: [],
    });
    await expect(
      enablePlugin(file, scope(), repo, v2, initial.approval),
    ).rejects.toThrow(/approval differs/iu);
    await expect(
      enablePlugin(
        file,
        scope(),
        repo,
        { ...v2, description: 'Edited version' },
        expanded.approval,
      ),
    ).rejects.toThrow(/approval differs/iu);
    await enablePlugin(file, scope(), repo, v2, expanded.approval);
    const result = await runProjectExtension(
      file,
      useViewer(),
      skill.steps,
      500,
    );
    expect(result.output).toMatchObject([
      { capability: 'inventory-summary', fileCount: 2 },
      { capability: 'technology-summary', technologies: ['Node.js'] },
    ]);
    await expect(reviewPlugin(file, scope(), repo, v1)).rejects.toThrow(
      /downgrades/iu,
    );
    await expect(
      reviewPlugin(file, scope(), repo, {
        ...v2,
        description: 'Different file',
      }),
    ).rejects.toThrow(/different manifest content/iu);
    await expect(
      enablePlugin(file, scope(), repo, v2, expanded.approval),
    ).rejects.toThrow(/already enabled/iu);
    const narrower = { ...v1, version: '3.0.0' };
    expect((await install(narrower)).removed).toEqual(['technology-summary']);
    await expect(
      runProjectExtension(file, scope(), ['technology-summary'], 500),
    ).rejects.toThrow(/not enabled/iu);
  });

  it('enforces project and workspace isolation and rejects overlapping or substituted repository paths', async () => {
    const initial = await install();
    const sameOwnerOther = { ...scope(), project: 'other' };
    const otherWorkspace = { ...scope(), workspace: 'beta', token: outside };
    await expect(reviewPlugin(file, useViewer(), repo, v2)).rejects.toThrow(
      /workspace owners/iu,
    );
    await expect(disablePlugin(file, useViewer())).rejects.toThrow(
      /workspace owners/iu,
    );
    await expect(pluginActivity(file, useViewer())).rejects.toThrow(
      /workspace owners/iu,
    );
    await expect(
      runProjectExtension(
        file,
        { ...scope(), token: outside },
        skill.steps,
        100,
      ),
    ).rejects.toThrow(/Project is unavailable/iu);
    await expect(
      runProjectExtension(
        file,
        { ...scope(), token: undefined },
        skill.steps,
        100,
      ),
    ).rejects.toThrow(/identity token/iu);
    await expect(
      runProjectExtension(file, sameOwnerOther, ['inventory-summary'], 100),
    ).rejects.toThrow(/not enabled/iu);
    await expect(
      runProjectExtension(file, otherWorkspace, ['inventory-summary'], 100),
    ).rejects.toThrow(/not enabled/iu);
    await expect(
      enablePlugin(file, otherWorkspace, other, v1, initial.approval),
    ).rejects.toThrow(/approval differs/iu);
    await mkdir(path.join(repo, 'nested'));
    await expect(
      reviewPlugin(file, sameOwnerOther, path.join(repo, 'nested'), v1),
    ).rejects.toThrow(/overlaps/iu);
    await expect(reviewPlugin(file, scope(), other, v2)).rejects.toThrow(
      /differs from the approved project/iu,
    );
  });

  it('rejects stale upgrades after disablement and requires explicit re-enablement', async () => {
    const installed = await install();
    const stale = await reviewPlugin(file, scope(), repo, v2);
    await disablePlugin(file, scope());
    await expect(
      runProjectExtension(file, scope(), ['inventory-summary'], 100),
    ).rejects.toThrow(/not enabled/iu);
    await expect(
      enablePlugin(file, scope(), repo, v2, stale.approval),
    ).rejects.toThrow(/approval differs/iu);
    await expect(
      enablePlugin(file, scope(), repo, v1, installed.approval),
    ).rejects.toThrow(/approval differs/iu);
    expect((await install()).action).toBe('re-enabled');
    await expect(
      runProjectExtension(file, scope(), ['inventory-summary'], 100),
    ).resolves.toMatchObject({ version: '1.0.0' });
  });

  it('validates bounds and denies output when the bound directory is replaced', async () => {
    await install();
    await expect(
      runProjectExtension(file, scope(), ['inventory-summary'], 1001),
    ).rejects.toThrow(/entry limit/iu);
    await expect(runProjectExtension(file, scope(), [], 100)).rejects.toThrow(
      /distinct capabilities/iu,
    );
    const limited = await runProjectExtension(
      file,
      scope(),
      ['inventory-summary'],
      1,
    );
    expect(limited.output).toMatchObject([
      { complete: false, warningCount: 1 },
    ]);
    await rename(repo, repo + '-moved');
    await mkdir(repo);
    await expect(
      runProjectExtension(file, scope(), ['inventory-summary'], 100),
    ).rejects.toThrow(/could not finish/iu);
    expect((await pluginActivity(file, scope()))[0]?.event).toBe('run-failed');
  });

  it('permits one run at a time and discards results after mid-run disablement', async () => {
    await install();
    const reachedScan = Promise.withResolvers<void>();
    const releaseScan = Promise.withResolvers<void>();
    const realDiscover = discovery.discoverFiles;
    vi.spyOn(discovery, 'discoverFiles').mockImplementationOnce(
      async (...args) => {
        reachedScan.resolve();
        await releaseScan.promise;
        return realDiscover(...args);
      },
    );
    const running = runProjectExtension(
      file,
      scope(),
      ['inventory-summary'],
      100,
    );
    const result = expect(running).rejects.toThrow(/grant changed/iu);
    try {
      await reachedScan.promise;
      await expect(
        runProjectExtension(file, scope(), ['inventory-summary'], 100),
      ).rejects.toThrow(/already active/iu);
      await disablePlugin(file, scope());
      await install();
      await expect(
        runProjectExtension(file, scope(), ['inventory-summary'], 100),
      ).rejects.toThrow(/already active/iu);
    } finally {
      releaseScan.resolve();
    }
    await result;
    await expect(
      runProjectExtension(file, scope(), ['inventory-summary'], 100),
    ).resolves.toMatchObject({ version: '1.0.0' });
  }, 15_000);

  it('discards an in-flight result when the viewer token is revoked and releases the lease', async () => {
    await install();
    const reachedScan = Promise.withResolvers<void>();
    const releaseScan = Promise.withResolvers<void>();
    const realDiscover = discovery.discoverFiles;
    vi.spyOn(discovery, 'discoverFiles').mockImplementationOnce(
      async (...args) => {
        reachedScan.resolve();
        await releaseScan.promise;
        return realDiscover(...args);
      },
    );
    const running = expect(
      runProjectExtension(file, useViewer(), ['inventory-summary'], 100),
    ).rejects.toThrow(/authorization.*changed/iu);
    try {
      await reachedScan.promise;
      await revokeIdentityToken(file, 'viewer');
    } finally {
      releaseScan.resolve();
    }
    await running;
    await expect(
      runProjectExtension(file, scope(), ['inventory-summary'], 100),
    ).resolves.toMatchObject({ version: '1.0.0' });
  }, 15_000);

  it('applies the execution deadline and frees capacity after a timeout', async () => {
    await install();
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementationOnce(() => nativeTimeout(25));
    vi.spyOn(discovery, 'discoverFiles').mockImplementationOnce(
      async (root, options) => {
        await delay(250, undefined, { signal: options?.signal });
        return { root, files: [], warnings: [] };
      },
    );
    await expect(
      runProjectExtension(file, scope(), ['inventory-summary'], 100),
    ).rejects.toThrow(/could not finish/iu);
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect((await pluginActivity(file, scope()))[0]?.event).toBe('run-failed');
    await expect(
      runProjectExtension(file, scope(), ['inventory-summary'], 100),
    ).resolves.toMatchObject({ version: '1.0.0' });
  });

  it('migrates schema 6 locally and disables active grants on database restore', async () => {
    await withIdentityDatabase(file, false, (db) =>
      db.exec(
        'DROP TABLE pilot_events; DROP TABLE private_pilots; DROP TABLE extension_events; DROP TABLE project_extensions; PRAGMA user_version = 6;',
      ),
    );
    await expect(initIdentityDatabase(file)).resolves.toEqual({
      previous: 6,
      version: 8,
    });
    await install(v2);
    const restored = path.join(root, 'restored.sqlite');
    await copyIdentityDatabase(file, restored, true);
    const replacement = (await issueIdentityToken(restored, 'owner')).token;
    const newScope = { ...scope(), token: replacement };
    await expect(pluginStatus(restored, newScope)).resolves.toMatchObject({
      state: 'disabled',
      manifest: v2,
    });
    await expect(
      runProjectExtension(restored, newScope, ['inventory-summary'], 100),
    ).rejects.toThrow(/not enabled/iu);
    expect(
      (await pluginActivity(restored, newScope)).some(
        ({ event }) => event === 'restore-disabled',
      ),
    ).toBe(true);
    await expect(pluginStatus(file, scope())).resolves.toMatchObject({
      state: 'enabled',
    });
  });

  it('rejects malformed or oversized extension files', async () => {
    const input = path.join(root, 'input.json');
    await writeFile(input, '{');
    await expect(loadPluginManifest(input)).rejects.toThrow(
      /valid UTF-8 JSON/iu,
    );
    await writeFile(input, ' '.repeat(4097));
    await expect(loadSkillManifest(input)).rejects.toThrow(/bounded/iu);
  });
});
