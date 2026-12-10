# Stage 18 Windows skills and plugins walkthrough

The example skill asks EIP for an inventory summary followed by a technology
summary. A workspace owner reviews the plugin manifest and approves the exact
version for one project. Viewers with project access can use the approved
capabilities. The CLI resolves the repository from the stored project grant.
The plugin uses the existing local read-only scanner. It needs no Ollama,
network service, marketplace account, or additional package.

## 1. Prepare a fresh local fixture

Run the following in VS Code PowerShell. This example creates its own temporary
database and two disposable repositories. Before upgrading an existing local
database to the current schema, take a private backup with `identity --db <db> backup
<new-sqlite-file>` and then run `identity --db <db> init`.

```powershell
Set-Location -LiteralPath 'E:\eip-workspace\eip'
npm.cmd run build
$base = Join-Path $env:TEMP ('eip-extensions-' + [guid]::NewGuid())
$repo = Join-Path $base 'stock sample'
$otherRepo = Join-Path $base 'other project'
New-Item -ItemType Directory -Path $repo, $otherRepo -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $repo 'package.json'), '{}')
[IO.File]::WriteAllText((Join-Path $repo 'inventory.js'), 'export const inventory = [];')
[IO.File]::WriteAllText((Join-Path $otherRepo 'Cargo.toml'), '[package]')
$db = Join-Path $base 'controller.sqlite'
node dist/cli.js identity --db $db init
node dist/cli.js identity --db $db user-add alice 'Alice'
node dist/cli.js identity --db $db user-add bob 'Bob'
node dist/cli.js identity --db $db user-add carol 'Carol'
node dist/cli.js identity --db $db workspace-add alpha alice 'Alpha'
node dist/cli.js identity --db $db workspace-add beta carol 'Beta'
node dist/cli.js identity --db $db project-add alpha stock 'Stock'
node dist/cli.js identity --db $db project-add beta stock 'Different stock project'
node dist/cli.js identity --db $db member-add alpha bob
node dist/cli.js identity --db $db project-grant alpha stock bob
$previousToken = $env:EIP_IDENTITY_TOKEN
$owner = (node dist/cli.js identity --db $db token-issue alice | ConvertFrom-Json).token
$viewer = (node dist/cli.js identity --db $db token-issue bob | ConvertFrom-Json).token
$outsider = (node dist/cli.js identity --db $db token-issue carol | ConvertFrom-Json).token
$env:EIP_IDENTITY_TOKEN = $owner
$v1 = '.\docs\examples\repository-insights-v1.json'
$v2 = '.\docs\examples\repository-insights-v2.json'
$skill = '.\docs\examples\repository-overview-skill.json'
```

## 2. Review and enable the first version

Inspect the skill, then review the version that requests only an inventory
summary. Check the resolved repository and requested access before approving.

```powershell
node dist/cli.js extensions --db $db inspect-skill $skill
$first = node dist/cli.js extensions --db $db review alpha stock $v1 --repo $repo | ConvertFrom-Json
$first | ConvertTo-Json -Depth 6
node dist/cli.js extensions --db $db enable alpha stock $v1 --repo $repo --approve $first.approval
node dist/cli.js extensions --db $db run alpha stock inventory-summary
node dist/cli.js extensions --db $db run-skill alpha stock $skill
$LASTEXITCODE
```

The skill reports `grantsAccess: false`. Inventory returns two files and no
paths or source. The full skill fails with exit `1` because its technology
step is outside the active grant. EIP checks every step before scanning.

## 3. Review the expanded permissions and test project scope

```powershell
$next = node dist/cli.js extensions --db $db review alpha stock $v2 --repo $repo | ConvertFrom-Json
$next.added
node dist/cli.js extensions --db $db enable alpha stock $v2 --repo $repo --approve $first.approval
$LASTEXITCODE
node dist/cli.js extensions --db $db enable alpha stock $v2 --repo $repo --approve $next.approval

$env:EIP_IDENTITY_TOKEN = $viewer
node dist/cli.js extensions --db $db run-skill alpha stock $skill
node dist/cli.js extensions --db $db disable alpha stock
$LASTEXITCODE

$env:EIP_IDENTITY_TOKEN = $outsider
node dist/cli.js extensions --db $db run alpha stock inventory-summary
$LASTEXITCODE
node dist/cli.js extensions --db $db run beta stock inventory-summary
$LASTEXITCODE
$env:EIP_IDENTITY_TOKEN = $owner
```

Expect `technology-summary` in the additions and exit `1` for the old digest.
After the new approval, the viewer's skill succeeds and returns `Node.js`.
The viewer cannot disable the plugin. Carol gets `Project is unavailable`
for `alpha stock`. Her own `beta stock` has the same project ID and no enabled
plugin, so that run also fails. The project identifiers never select a
repository from the caller's input during a run.

## 4. Check limits, disablement, and audit

```powershell
node dist/cli.js extensions --db $db run alpha stock inventory-summary --max-entries 1001
$LASTEXITCODE
node dist/cli.js extensions --db $db run alpha stock inventory-summary --max-entries 1
node dist/cli.js extensions --db $db disable alpha stock
node dist/cli.js extensions --db $db run alpha stock inventory-summary
$LASTEXITCODE
node dist/cli.js extensions --db $db audit alpha stock
$env:EIP_IDENTITY_TOKEN = $previousToken
```

Expect exit `1` above the entry ceiling, a partial summary at the one-entry
limit, and exit `1` after disablement. Audit shows enablement, upgrade,
successful or denied calls, and disablement. To re-enable the same version,
repeat `review` and use its new digest. Restoring a database disables plugin
grants and also requires a fresh approval.

Run `npm.cmd test -- tests/core/project-extensions.test.ts` for the format,
scope, version, concurrency, restore, and in-flight revocation tests. Run
`npm.cmd run check` for the full Windows gate.

See the [Stage 18 decision](decisions/0016-local-skills-and-plugins.md) for
the controller's trust model and limits. These files describe built-in local
capabilities. Executable third-party plugins require a separate execution
boundary.
