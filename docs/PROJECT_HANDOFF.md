# EIP project handoff

## Current foundation baseline

The integrated foundation includes the Stage 1–11 implementation and the
controlled validation suite. Follow the [README](../README.md) for current
commands. The [Stage 11 decision and results](decisions/0009-controlled-validation.md)
record the disposable validation and the remaining owner approval required
before a pilot on an important repository.

## Phase 2 local milestone

Stage 15 adds a local HTTPS controller and a project-bound worker for read-only
repository scans. The controller receives aggregate evidence and keeps device
registrations, job state, and audit events in its SQLite database. Four checks
passed on one Windows workstation using separate processes and automated tests.
Two-device LAN validation remains open. See the [Stage 15 decision](decisions/0013-two-device-mesh.md)
and [Windows walkthrough](MESH_SETUP.md) for the exact verification steps.

## Original audit snapshot

Audit date 2026-11-30. EIP 0.1.0 is a developer-stage local CLI. The active
milestone is **read-only repository scan and literal text search hardening**,
inferred from source, commits, and the working-tree diff. The CLI foundation
is functional. The current inspection milestone remains open pending review
and closure of the gaps in [implementation status](IMPLEMENTATION_STATUS.md).

## Repository baseline

- Path `E:\eip-workspace\eip`. Branch `feat/file-discovery` at `98e2129`,
  aligned with the locally recorded `origin/feat/file-discovery`. The local
  `main` and `origin/main` pointers were `10c0eed`, seven commits behind
  this feature branch. Remote state was assessed from local tracking refs.
- Recent milestones are `47381ff` doctor, `e883408` Windows diagnostics
  invocation, `8a44a56` path resolution, `eb1da6a` discovery, `216fe31`
  test type-checking, and `98e2129` repository text search.
- Pre-existing local modifications affect `src/core/file-discovery.ts`,
  `src/core/repository-search.ts` and their two test files. The changes add
  ignore/traversal warnings and strengthen secret exclusion, link handling,
  completeness reporting, and test coverage. Validation used this working
  tree.
- Both prior conversation links were attempted. The first returned a
  service-unavailable response on direct fetch. The second yielded a generic
  share page with no transcript. The browser tool also failed to initialize.
  The audit therefore uses the checkout and the supplied project context.
  [First share](https://chatgpt.com/share/6b0cfb69-e9dc-83ee-9ee1-df0b11b2d4c6),
  [second share](https://chatgpt.com/share/6b0d0314-40a0-83e8-8f2f-127885d4698f).

## Directory inventory

| Path                     | Contents at audit start                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Repository root          | README, development rules, package manifest and lockfile, TypeScript source/test configs, ESLint/Prettier configs, and ignore files. |
| `src/`                   | CLI entry and Commander wiring.                                                                                                      |
| `src/core/`              | Diagnostics, version, path resolution, discovery, file content, and repository search.                                               |
| `tests/core/`            | One Vitest file for each of the six core modules.                                                                                    |
| `docs/decisions/`        | Accepted initial architecture ADR.                                                                                                   |
| `dist/`, `node_modules/` | Ignored generated JS/declarations/maps and installed dependencies.                                                                   |
| `.git/`                  | Local Git metadata.                                                                                                                  |

No tracked CI workflow, server, UI, infrastructure definition or separate
application configuration was present.

## Verification results

| Check                                       | Result                                                                                                                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host                                        | Windows 10 build 19045, Node 24.16.0, npm 11.18.0, Git 2.54.0.windows.1.                                                                                                                          |
| `npm.cmd run check`                         | Exit 0. Source and test type checks, lint, format, tests and build also passed independently.                                                                                                     |
| Vitest                                      | Six files passed. 102 tests passed and two Windows file-symlink tests skipped when symlink creation was unavailable.                                                                              |
| Source and compiled CLI                     | Help, version, doctor, scan, search, no-match search and missing-directory scan behaved as expected. Compiled search also exited 1 for a missing directory.                                       |
| Existing linked CLI                         | `eip.cmd --version` and `eip.cmd doctor` exited 0.                                                                                                                                                |
| Doctor                                      | Node/npm/Git passed. Ollama client reported 0.40.19, versus the supplied historical 0.40.2 baseline. The loopback service did not respond successfully. Doctor exited 0 with an optional warning. |
| `npm.cmd audit --json --no-fund`            | Exit 1. Nine moderate dev-tool package findings trace to one minimatch advisory.                                                                                                                  |
| `npm.cmd audit --omit=dev --json --no-fund` | Exit 0. The registry reported zero production dependency findings.                                                                                                                                |

The two skipped tests cover links to files inside and outside the selected
directory. Directory junction tests ran. The existing install was used for
verification, and clean-checkout installation remains a release gate.

## Run and verify on Windows

Run these commands from PowerShell. On a fresh checkout, use `npm.cmd ci`
once to install the exact locked dependencies. It needs registry access and
replaces the local `node_modules` tree. Dependencies were already available
for this audit.

```powershell
Set-Location -LiteralPath 'E:\eip-workspace\eip'
node --version
npm.cmd --version
git --version
npm.cmd run check
npm.cmd run dev -- doctor
npm.cmd run dev -- scan src
npm.cmd run dev -- search collectDiagnostics src
node dist/cli.js --version
node dist/cli.js doctor
node dist/cli.js scan src
node dist/cli.js search collectDiagnostics src
node dist/cli.js search __eip_audit_no_match_58132__ src
node dist/cli.js scan __eip_audit_missing_58132__
$LASTEXITCODE
npm.cmd audit
npm.cmd audit --omit=dev
```

The gate builds `dist/`. Expect version `0.1.0`, eight files under `src`,
and three matches for `collectDiagnostics`. The no-match query exits 0.
The deliberately missing directory prints an error and exits 1. Doctor
exits 0 when required tools pass, even if the optional Ollama service is
offline. An existing shim can be checked with `eip.cmd doctor`. The two
audit commands query the npm registry.

Start with [architecture](ARCHITECTURE.md),
[implementation status](IMPLEMENTATION_STATUS.md), and
[technical decisions](TECHNICAL_DECISIONS.md) for review. The
[roadmap](ROADMAP.md) lists the next ten tasks with acceptance criteria.
