import {
  mkdtemp,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  setIdentityProjectGrant,
} from '../../src/core/identity-store.js';
import {
  meshClaim,
  meshInvite,
  meshPair,
  meshQueue,
  meshResult,
  meshStatus,
} from '../../src/core/mesh-store.js';
import {
  approvePilot,
  invitePilotDevice,
  loadPilotProposal,
  pilotProposal,
  pilotStatus,
  reviewPilot,
  revokePilot,
  runPilot,
} from '../../src/core/private-pilot.js';
import example from '../../docs/examples/private-inventory-pilot.json' with { type: 'json' };

const proposal = pilotProposal(example);
const fixtureSettings = '{\n  "lowStockThreshold": 8\n}\n';

describe('Stage 20 private pilot', () => {
  let folder: string;
  let file: string;
  let repo: string;
  let owner: string;
  let analyst: string;
  let viewer: string;
  const workspace = 'retail';
  const project = 'stock';
  const now = 1_000_000;
  const ownerScope = () => ({ workspace, project, token: owner });
  const analystScope = () => ({ workspace, project, token: analyst });
  const at = (offset: number) => () => now + offset;

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'eip retail pilot '));
    file = path.join(folder, 'controller.sqlite');
    repo = path.join(folder, 'inventory project');
    await mkdir(repo);
    await writeFile(
      path.join(repo, 'inventory-settings.json'),
      fixtureSettings,
    );
    await initIdentityDatabase(file);
    for (const id of ['owner', 'analyst', 'viewer', 'ungranted'])
      await addIdentityUser(file, id, id);
    await addIdentityWorkspace(file, workspace, 'owner', 'Retail');
    await addIdentityProject(file, workspace, project, 'Stock');
    await addIdentityProject(file, workspace, 'other', 'Other');
    for (const id of ['analyst', 'viewer', 'ungranted'])
      await addIdentityMember(file, workspace, id);
    for (const id of ['analyst', 'viewer'])
      await setIdentityProjectGrant(file, workspace, project, id, true);
    owner = (await issueIdentityToken(file, 'owner')).token;
    analyst = (await issueIdentityToken(file, 'analyst')).token;
    viewer = (await issueIdentityToken(file, 'viewer')).token;
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  });

  async function approve() {
    const preview = await reviewPilot(file, ownerScope(), repo, proposal, now);
    return approvePilot(
      file,
      ownerScope(),
      repo,
      proposal,
      preview.approval,
      now,
    );
  }

  async function pair() {
    const invitation = await invitePilotDevice(file, ownerScope(), now + 1);
    return (await meshPair(file, invitation.code, now + 2)).credential;
  }

  it('validates the workflow and refuses unrestricted, live, or malformed scopes', async () => {
    expect(() => pilotProposal({ ...example, actions: ['write'] })).toThrow(
      /proposal fields/iu,
    );
    expect(() =>
      pilotProposal({ ...example, dataClass: 'production' }),
    ).toThrow(/synthetic or sanitized/iu);
    expect(() => pilotProposal({ ...example, durationMinutes: 121 })).toThrow(
      /120 minutes/iu,
    );
    expect(() => pilotProposal({ ...example, workflow: 'execute' })).toThrow(
      /inventory workflow/iu,
    );
    const name = path.join(folder, 'proposal.json');
    await writeFile(name, '{');
    await expect(loadPilotProposal(name)).rejects.toThrow(/valid UTF-8 JSON/iu);
    await writeFile(name, ' '.repeat(4097));
    await expect(loadPilotProposal(name)).rejects.toThrow(/bounded/iu);
  });

  it('binds approval to the owner, participant, device, repository, and data scope', async () => {
    const reviewed = await reviewPilot(file, ownerScope(), repo, proposal, now);
    expect(reviewed).toMatchObject({
      participant: 'analyst',
      device: 'pilot-worker',
      dataClass: 'synthetic',
      actions: [
        'aggregate-repository-scan',
        'local-inventory-threshold-review',
      ],
    });
    await expect(pilotStatus(file, ownerScope())).resolves.toEqual({
      state: 'unconfigured',
    });
    await expect(
      runPilot(file, analystScope(), '8', undefined, at(1)),
    ).rejects.toThrow(/No active pilot/iu);
    await expect(invitePilotDevice(file, analystScope(), now)).rejects.toThrow(
      /Only workspace owners/iu,
    );
    await expect(
      approvePilot(
        file,
        analystScope(),
        repo,
        proposal,
        reviewed.approval,
        now,
      ),
    ).rejects.toThrow(/Only workspace owners/iu);
    await expect(
      reviewPilot(
        file,
        ownerScope(),
        repo,
        { ...proposal, participant: 'ungranted' },
        now,
      ),
    ).rejects.toThrow(/explicit grant/iu);
    await expect(
      approvePilot(
        file,
        ownerScope(),
        repo,
        { ...proposal, dataClass: 'sanitized' },
        reviewed.approval,
        now,
      ),
    ).rejects.toThrow(/Approval differs/iu);
    await expect(
      approvePilot(
        file,
        ownerScope(),
        repo,
        { ...proposal, durationMinutes: 60 },
        reviewed.approval,
        now,
      ),
    ).rejects.toThrow(/Approval differs/iu);
    await approvePilot(
      file,
      ownerScope(),
      repo,
      proposal,
      reviewed.approval,
      now,
    );
    await expect(
      invitePilotDevice(file, { ...ownerScope(), project: 'other' }, now),
    ).rejects.toThrow(/No active pilot/iu);
    await expect(
      meshInvite(file, workspace, 'other', proposal.device, now),
    ).rejects.toThrow(/reserved for another project/iu);
  });

  it('requires pairing and the named participant and records only workflow metadata', async () => {
    await approve();
    await expect(
      runPilot(file, analystScope(), '8', undefined, at(1)),
    ).rejects.toThrow(/Pair the approved/iu);
    const credential = await pair();
    const job = await meshQueue(
      file,
      workspace,
      project,
      proposal.device,
      now + 3,
    );
    const claim = await meshClaim(file, credential, now + 4);
    expect(claim?.id).toBe(job.id);
    await meshResult(
      file,
      credential,
      job.id,
      claim!.lease,
      { complete: true, fileCount: 1, warningCount: 0, technologies: [] },
      now + 5,
    );
    await expect(
      runPilot(
        file,
        { ...analystScope(), token: viewer },
        '8',
        undefined,
        at(6),
      ),
    ).rejects.toThrow(/approved pilot participant/iu);
    await expect(
      runPilot(
        file,
        { ...analystScope(), project: 'other' },
        '8',
        undefined,
        at(6),
      ),
    ).rejects.toThrow(/Project is unavailable/iu);
    for (const [quantity, status] of [
      ['7', 'low'],
      ['8', 'low'],
      ['9', 'normal'],
    ]) {
      await expect(
        runPilot(file, analystScope(), quantity!, undefined, at(6)),
      ).resolves.toMatchObject({ threshold: 8, status, readOnly: true });
    }
    await expect(
      runPilot(file, analystScope(), 'eight', undefined, at(6)),
    ).rejects.toThrow(/stock quantity/iu);
    expect(
      await readFile(path.join(repo, 'inventory-settings.json'), 'utf8'),
    ).toBe(fixtureSettings);
    const report = await pilotStatus(file, ownerScope(), now + 7);
    expect(report).toMatchObject({
      events: expect.arrayContaining([
        { actor: 'analyst', event: 'workflow-completed', createdAt: now + 6 },
      ]),
    });
    expect(JSON.stringify(report)).not.toMatch(
      /quantity|threshold|inventory project|credential/iu,
    );
  });

  it('rejects a previously bound device, an overlapping pilot, and replaced repository roots', async () => {
    await meshInvite(file, workspace, 'other', 'already-owned', now);
    await expect(
      reviewPilot(
        file,
        ownerScope(),
        repo,
        { ...proposal, device: 'already-owned' },
        now,
      ),
    ).rejects.toThrow(/reserved only/iu);
    await approve();
    await pair();
    await setIdentityProjectGrant(file, workspace, 'other', 'analyst', true);
    await expect(
      reviewPilot(
        file,
        { ...ownerScope(), project: 'other' },
        repo,
        { ...proposal, device: 'other-device' },
        now,
      ),
    ).rejects.toThrow(/overlaps/iu);
    await rename(repo, repo + '-old');
    await mkdir(repo);
    await expect(
      runPilot(file, analystScope(), '8', undefined, at(6)),
    ).rejects.toThrow(/repository changed/iu);
  });

  it('stops expired, revoked and ungranted users and device results', async () => {
    const approval = await approve();
    const credential = await pair();
    const job = await meshQueue(
      file,
      workspace,
      project,
      proposal.device,
      now + 3,
    );
    const claim = await meshClaim(file, credential, now + 4);
    const expired = approval.expiresAt;
    await expect(meshClaim(file, credential, expired)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      runPilot(file, analystScope(), '8', undefined, () => expired),
    ).rejects.toThrow(/No active pilot/iu);
    await expect(
      invitePilotDevice(file, ownerScope(), expired),
    ).rejects.toThrow(/No active pilot/iu);
    await expect(
      meshResult(file, credential, job.id, claim!.lease, null, expired),
    ).rejects.toMatchObject({ status: 403 });
    await setIdentityProjectGrant(file, workspace, project, 'analyst', false);
    await expect(
      runPilot(file, analystScope(), '8', undefined, at(5)),
    ).rejects.toThrow(/Project is unavailable/iu);
    await expect(meshClaim(file, credential, now + 5)).rejects.toMatchObject({
      status: 403,
    });
    await revokePilot(file, ownerScope(), expired);
    await expect(meshStatus(file, job.id, expired)).resolves.toMatchObject({
      state: 'cancelled',
    });
    await expect(
      meshClaim(file, credential, expired + 1),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('restores without active approvals or credentials and requires a fresh owner approval', async () => {
    await withIdentityDatabase(file, false, (db) =>
      db.exec(
        'DROP TABLE pilot_events; DROP TABLE private_pilots; PRAGMA user_version = 7;',
      ),
    );
    await expect(initIdentityDatabase(file)).resolves.toEqual({
      previous: 7,
      version: 8,
    });
    const original = await reviewPilot(file, ownerScope(), repo, proposal, now);
    await approvePilot(
      file,
      ownerScope(),
      repo,
      proposal,
      original.approval,
      now,
    );
    const credential = await pair();
    const restored = path.join(folder, 'restored.sqlite');
    await copyIdentityDatabase(file, restored, true);
    await expect(pilotStatus(restored, ownerScope(), now)).rejects.toThrow(
      /identity token/iu,
    );
    await expect(
      meshClaim(restored, credential, now + 3),
    ).rejects.toMatchObject({ status: 403 });
    const replacement = (await issueIdentityToken(restored, 'owner')).token;
    const restoredScope = { ...ownerScope(), token: replacement };
    await expect(
      pilotStatus(restored, restoredScope, now),
    ).resolves.toMatchObject({
      state: 'disabled',
      events: expect.arrayContaining([
        expect.objectContaining({ event: 'restore-disabled' }),
      ]),
    });
    await expect(
      approvePilot(
        restored,
        restoredScope,
        repo,
        proposal,
        original.approval,
        now + 5,
      ),
    ).rejects.toThrow(/Approval differs/iu);
    const fresh = await reviewPilot(
      restored,
      restoredScope,
      repo,
      proposal,
      now + 5,
    );
    await approvePilot(
      restored,
      restoredScope,
      repo,
      proposal,
      fresh.approval,
      now + 5,
    );
    const restoredInvitation = await invitePilotDevice(
      restored,
      restoredScope,
      now + 6,
    );
    expect(restoredInvitation.device).toBe(proposal.device);
    await expect(
      meshClaim(restored, credential, now + 7),
    ).rejects.toMatchObject({ status: 403 });
    await meshPair(restored, restoredInvitation.code, now + 8);
    const restoredAnalyst = (await issueIdentityToken(restored, 'analyst'))
      .token;
    await expect(
      runPilot(
        restored,
        { ...analystScope(), token: restoredAnalyst },
        '8',
        undefined,
        at(9),
      ),
    ).resolves.toMatchObject({ threshold: 8, status: 'low' });
  });
});
