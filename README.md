# EIP

Engineering Intelligence Platform.

EIP is a software engineering agent intended to help analyze, plan, implement, test, review, and maintain software projects.

## Current Status

Version: 0.1.0

The CLI supports repository inspection, local Ollama prompts, approved file
changes, local quality checks, engineering knowledge, GitHub commands,
local orchestration and a local dashboard. Engineering knowledge and GitHub acceptance criteria are recorded in
[ADR 0006](docs/decisions/0006-engineering-knowledge-and-github.md).

See the [project handoff](docs/PROJECT_HANDOFF.md) for the current baseline
and the original audit records.

## Stage 20 industry workflow and private pilot

Run the synthetic inventory rehearsal to verify scoped owner approval, a
paired worker, a read-only industry workflow, restore, and revocation. Follow
the [private pilot walkthrough](docs/PRIVATE_PILOT_SETUP.md) for local checks
and the owner sign-off needed for a real pilot.

## Stage 19 dashboard maintenance and modernization

The dashboard validates configuration paths at startup and accepts both
dashboard JSON versions. Use `dashboard migrate` to convert a copy between
versions and keep the original available for rollback. See the
[Windows migration walkthrough](docs/DASHBOARD_MODERNIZATION.md).

## Stage 18 local skills and plugins

Inspect a versioned skill, review a plugin's requested capabilities, and
approve a specific version for one project. The initial plugin provides
read-only repository summaries. Follow the
[Windows skills and plugins walkthrough](docs/EXTENSIONS_SETUP.md).

## Stage 17 system design and architecture

Use `design inspect` to review goals, trust boundaries, interfaces, storage,
and architecture decisions. Use `design review` to verify one requirement
against a reviewed Stage 16 plan and its current Git snapshot. Follow the
[Windows system design walkthrough](docs/SYSTEM_DESIGN_SETUP.md).

## Stage 16 approved feature build

Preview and review a small inventory feature from the browser chat or CLI.
The workflow binds the diff to a Git revision, checks boundary behavior,
requires exact approval, and can preview a rollback. Follow the
[disposable Windows walkthrough](docs/FEATURE_BUILD_SETUP.md).

## Stage 15 two-device mesh

Pair a worker with the local controller and queue a read-only repository scan.
The controller receives aggregate evidence. The worker keeps source, filenames,
and repository paths local. Start with the [Windows mesh walkthrough](docs/MESH_SETUP.md).

## Stage 14 project chat

Use the left rail to show or hide conversations or start a new one. Open
**Evidence** when you need repository details and **Tools** for repository
actions. Press Enter to send or Shift+Enter to add a line break.

Run the browser chat with an existing Stage 12 demo project or create one
using the instructions below. The current database schema version is `8`.
Back up an older database before upgrading it with `identity init`.
For the first check, bind a disposable repository and use synthetic
messages. The local database intentionally saves chat history.

```powershell
Set-Location -LiteralPath 'E:\eip-workspace\eip'
npm.cmd run build
$repo = Join-Path $folder 'chat-demo'
New-Item -ItemType Directory -Path $repo -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $repo 'package.json'), '{}')
[IO.File]::WriteAllText((Join-Path $repo 'index.ts'), 'export const ready = true;')
$bindings = Join-Path $folder 'chat-bindings.json'
$binding = @{ workspace = 'alpha'; project = 'inventory'; root = $repo }
[IO.File]::WriteAllText($bindings, (ConvertTo-Json -InputObject @($binding)))
$credential = node dist/cli.js identity --db $db token-issue bob | ConvertFrom-Json
$credential.token
node dist/cli.js chat serve --db $db --bindings $bindings
```

Open [the local chat](http://127.0.0.1:4180), sign in with the temporary
token, select `alpha / Inventory` and create a conversation. Use
**Tools → Analyze repository** to check the file count and Node.js manifest
evidence even when Ollama is offline. With Ollama running and
`qwen3.5:2b` installed, type **Reply with exactly EIP_OK** and choose
**Send**. You can stop a pending reply. Restart the chat server, sign
in with the same token, and reopen the conversation to verify persistence.

Each controller binds to loopback. Chat uses the Stage 13 token budget
and shows finished token usage. A dropped connection cancels work. After
an abrupt server shutdown, a running turn becomes interrupted after its
two-minute lease. The Stage 10 dashboard remains available through
`dashboard serve`. Run `npm.cmd test -- tests/core/chat.test.ts` for the
HTTP, migration, failure and recovery cases.
See [ADR 0012](docs/decisions/0012-project-chat.md) for the data boundary.

## Stage 13 context and usage controls

Use the governed `usage` commands when project access and token budgets
should apply. Complete the disposable Stage 12 setup below to create
`$db`, `alpha/inventory`, and Bob's project grant. Upgrade an older
database with `identity init` after taking a backup. The current schema
version is `8`.

```powershell
npm.cmd run build
node dist/cli.js usage --db $db profile
$priorToken = $env:EIP_IDENTITY_TOKEN
try {
  $env:EIP_IDENTITY_TOKEN = (node dist/cli.js identity --db $db token-issue bob | ConvertFrom-Json).token
  node dist/cli.js usage --db $db preview alpha inventory 'Reply with exactly EIP_OK' --context-tokens 400 --max-tokens 16 --evidence 'Disposable inventory demo'
  node dist/cli.js usage --db $db ask alpha inventory 'Reply with exactly EIP_OK' --max-tokens 16
  node dist/cli.js usage --db $db report alpha inventory
} finally {
  $env:EIP_IDENTITY_TOKEN = $priorToken
}
```

The preview runs without Ollama and shows the estimated input, reserved
reply space, evidence positions and available budget. The `ask` command
needs Ollama with the verified local model running. Its JSON receipt
includes measured tokens, the selected profile revision and model digest.
The report shows remaining quota, UTC reset time and your recent runs in
the selected project. Prompts, replies and evidence are not stored in the
usage database. Shell command history may record arguments, so use
synthetic text for this walkthrough.

Each request first reserves 2,048 tokens, the verified provider context.
Successful calls settle at measured usage. Interrupted calls with unknown
usage keep the reserve. A request that cannot fit its required input or
cannot obtain a reservation exits `1` before generation. To test denial
without consuming any model tokens, set a deliberately low workspace
cap on the disposable database and try `preview` or `ask` again.

```powershell
node dist/cli.js usage --db $db limits alpha --workspace-tokens 1000 --project-tokens 16384 --user-tokens 8192 --model-tokens 32768 --concurrent 2
npm.cmd test -- tests/core/generation-usage.test.ts
```

See [ADR 0011](docs/decisions/0011-context-and-usage-controls.md) for
default limits, recovery behavior and the distinction between governed
project requests and the standalone local operator commands.

## Stage 12 local database and identity

Build the CLI, then create a disposable SQLite database in your temp
directory. This example uses two workspaces with the same project ID to
check that access stays scoped to the assigned workspace.

```powershell
Set-Location -LiteralPath 'E:\eip-workspace\eip'
npm.cmd run check
$folder = Join-Path $env:TEMP ('eip-identity-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $folder | Out-Null
$db = Join-Path $folder 'controller.sqlite'
node dist/cli.js identity --db $db init
node dist/cli.js identity --db $db status
node dist/cli.js identity --db $db user-add alice 'Alice'
node dist/cli.js identity --db $db user-add bob 'Bob'
node dist/cli.js identity --db $db user-add carol 'Carol'
node dist/cli.js identity --db $db workspace-add alpha alice 'Alpha'
node dist/cli.js identity --db $db workspace-add beta carol 'Beta'
node dist/cli.js identity --db $db member-add alpha bob
node dist/cli.js identity --db $db project-add alpha inventory 'Inventory'
node dist/cli.js identity --db $db project-add beta inventory 'Private inventory'
node dist/cli.js identity --db $db project-grant alpha inventory bob
```

Expect schema version `8` and integrity `ok`. Capture a temporary
test token without printing it. The second lookup below must exit
`1` with `Project is unavailable`.

```powershell
$priorToken = $env:EIP_IDENTITY_TOKEN
try {
  $env:EIP_IDENTITY_TOKEN = (node dist/cli.js identity --db $db token-issue bob | ConvertFrom-Json).token
  node dist/cli.js identity --db $db projects
  node dist/cli.js identity --db $db project alpha inventory
  node dist/cli.js identity --db $db project beta inventory
  $LASTEXITCODE

  $backup = Join-Path $folder 'backup.sqlite'
  $restored = Join-Path $folder 'restored.sqlite'
  node dist/cli.js identity --db $db backup $backup
  node dist/cli.js identity --db $backup restore $restored
  node dist/cli.js identity --db $restored projects
  $LASTEXITCODE
  $env:EIP_IDENTITY_TOKEN = (node dist/cli.js identity --db $restored token-issue bob | ConvertFrom-Json).token
  node dist/cli.js identity --db $restored projects
} finally {
  $env:EIP_IDENTITY_TOKEN = $priorToken
}
```

The restored database should reject the old token with exit `1`. A newly
issued token should list only the original `alpha/inventory` grant.
Restore requires a new destination, and database administration is through
the local OS operator. For real data, use an access-controlled directory
outside Git. Back up before running `identity init` on an older EIP schema.
Inspect that copy before switching to it. To repeat the migration, denial,
and recovery tests on synthetic data, run
`npm.cmd test -- tests/core/identity.test.ts`. Node.js 24 may print an
experimental SQLite notice to stderr. See
[ADR 0010](docs/decisions/0010-local-database-and-identity.md) for the
roles and storage boundary.

## Stage 11 controlled validation

Run the EIP checks and then validate the compiled application against a
temporary Git repository. The validator creates and removes its own
fixture and uses no remote repository.

```powershell
Set-Location -LiteralPath 'E:\eip-workspace\eip'
npm.cmd run check
node scripts/validate-controlled.mjs
```

To include a real model draft, keep Ollama running with the verified
`qwen3.5:2b` model installed and use the following command after building.
The model sees only the disposable greeting file and its change request.
The script checks the draft and applies a separate fixed fixture edit.

```powershell
node scripts/validate-controlled.mjs --with-model
```

Expect `PASS S11-1` through `PASS S11-9`, with a separate model result
when requested. The isolated product tests must fail for the wrong
greeting, pass after the approved change, and pass for the restored
behavior after rollback. The final readiness gate for an important
repository requires its owner's scope decision. See
[ADR 0009](docs/decisions/0009-controlled-validation.md) for the test
matrix, limitations and readiness review.

## Stage 10 local dashboard

Build EIP and create a temporary project to try the dashboard without
exposing a real repository. Run these commands in VS Code PowerShell.

```powershell
Set-Location -LiteralPath 'E:\eip-workspace\eip'
npm.cmd run build
$demo = Join-Path $env:TEMP ('eip-dashboard-' + [guid]::NewGuid())
$repo = Join-Path $demo 'project'
$state = Join-Path $demo 'state'
New-Item -ItemType Directory -Path $repo,$state -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $repo 'package.json'), '{}')
[IO.File]::WriteAllText((Join-Path $repo 'index.ts'), 'export const ready = true;')
$workflow = Join-Path $state 'run.json'
node dist/cli.js orchestrate start 'Review the demo workspace' --repo $repo --state $workflow
$requirements = Join-Path $state 'requirements.json'
$form = node dist/cli.js knowledge questionnaire | ConvertFrom-Json
$form.objective = 'Choose a CLI runtime'
$form.category = 'programming-language-runtime'
$form.candidates = @('nodejs','go')
$form.asOf = '2026-12-04'
$form.versions = @{ nodejs = '24' }
[IO.File]::WriteAllText($requirements, ($form | ConvertTo-Json -Depth 8))
$credential = node dist/cli.js dashboard token | ConvertFrom-Json
$config = @{
  version = 1
  projects = @(@{ id = 'demo'; name = 'Demo project'; root = $repo; workflow = $workflow; requirements = $requirements })
  users = @(@{ id = 'local-reviewer'; role = 'reviewer'; projects = @('demo'); tokenHash = $credential.tokenHash })
}
$configPath = Join-Path $state 'dashboard.json'
[IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 8))
node dist/cli.js dashboard users --config $configPath
$credential.token
node dist/cli.js dashboard serve --config $configPath
```

Open [the local dashboard](http://127.0.0.1:4170/) and paste the token
into the sign-in form. Expect repository evidence for Node.js, five
workflow tasks awaiting review, and a comparison with source links.
Stop the server with Ctrl+C. Keep real credentials out of shell logs,
source control and screenshots.

To add a user, generate a new token and add its digest, identifier, role
and explicit project IDs to the config. A `viewer` can inspect repository
analysis. A `reviewer` can also read saved workflow and recommendation
reports. Restart to apply edits. Remove the user's config entry or rotate
the token and restart to revoke access.

### Docker deployment

Stop the native dashboard first to free its port. For the same fixture,
write a container-specific config using the Linux mount paths. This
example enables analysis and recommendations. Workflow states must be
generated in the same filesystem runtime that serves them.

```powershell
$env:EIP_PROJECT_PATH = $repo
$dockerState = Join-Path $demo 'docker-state'
New-Item -ItemType Directory -Path $dockerState | Out-Null
Copy-Item -LiteralPath $requirements -Destination (Join-Path $dockerState 'requirements.json')
$config.projects = @(@{
  id = 'demo'; name = 'Demo project'; root = '/workspace/project'; requirements = '/state/requirements.json'
})
[IO.File]::WriteAllText((Join-Path $dockerState 'dashboard.json'), ($config | ConvertTo-Json -Depth 8))
$env:EIP_DASHBOARD_STATE = $dockerState
docker compose config --quiet
docker compose up --build --detach --wait
Invoke-RestMethod 'http://127.0.0.1:4170/healthz'
docker compose ps
docker compose down
```

Expect `status: ok` while the service is running. On Linux, ensure the
container's Node user can read the two mounts without opening access to
unrelated host users. Check `docker compose logs eip` if startup fails.
See [ADR 0008](docs/decisions/0008-local-platform.md) for deployment
limits, credential handling, rollback and the optional AWS evaluation.

## Stage 9 local orchestration

The workflow manager passes a single objective through repository
research, product requirements, architecture, a development handoff and
static QA. Each worker receives only the outputs of its prerequisites.
The manager stops for a human decision and saves each transition.

Try the full flow from the VS Code PowerShell terminal. This example
creates a temporary project and a separate state file.

```powershell
Set-Location -LiteralPath 'E:\eip-workspace\eip'
npm.cmd run check
$demo = Join-Path $env:TEMP ('eip-orchestration-' + [guid]::NewGuid())
$repo = Join-Path $demo 'project'
$state = Join-Path $demo 'run.json'
New-Item -ItemType Directory -Path $repo -Force | Out-Null
Set-Content -LiteralPath (Join-Path $repo 'index.ts') -Value 'export const greeting = "hello";' -Encoding UTF8
node dist/cli.js orchestrate start 'Prepare a review for improving the greeting' --repo $repo --state $state
$run = node dist/cli.js orchestrate status --repo $repo --state $state | ConvertFrom-Json
$run.status
$run.tasks | Select-Object id, state, attempts, durationMs
$run.tasks.output | Format-List
```

Expect `awaiting-approval` and five `succeeded` tasks. After reviewing
the report, try a bad digest. Expect exit code 1 and the same saved status.

```powershell
node dist/cli.js orchestrate approve --repo $repo --state $state --digest wrong
$LASTEXITCODE
node dist/cli.js orchestrate approve --repo $repo --state $state --digest $run.approval
```

The last command records `approved`. Use `reject` in place of `approve`
to record a rejection on a run awaiting a decision. Either decision is
final for that run. A new run needs a new state file.

An incomplete inspection or a static finding sets `needsAttention` in
the report. A worker failure sets the task to `failed` and prevents its
dependents from running. Use `orchestrate resume --repo $repo --state $state`
after addressing the cause. Each task gets up to three attempts and a
30-second cooperative deadline per attempt. Resume keeps completed task
outputs as historical observations, so start a fresh run after material
repository changes. Ctrl+C saves the active attempt as cancelled when the
process can shut down normally. If a forced termination leaves an empty
`run.json.lock` directory, confirm no EIP process is using the run before
removing that directory and resuming.

The report approval acknowledges the saved report. Source changes require
the separate `workflow plan` and `workflow apply` commands. Run any project
tests yourself. Keep run files in a user-controlled directory outside
the selected repository because they can contain private objectives.
See [ADR 0007](docs/decisions/0007-local-orchestration.md) for the eight
acceptance cases and the operating boundary.

To try the development handoff, use the same fixture to change a text
file through the existing workflow. Review the exact preview before
running the apply command.

```powershell
Set-Content -LiteralPath (Join-Path $repo 'note.md') -Value 'Before' -Encoding UTF8
$planFile = Join-Path $demo 'change.json'
$draft = node dist/cli.js workflow plan 'Update the greeting note' --repo $repo --file note.md --text 'After'
[IO.File]::WriteAllText($planFile, ($draft -join "`n"))
$plan = $draft | ConvertFrom-Json
$plan
```

The file plan is saved as UTF-8 without a BOM for Windows PowerShell
and PowerShell 7.

```powershell
node dist/cli.js workflow apply --repo $repo --plan $planFile --approve $plan.approval
Get-Content -LiteralPath (Join-Path $repo 'note.md')
$afterState = Join-Path $demo 'after.json'
node dist/cli.js orchestrate start 'Review the project after updating the greeting note' --repo $repo --state $afterState
```

Expect `After` and a fresh report awaiting review. Its digest belongs
to the new run. Inspect that report before recording a decision.

## Stage 8 GitHub inspection

Build once with `npm.cmd run build`. Supply `GITHUB_TOKEN` through the
local process environment. For an existing signed-in GitHub CLI session,
the following PowerShell example uses its credential for read-only calls
and restores the previous environment value afterward. Run it from the EIP
checkout. Do not print the variable or paste its contents into an issue.

```powershell
$previousToken = $env:GITHUB_TOKEN
try {
  if (!$env:GITHUB_TOKEN) {
    $env:GITHUB_TOKEN = gh auth token --hostname github.com
    if ($LASTEXITCODE -ne 0) { throw 'GitHub CLI authentication is unavailable.' }
  }
  node dist/cli.js github auth
  node dist/cli.js github repo Upender5/eip
  node dist/cli.js github branches Upender5/eip --limit 5
  node dist/cli.js github branch Upender5/eip main
  node dist/cli.js github issues Upender5/eip --limit 5
  node dist/cli.js github pulls Upender5/eip --limit 5
} finally {
  $env:GITHUB_TOKEN = $previousToken
}
```

Check the repository name, visibility and default branch in the JSON
response. Issue and pull request lists can be empty. Inspect `truncated`
before treating the list as complete. For a dedicated token, select the
intended repositories and grant only the read permissions each command
needs. Creating a branch additionally requires Contents write access.

To preview a branch, run `node dist/cli.js github plan-branch OWNER/REPO NAME COMMIT_SHA`
with a full commit SHA. Review the destination, ref and SHA. The preview
returns a digest that binds the approval to that exact request.

## Try a local engineering decision

This PowerShell walkthrough uses a new temporary project and the bundled
research snapshot. The dated example is reproducible offline.

```powershell
Set-Location -LiteralPath 'E:\eip-workspace\eip'
npm.cmd run build
node dist/cli.js catalog list --kind pattern
node dist/cli.js catalog show nodejs --release-line 24 --as-of 2026-12-04 --json

$demo = Join-Path $env:TEMP ('eip-stage8-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $demo | Out-Null
node dist/cli.js knowledge remember 'The team needs an offline runtime.' --source 'Planning meeting' --repo $demo
node dist/cli.js knowledge recall 'offline runtime' --repo $demo --limit 1

$form = node dist/cli.js knowledge questionnaire | ConvertFrom-Json
$form.objective = 'Choose a runtime for an offline CLI'
$form.category = 'programming-language-runtime'
$form.candidates = @('nodejs','go')
$form.asOf = '2026-12-04'
$form.versions = @{ nodejs = '24' }
$form.constraints = @('Works without a network connection')
$form.memoryQuery = 'offline runtime'
$requirements = Join-Path $demo 'requirements.json'
$form | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $requirements -Encoding UTF8
node dist/cli.js knowledge recommend --repo $demo --requirements $requirements
node dist/cli.js knowledge document --repo $demo --requirements $requirements
```

Expect an attributed note in the recall output. The comparison reports
release-line evidence for Node.js 24 and insufficient lifecycle evidence
for Go. Each candidate carries its research source and the constraints
awaiting human confirmation. The last command writes Markdown to stdout.

Project notes persist outside the checkout under the current OS user's
state directory. Retrieval matches words in notes and source labels and
breaks score ties by content digest. Each project supports 1,000 records
and each query returns up to 20 results. OS access controls govern the local
store. A note entered as a command argument may also appear in terminal
history. Keep secrets out of notes and review generated documents before
sharing them.

## Long-Term Vision

EIP will eventually provide:

1. Repository understanding
2. Architecture analysis
3. Task planning
4. Code generation and modification
5. Automated testing
6. Error diagnosis and repair
7. Security review
8. Git and GitHub integration
9. Project memory
10. Multi-agent workflows
11. Deployment assistance
12. Human approval controls

## Development Principle

AI-generated changes must be reviewable, testable, reversible, and explainable.

## Technology Direction

Initial implementation:

- Node.js
- TypeScript
- Git
- GitHub
- Ollama
- Docker

Future components may include:

- LangGraph
- PostgreSQL
- pgvector
- Redis
- AWS
- additional model providers

## CLI usage

For Stage 5 acceptance cases, failure modes, and performance measurements, see
the [local model provider decision](docs/decisions/0002-local-model-provider.md).

Run the CLI from TypeScript during development, or build it first to run the
compiled entry point.

```powershell
npm.cmd run dev -- doctor
npm.cmd run build
npm.cmd start -- doctor
node dist/cli.js --help
```

The package also exposes the `eip` executable when linked with `npm link`.
Run `eip` or `eip --help` to list the commands. Run
`eip <command> --help` for its arguments and options, or `eip --version`
to print the version.

| Command                                        | Input                                                                                 | Output                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `eip doctor`                                   | Uses the current environment and working directory.                                   | Human-readable tool, model, and directory checks.                                            |
| `eip models [--json]`                          | Uses the local Ollama service on port 11434.                                          | Model names from the Ollama catalog.                                                         |
| `eip ask <prompt> --model <tag>`               | Takes one prompt and the verified local model tag.                                    | Generated text or JSON with usage.                                                           |
| `eip scan [path] [--json]`                     | Uses the selected directory or the current directory.                                 | Repository-relative files and discovery warnings.                                            |
| `eip search <query> [path] [--json]`           | Takes a nonblank literal query and an optional directory. Search is case-insensitive. | Matches with paths, one-based line and column, search counts, and warnings.                  |
| `eip detect [path] [--json]`                   | Uses the selected directory or the current directory.                                 | Manifest evidence, matching source-file indicators, and warnings.                            |
| `eip analyze [path] [--query <text>] [--json]` | Uses the selected or current directory and optionally finds a literal query.          | File inventory, structure summary, manifest evidence, optional search results, and warnings. |

Inspection paths can point to an ordinary directory. Omitted paths use the
current directory, and relative paths resolve from it. Quote paths and
queries containing spaces.
An inspection root that is a symbolic link, a Windows junction, or reached
through a linked parent exits `1`. Pass the target directory directly.
Inspection defaults to human-readable output. Doctor resolves external
tools through the local environment and uses the working and temporary
directories for its access checks.

| Exit code | Meaning                                                                                                    |
| --------- | ---------------------------------------------------------------------------------------------------------- |
| `0`       | Success, including help, version, a complete search with no matches, and optional doctor warnings.         |
| `1`       | Invalid command or input, fatal operation error, incomplete inspection, or a failed required doctor check. |
| `130`     | Repository inspection or model generation canceled with Ctrl+C.                                            |

Command and fatal inspection errors go to stderr. For JSON inspection, any
usable partial results and warnings are included in the result on stdout.

### Ask a local model

With Ollama running and the verified local `qwen3.5:2b` artifact installed:

```powershell
npm.cmd run dev -- ask "Reply with exactly EIP_OK and nothing else." --model qwen3.5:2b --json
npm.cmd run dev -- ask "Reply with exactly EIP_OK and nothing else." --model qwen3.5:2b --stream
```

The JSON command returns one result with `text`, `finishReason`, and `usage`.
Streaming writes text as it arrives and reports incomplete output on stderr.
Use `--max-tokens <count>` to set an output limit from 1 to 256 (default 128).
A cap reached normally returns `finishReason: "length"`. Generation uses a
2,048-token context, accepts up to 1,024 UTF-8 prompt bytes, and has a
90-second deadline. A cold start may take noticeably longer than a warm request.

### Ask about a repository

```powershell
npm.cmd run dev -- ask "Scan my repo and give me details" --repo . --model qwen3.5:2b --json
```

Use `--repo <path>` with a repository question. The short request “Scan my
repo and give me details” also selects the current directory when used without
`--repo`. EIP sends a bounded sample of repository metadata to the verified
local model and reports the manifest evidence and relative paths alongside
the generated summary. In JSON output, `repository.complete` describes the
scan and `repository.contextLimited` indicates that the model received a
sample. A partial scan can return an answer and exits with code 1. See the
[repository-aware prompt decision](docs/decisions/0003-repository-aware-prompts.md)
for the scope of this workflow.

### Preview and apply one file change

Use a disposable checkout when learning the workflow. Select an existing
UTF-8 text file through its repository-relative path. Provide exact
replacement text with `--text` or request a draft with
`--model qwen3.5:2b`. The model draft must fit the Stage 5 prompt and output
limits. `workflow plan` prints JSON and leaves the target untouched.

```powershell
$demo = Join-Path $env:TEMP ('eip-workflow-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $demo | Out-Null
Set-Content -LiteralPath (Join-Path $demo 'note.md') -Value 'Before' -Encoding utf8
$planPath = Join-Path $demo 'plan.json'
$draft = node dist/cli.js workflow plan 'Update the note' --repo $demo --file note.md --text 'After'
if ($LASTEXITCODE -ne 0) { throw 'Could not generate the plan' }
$draft | Set-Content -LiteralPath $planPath -Encoding utf8
$plan = $draft | ConvertFrom-Json
$plan | Select-Object before, after, approval | Format-List
```

Once you have reviewed both texts, apply the plan using the digest shown in
that preview. An intervening edit requires a fresh plan and approval.

```powershell
node dist/cli.js workflow apply --repo $demo --plan $planPath --approve $plan.approval
Get-Content -LiteralPath (Join-Path $demo 'note.md')
```

A successful receipt contains `approved`, `precondition-checked`, `applied`,
and `verified`. Verification checks the written bytes against the approved
preview. Save the JSON receipt if you need a record of the run.
See the [approved file workflow decision](docs/decisions/0004-approved-file-workflow.md)
for the trust and concurrency limits.

The automated quality gate includes CLI acceptance tests for preview, missing
approval, verified application, and stale plans. They use disposable
directories and run without Ollama. To run just those cases:

```powershell
npm.cmd test -- tests/cli/workflow-lifecycle.test.ts
```

### Review quality and security locally

```powershell
npm.cmd run build
node dist/cli.js quality .
npm.cmd run check
```

`quality` uses the installed TypeScript development dependency for syntax and
static checks on JavaScript and TypeScript. It also reviews discovered text
for selected secret patterns and checks npm lockfile metadata. Findings show
rule IDs, paths, and lines. Exit code 1 indicates findings or an incomplete
scan. Third-party project scripts are outside this review.

Known dependency advisory coverage is reported separately. Pass
`--advisories <path>` to use a reviewed local JSON array of entries with
`id`, `package`, and exact affected `version` fields. Without that snapshot,
the result reports advisory coverage as unavailable.

Git workflows bind the approval to the branch, commit, and index entry.
Select a feature branch for writes. Source and configuration edits require
both digests from the plan and a new local audit path:

```powershell
node dist/cli.js workflow apply --repo $demo --plan $planPath --approve $plan.approval --approve-risk $plan.riskApproval --audit (Join-Path $demo 'audit.jsonl')
```

The risk digest applies to source and configuration edits. A normal Markdown
or text-file plan uses the standard approval. For recovery, run
`workflow rollback --repo <path> --plan <original-plan>`. Save and review the
inverse preview, then apply it with fresh approval. An intervening edit
blocks recovery so it stays intact.

The [security boundaries decision](docs/decisions/0005-security-boundaries.md)
records the local safeguards and the release gates for account,
organization, and device-level sharing.

Doctor reports the operating system name, platform, release, and machine
architecture alongside the required tool checks. The operating system line
is informational.

### Verify diagnostics in VS Code

Open the EIP folder in VS Code and choose **Terminal > New Terminal**. In a
PowerShell terminal, run the diagnostics tests and then check your machine.

```powershell
Set-Location -LiteralPath 'E:\eip-workspace\eip'
npm.cmd test -- tests/core/diagnostics.test.ts
npm.cmd run dev -- doctor
$LASTEXITCODE
```

Node.js 24+, npm, Git, and a readable working directory are required. GitHub
CLI, Docker CLI and its local engine, Ollama and its installed local models,
and temporary directory access are optional. Warnings for optional checks
still allow exit `0`. A failed required check exits `1`.

Doctor checks Docker on the default local socket and lists models through
Ollama's loopback API. It reports missing tools, failures, and timeouts
without starting services or downloading models. Directory checks open the
directory and query access without creating files. This is an access probe,
so it does not guarantee a later write succeeds.

## Detect repository technologies

Run from the EIP workspace. Pass the target repository as the second argument,
or omit it to inspect the current directory.

```powershell
npm.cmd run dev -- detect .
npm.cmd test -- tests/core/technology-detection.test.ts
npm.cmd run build
node dist/cli.js detect .
```

`detect` reports repository-relative manifest paths for Node.js, npm, TypeScript,
Python, Rust, Go, Maven, Gradle, Docker, Docker Compose, and GitHub Actions.
For language and build manifests, it reports whether matching source
extensions are present under the manifest's directory.

Detection respects the scan ignore rules and runs without executing project code.
JSON, JSONC, and YAML manifests are checked for syntax and an object or mapping
root. The other recognized filenames provide presence signals. A clean result,
including an empty result, exits `0`. Unreadable or invalid manifests print
warnings without displaying the manifest contents. Other valid signals remain
visible, and a partial result or invalid path exits `1`.

## Analyze a repository

```powershell
npm.cmd run dev -- analyze .
npm.cmd run --silent dev -- analyze . --query createProgram --json | ConvertFrom-Json
```

`analyze` runs discovery once and uses that inventory for technology
detection and optional literal search. The JSON result includes relative
paths in `files`, file and extension counts in `structure`, and manifest
evidence in `signals`. `search` contains match locations and counts when
requested and is otherwise `null`. Each warning has a `phase` and `message`.
Entries with no extension are counted as `null`, and directory summaries
count discovered files beneath each top-level directory.

If ignore rules in a directory cannot be read or parsed, analysis omits
that directory's files and reports a discovery warning. Any warning,
search truncation, or file-budget omission sets `complete: false` and
exits `1`. Usable evidence remains on stdout.

Repository inspection checks linked paths and rejects file identity changes
it observes before or after reading. Directory listings are checked for
replacement before use. This safety review covers read-only inspection on
trusted local workspaces. A repository shared with an adversarial writer
requires OS-level isolation to enforce containment.

## Read results as JSON

Pass `--json` to `scan`, `search`, or `detect` for scripts and pipelines.
Each command writes one JSON object to stdout. Use the compiled CLI or run
the development command with npm's `--silent` flag to keep stdout parseable.

```powershell
npm.cmd run --silent dev -- scan src --json | ConvertFrom-Json
npm.cmd run --silent dev -- search collectDiagnostics src --json | ConvertFrom-Json
node dist/cli.js detect . --json | ConvertFrom-Json
```

Each result includes `root`, `complete`, and `warnings`. It also includes
`files` for scan, `matches` and search counts for search, or `signals` for
detection. A partial result keeps the usable results and warnings in the
same JSON object, sets `complete: false`, and exits `1`. Failures before a
result is available write the error to stderr and exit `1`.

## Repository inspection limits

`scan`, `search`, and `detect` share a 50,000-directory-entry discovery
budget. Discovery processes folders in deterministic order. If a directory
cannot fit in the remaining budget, it is omitted and traversal stops
opening additional directories. Results already collected remain available
with a warning and exit `1`. Ignore files have a 1 MiB read limit.

Press Ctrl+C to cancel repository inspection. The CLI stops after the
current filesystem operation, reports cancellation on stderr, and exits
`130`. The entry budget limits work independently of filesystem latency.

Default discovery exclusions include common credential filenames and the
`.aws`, `.ssh`, and `.gnupg` directories. These rules protect recognized
credential locations even if an ignore file tries to include them. Literal
search displays matches in other searchable files, so keep secrets out of
ordinary source and config files and use ignore rules for project-specific
credential locations.
