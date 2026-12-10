# Stage 16 inventory feature walkthrough

The initial project uses Node.js and Git. A small stock rule classifies stock
at or below the configured threshold as `low` and stock above it as `normal`.
Use a disposable repository. EIP changes one tracked settings file and runs
its built-in checks. The repository has no scripts or dependencies to run.
This first slice accepts the request in the CLI. The Stage 14 browser chat
does not yet submit build requests.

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
