# Stage 17 system design walkthrough

Start with the [inventory design example](examples/inventory-system-design.json).
It captures a goal, a measurable low-stock requirement, budget and data
constraints, an assumption, and an open question. The component map documents
the browser, controller, SQLite state, and project settings. The design also
links the requirement to proposed interfaces, storage fields, and a decision
that compares three approaches. This walkthrough uses the existing EIP CLI,
Git, and the Stage 16 inventory fixture. It needs no model or new services.

## 1. Build EIP and prepare a disposable project

From the EIP workspace, run `npm.cmd run build`. Follow
[step 1 of the inventory walkthrough](FEATURE_BUILD_SETUP.md#1-prepare-the-test-project)
to create `$base`, `$repo`, and the tracked threshold file. Stop after the
initial stock check. Keep the threshold at `5` so you can review a proposed
change to `8`.

## 2. Inspect the design and diagram

These commands copy the design into your disposable workspace and validate
its content. The report includes the diagram source and a design digest that
changes when the reviewed design changes.

```powershell
$spec = Join-Path $base 'inventory-design.json'
Copy-Item -LiteralPath '.\docs\examples\inventory-system-design.json' -Destination $spec
$design = node dist/cli.js design inspect $spec | ConvertFrom-Json
$design.design.goals
$design.design.constraints
$design.design.assumptions
$design.design.questions
$design.design.interfaces
$design.design.schemas
$design.design.decisions[0].alternatives
node dist/cli.js design inspect $spec --diagram
```

Expect a flowchart that connects the browser, controller, controller database,
and inventory settings across three trust zones. The flowchart is text you
can paste into a local Mermaid preview if you have one. Keep private diagrams
local. [Mermaid flowchart syntax](https://mermaid.ai/open-source/syntax/flowchart.html)

## 3. Review one requirement against the Git snapshot

Generate and inspect the Stage 16 plan, then submit the design digest and the
exact plan digest you reviewed. The review command performs a read-only check
of the repository snapshot and the three expected stock quantities.

```powershell
$planPath = Join-Path $base 'design-feature-plan.json'
$raw = node dist/cli.js build plan 'Set low stock threshold to 8' --repo $repo
[IO.File]::WriteAllText($planPath, $raw)
$plan = $raw | ConvertFrom-Json
$plan.diff
$plan.acceptance
$receipt = node dist/cli.js design review $spec low-stock-boundary --repo $repo --plan $planPath --expect-design $design.designDigest --approve-plan $plan.approval | ConvertFrom-Json
$receipt | Select-Object status, readOnly
$receipt.requirement
$receipt.trace
$receipt.implementation.acceptance
Get-Content -LiteralPath $config
git -C $repo status --short
```

Expect `verified`, `readOnly` equal to `True`, and passing results for
quantities `7`, `8`, and `9`. The receipt links the requirement to the API,
schema, decisions, and the reviewed Git diff. The file still contains `5`
and Git status is empty. Use the separate Stage 16 workflow if you later
want to apply it.

## 4. Check failure cases

Use the disposable project for each negative check. Every rejected command
exits with code `1` and leaves the target file unchanged.

| Try this                                                                                                                                                                                      | Expected result                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Use `missing-requirement` in place of `low-stock-boundary`                                                                                                                                    | Review reports that the implementation mapping is unavailable.                       |
| Replace the value of `--approve-plan` with `wrong`                                                                                                                                            | Review rejects the implementation digest.                                            |
| Edit the design question and reuse the previous `--expect-design`                                                                                                                             | Review rejects the design digest. Inspect again to get the new digest.               |
| Advance the disposable Git branch using `git -C $repo -c user.name='EIP Demo' -c user.email='eip@example.invalid' -c commit.gpgsign=false commit --allow-empty -m 'Advance fixture revision'` | Review rejects the old repository snapshot. Generate a fresh plan before continuing. |
| Remove the control from a cross-zone interface in your design copy                                                                                                                            | `design inspect` reports an unguarded trust boundary.                                |

Run the focused tests and full Windows checks from the EIP checkout.

```powershell
npm.cmd test -- tests/core/system-design.test.ts
npm.cmd run check
```

The validator checks structure, references, declared boundary controls, and
the mapped stock cases. Architectural assumptions and production readiness
still require a human review. See the [Stage 17 decision](decisions/0015-system-design-review.md).
