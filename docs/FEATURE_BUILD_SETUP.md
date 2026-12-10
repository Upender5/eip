# Stage 16 inventory feature walkthrough

The initial project uses Node.js and Git. A small stock rule classifies stock
at or below the configured threshold as `low` and stock above it as `normal`.
Use a disposable repository. EIP changes one tracked settings file and runs
its built-in checks. The repository has no scripts or dependencies to run.
The browser and CLI use the same approval and rollback workflow. Build access
in the browser is opt-in for each project and requires a workspace owner.

## Browser check in VS Code

Start with [step 1](#1-prepare-the-test-project) below to build EIP and create
the disposable Git fixture. In the same VS Code terminal, create a separate
local controller database, project binding, and audit directory. This demo
creates a fresh schema 6 database. Before upgrading an existing database with
`identity init`, back it up to a private file.

```powershell
$db = Join-Path $base 'controller.sqlite'
$bindings = Join-Path $base 'chat-bindings.json'
$auditDir = Join-Path $base 'audit'
New-Item -ItemType Directory -Path $auditDir | Out-Null
node dist/cli.js identity --db $db init
node dist/cli.js identity --db $db user-add alice 'Alice'
node dist/cli.js identity --db $db workspace-add alpha alice 'Alpha'
node dist/cli.js identity --db $db project-add alpha inventory 'Inventory'
$binding = @{ workspace = 'alpha'; project = 'inventory'; root = $repo; inventoryBuild = $true }
[IO.File]::WriteAllText($bindings, (ConvertTo-Json -InputObject @($binding)))
$owner = (node dist/cli.js identity --db $db token-issue alice | ConvertFrom-Json).token
$owner
node dist/cli.js chat serve --db $db --bindings $bindings --build-audit $auditDir
```

1. Open [local project chat](http://127.0.0.1:4180/), sign in with the owner
   token, select **Inventory**, and click **New conversation**.
2. Type `Set low stock threshold to 8` and choose **Tools → Preview build**. Confirm the
   Git revision, the change from `5` to `8`, and three passing checks for
   quantities `7`, `8`, and `9`. The settings file still contains `5`.
3. Tick the approval checkbox and click **Approve and apply**. Expect
   **Change verified**. In another terminal, inspect the settings file in
   the disposable repo and confirm it now contains `8`.
4. Click **Preview rollback**. The reverse diff should show `8` changing to
   `5`. The settings file still contains `8`. Tick the new approval checkbox
   and click **Approve rollback**. Expect **Rollback verified**, the settings
   file restored to `5`, and `git -C <disposable-repo> status --short` empty.
5. Reload the browser, sign in again, and reopen the conversation. The plans
   and receipts should still display. Check the two `.jsonl` audit files in
   `$auditDir`.

### Browser denial checks

- Enter `Set low stock threshold to 0` and choose **Tools → Preview build**. Expect a
  validation message and unchanged settings.
- Preview a valid change but leave the review checkbox clear. The approval
  button stays disabled. To test a stale plan, preview first, make an empty
  commit on the disposable branch from another terminal, then approve. Expect
  revision rejection and unchanged settings. The same check applies if you
  edit the reviewed file after preview or before applying a rollback.
- Remove `inventoryBuild` from the binding and restart the server. The project
  still supports read-only chat and the build button is hidden. A project
  viewer also gets read-only chat. The API tests exercise viewer denial,
  wrong-project and wrong-conversation requests, cross-origin requests, bad
  digests, and duplicate approval.

The inventory workflow uses a local rule and runs without Ollama. Keep the
SQLite database and audit directory private. If the server stops mid-approval
and the card still says the apply started, check its audit file and the target
repository before trying a new plan. EIP does not automatically replay a write.

## CLI check

## 1. Prepare the test project

These commands build EIP and create a separate Git repository in your temp
directory. Each command that changes Git state operates on the new directory.

```powershell
Set-Location -LiteralPath 'E:\eip-workspace\eip'
npm.cmd run build
$base = Join-Path $env:TEMP ('eip-inventory-' + [guid]::NewGuid())
$repo = Join-Path $base 'inventory'
New-Item -ItemType Directory -Path $repo -Force | Out-Null
$config = Join-Path $repo 'inventory-settings.json'
[IO.File]::WriteAllText($config, ('{' + "`n" + '  "lowStockThreshold": 5' + "`n}" + "`n"))
git -C $repo init -b feat/inventory
git -C $repo -c core.autocrlf=false add inventory-settings.json
git -C $repo -c user.name='EIP Demo' -c user.email='eip@example.invalid' -c commit.gpgsign=false commit -m 'Set initial stock threshold'
node dist/cli.js build stock 8 --repo $repo
```

Expect threshold `5` and status `normal` for quantity `8`.

## 2. Review and approve the feature

The plan includes requirements, a Git revision, a diff and a review finding
pointing to line 2. It runs checks below, at, and above the proposed threshold.
Inspect these results before submitting both approval digests.

```powershell
$planPath = Join-Path $base 'feature-plan.json'
$preview = node dist/cli.js build plan 'Set low stock threshold to 8' --repo $repo
[IO.File]::WriteAllText($planPath, $preview)
$plan = $preview | ConvertFrom-Json
$plan.diff
$plan.findings
$plan.acceptance
$audit = Join-Path $base 'feature-audit.jsonl'
node dist/cli.js build apply --repo $repo --plan $planPath --approve $plan.approval --approve-risk $plan.riskApproval --audit $audit
node dist/cli.js build stock 8 --repo $repo
node dist/cli.js build stock 9 --repo $repo
git -C $repo diff -- inventory-settings.json
```

Expect the receipt to include `verified` and all three acceptance checks.
At quantity `8` the status is now `low`. At quantity `9` it is `normal`.

## 3. Restore the earlier behavior

Review the inverse diff and approve its own digests. Keep plan and audit files
outside the test repository. Use a fresh audit filename for each attempt.

```powershell
$rollbackPath = Join-Path $base 'rollback-plan.json'
$inverse = node dist/cli.js build rollback --repo $repo --plan $planPath
[IO.File]::WriteAllText($rollbackPath, $inverse)
$rollback = $inverse | ConvertFrom-Json
$rollback.diff
$rollbackAudit = Join-Path $base 'rollback-audit.jsonl'
node dist/cli.js build apply --repo $repo --plan $rollbackPath --approve $rollback.approval --approve-risk $rollback.riskApproval --audit $rollbackAudit
node dist/cli.js build stock 8 --repo $repo
git -C $repo status --short
```

Expect the original threshold, status `normal`, and an empty Git status.
Repeat the feature plan and try an incorrect digest. Apply must exit `1` and
leave the file unchanged. To check stale approval, save a new preview, advance
the disposable branch with an empty commit, then attempt the old approval.
The old revision must be rejected. Create a fresh plan to continue.

```powershell
npm.cmd test -- tests/core/inventory-build.test.ts
npm.cmd run check
```
