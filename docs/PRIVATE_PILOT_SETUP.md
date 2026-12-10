# Stage 20 retail inventory workflow and private pilot

## Workflow and review boundary

The inventory threshold review classifies a whole-number stock observation
as `low` at or below the configured threshold and `normal` above it. For the
synthetic template, the threshold is `8` and the agreed checks are `7 → low`,
`8 → low`, and `9 → normal`. Treat the input as stock on hand in one agreed
unit for one item. All pilot data must be synthetic or sanitized.

Use the result to check software behavior or flag observations for an inventory
owner. Reorder points can depend on forecast demand, lead time, existing supply,
and safety stock. Have an inventory specialist review those inputs, units,
exceptions, and any decision to replenish. The EIP workflow has no purchase or
production inventory actions. [Oracle Inventory reorder point planning](https://docs.oracle.com/cd/E26401_01/doc.122/e48820/T291651T292324.htm)

The controller authorizes the specific participant and device, checks expiry,
and binds the pilot to the reviewed repository. The paired worker returns an
aggregate scan. The inventory check runs in the owner's approved local working
copy. Audit records contain the actor, event, and timestamp. The operator
chooses and sanitizes the working copies and limits access using local OS
permissions. [NIST zero trust architecture](https://csrc.nist.gov/pubs/sp/800/207/final)

## 1. Install and run the disposable rehearsal

Use Node.js 24, npm, and OpenSSL in a Windows PowerShell terminal. The standard
Git for Windows distribution can provide OpenSSL at
`C:\Program Files\Git\usr\bin\openssl.exe`. You can also set
`EIP_TEST_OPENSSL` to an existing local OpenSSL executable. On a fresh checkout,
`npm ci` installs from the committed lockfile. Use `--offline` when all packages
are already cached. An existing checkout with dependencies can begin at the
quality gate.

```powershell
Set-Location -LiteralPath 'E:\eip-workspace\eip'
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run check
node scripts/rehearse-private-pilot.mjs
```

The rehearsal creates its own temporary repository, controller database,
synthetic users, TLS certificate, and worker credential. It uses loopback
HTTPS and removes the fixture afterward. Expect JSON with `approval` and
`workflow` equal to `verified`, `meshScan` equal to `completed`, and verified
restore and revocation. The rehearsal also refuses an incorrect approval,
early execution, a different participant or project, and revoked access.

```powershell
npm.cmd test -- tests/core/private-pilot.test.ts tests/core/mesh.test.ts
```

The focused cases additionally test expiry, stale and tampered scope, an
ungranted participant, an already registered device, overlapping pilot roots,
and a repository replaced after approval.

## 2. Review and approve a separate pilot yourself

Use a separate local, private controller database and approved working copy.
If upgrading an existing database, take a private backup before `identity init`
upgrades it to schema `8`. Before accepting a real proposal, document the
repository owner, named workspace and project, participant, device owner,
sanitized data class, exact permitted actions, duration, evidence retention,
and who handles rollback and revocation. Confirm the supplied configuration
matches that record. A synthetic rehearsal approval applies only to its fixture.

For a manual synthetic check, set `$repo` to a disposable directory with the
canonical `inventory-settings.json` below, and `$db` to a fresh `.sqlite` file
path in an existing private directory.

```json
{
  "lowStockThreshold": 8
}
```

```powershell
node dist/cli.js identity --db $db init
node dist/cli.js identity --db $db user-add owner 'Pilot owner'
node dist/cli.js identity --db $db user-add analyst 'Inventory analyst'
node dist/cli.js identity --db $db workspace-add retail owner 'Retail pilot'
node dist/cli.js identity --db $db project-add retail stock 'Stock fixture'
node dist/cli.js identity --db $db member-add retail analyst
node dist/cli.js identity --db $db project-grant retail stock analyst
$priorToken = $env:EIP_IDENTITY_TOKEN
$owner = (node dist/cli.js identity --db $db token-issue owner | ConvertFrom-Json).token
$analyst = (node dist/cli.js identity --db $db token-issue analyst | ConvertFrom-Json).token
$env:EIP_IDENTITY_TOKEN = $owner
$proposal = '.\docs\examples\private-inventory-pilot.json'
$review = node dist/cli.js pilot --db $db review retail stock $proposal --repo $repo | ConvertFrom-Json
$review | ConvertTo-Json -Depth 5
```

Approve only after reviewing the absolute repository path, participant, device,
duration, data boundary, and both allowed actions in the preview.

```powershell
node dist/cli.js pilot --db $db approve retail stock $proposal --repo $repo --approve $review.approval
$invite = node dist/cli.js pilot --db $db invite retail stock | ConvertFrom-Json
```

## 3. Onboard and verify the approved device

Follow the [mesh walkthrough](MESH_SETUP.md) for TLS certificate generation,
the trusted public certificate transfer, and `mesh serve`, `mesh pair`, and
`mesh work`. Reuse `$db` and the approved project instead of creating another
controller database. Use `$invite.code` in place of a separate invitation.
Bind the worker to `retail / stock` and its approved local copy. For a physical
pilot, use the controller's authorized private LAN address, restrict inbound
access to the approved worker, and keep the private key on the controller.

On the controller, queue the existing read-only scan and let the paired worker
claim it. Then run the inventory checks as the named participant.

```powershell
$job = (node dist/cli.js mesh queue retail stock pilot-worker --db $db | ConvertFrom-Json).id
# After running mesh work on the worker:
node dist/cli.js mesh status $job --db $db
$env:EIP_IDENTITY_TOKEN = $analyst
node dist/cli.js pilot --db $db run retail stock 7
node dist/cli.js pilot --db $db run retail stock 8
node dist/cli.js pilot --db $db run retail stock 9
```

Confirm the mesh result has aggregate counts or detected technology names and
the inventory checks return `low`, `low`, then `normal`. Confirm the approved
settings file still contains `8`.

## 4. Practice restore and revoke

Use two new paths in the private directory. Keep the original controller in
place while you verify the restored copy. Tokens and active pilot approvals
are cleared or disabled on the restored copy. Issue fresh tokens and review
the restored state. Fresh owner approval and device pairing are required
before resuming the restored pilot.

```powershell
$snapshot = Join-Path (Split-Path $db) 'pilot-backup.sqlite'
$restored = Join-Path (Split-Path $db) 'pilot-restored.sqlite'
node dist/cli.js identity --db $db backup $snapshot
node dist/cli.js identity --db $snapshot restore $restored
node dist/cli.js pilot --db $restored run retail stock 8
$LASTEXITCODE
$restoredOwner = (node dist/cli.js identity --db $restored token-issue owner | ConvertFrom-Json).token
$env:EIP_IDENTITY_TOKEN = $restoredOwner
node dist/cli.js pilot --db $restored status retail stock

$env:EIP_IDENTITY_TOKEN = $owner
node dist/cli.js pilot --db $db revoke retail stock
node dist/cli.js pilot --db $db status retail stock
$env:EIP_IDENTITY_TOKEN = $analyst
node dist/cli.js pilot --db $db run retail stock 8
$LASTEXITCODE
$env:EIP_IDENTITY_TOKEN = $priorToken
```

The restored pilot reports `disabled`. The original pilot denies the analyst
after revoke. Old worker credentials return HTTP 403. Stop the controller and
any worker watcher with Ctrl+C at the end. Keep real tokens, invitation codes,
private keys, and database snapshots within the approved boundary.

## 5. Record the real pilot sign-off

After the actual repository owner approves the written scope in step 2, record
who approved it and when. Have the named participant repeat installation,
pairing, the workflow, restore, and revocation on the approved hardware. Save
redacted outcomes and unresolved issues. [Stage 20 decision](decisions/0018-inventory-private-pilot.md)
