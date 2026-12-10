# Stage 19 dashboard modernization on Windows

EIP remains on TypeScript and Node. This change applies to the engineering
reports dashboard on port 4170. Dashboard configuration v1 stores optional
report paths directly on each project. V2 groups those paths in `reports`.
Both versions use the same project IDs, user roles, credential digests, and
report contents. The maintenance fix rejects control characters in repository
and report paths during configuration validation.

## 1. Capture a v1 baseline

From VS Code PowerShell, run `npm.cmd run check` in the EIP checkout. Follow the
[Stage 10 dashboard setup](../README.md#stage-10-local-dashboard) through the
first `dashboard serve` to create `$configPath`, `$credential`, and `$state`
with a disposable v1 project. Sign in at [the dashboard](http://127.0.0.1:4170/)
and verify the project, repository analysis, workflow, and recommendation.
Stop the v1 server with Ctrl+C. Continue in the same terminal so the fixture
variables remain available.

## 2. Convert a separate copy and review it

Run these from the EIP checkout with the fixture variables available. The
migration writes a new file. Its JSON receipt shows the source and target format
versions and counts. Keep both configuration files in a private directory.

```powershell
$candidate = Join-Path $state 'dashboard-v2.json'
$baselineHash = (Get-FileHash -LiteralPath $configPath).Hash
$baselineUsers = node dist/cli.js dashboard users --config $configPath
node dist/cli.js dashboard migrate --config $configPath --output $candidate --to 2
$candidateUsers = node dist/cli.js dashboard users --config $candidate
$candidateUsers -eq $baselineUsers
(Get-FileHash -LiteralPath $configPath).Hash -eq $baselineHash
```

Expect `from` equal to `1`, `to` equal to `2`, and `True` on both comparisons.
When checking the JSON shape, inspect the project entries instead of displaying
the full file with user credential digests.

```powershell
(Get-Content -LiteralPath $candidate -Raw | ConvertFrom-Json).projects[0].reports
```

## 3. Check cutover, then reverse the migration

Serve the v2 candidate using the same terminal and port. Use the same token
and check that all four views still work.
Keep the original v1 config until you have confirmed equivalent behavior.

```powershell
node dist/cli.js dashboard serve --config $candidate
```

After stopping the v2 server, create a separate rollback file and confirm the
original user and grant output. The original v1 file also works directly as a
rollback. Older EIP builds require a v1 file.

```powershell
$rollback = Join-Path $state 'dashboard-rollback-v1.json'
node dist/cli.js dashboard migrate --config $candidate --output $rollback --to 1
(node dist/cli.js dashboard users --config $rollback) -eq $baselineUsers
node dist/cli.js dashboard serve --config $rollback
```

Expect a `2` → `1` receipt, `True`, and the same dashboard views after restart.

## 4. Check the rejected cases

- Repeat the v1-to-v2 migration with the same `$candidate` destination. Expect
  exit `1` and an unchanged candidate. Use a fresh filename for another copy.
- Put a newline in a repository or report path in a **disposable copy**. Run
  `dashboard users --config <copy>` and expect a control-character error.
- Place a flat `workflow` field on a v2 project in a disposable copy. The
  validator rejects mixed formats. Use `reports.workflow` in v2.
- Run the focused suite to verify the same authorized views and denials for
  both versions, plus malformed input, concurrent output attempts, and refusal
  of a linked output directory.

```powershell
npm.cmd test -- tests/core/dashboard.test.ts
```

Conversion requires a local filesystem that supports publishing a completed
file via a hard link, as on the verified NTFS workspace. The target directory
must already exist. The converter preserves dashboard behavior and values.
It writes normalized JSON, so formatting can differ after a round trip. Keep
the original file when byte-for-byte rollback is needed. [Decision record](decisions/0017-dashboard-config-modernization.md) · [Node filesystem API](https://nodejs.org/api/fs.html#fspromiseslinkexistingpath-newpath)
