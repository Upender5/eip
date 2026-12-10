# Stage 17 system design and architecture review

An engineer needs to capture why a proposed system exists, how its parts
interact, and which reviewed change implements a requirement. Use a bounded
local JSON design as the source of truth. The CLI validates references and
generates a component and trust-boundary diagram from the declared flows.
The design carries interface and storage proposals, alternative trade-offs,
decisions, and open questions. It also identifies a requirement to verify
with the existing Stage 16 inventory plan and its acceptance cases.

`design inspect` produces a deterministic report and design digest. After
reviewing the report and the Stage 16 diff, an operator can use `design review`
to confirm the exact design and plan digests, requirement, acceptance evidence,
and current readiness of the selected repository snapshot. A successful review
is a read-only receipt. Applying code or configuration still requires the Stage
16 approval workflow.

A prose-only document is easy to write but lets artifact names drift. Generating
the design from a language model also adds a verification dependency. A typed
record keeps the review reproducible, lets the operator capture uncertainties,
and uses the existing local CLI with no service, dependency, or database change.

Verify all five Stage 17 criteria with a disposable inventory design. Exercise
invalid inputs, duplicate IDs, dangling and disconnected links, unguarded trust
crossings, invalid choices, incorrect and stale approvals, incompatible checks,
and intervening repository changes. Design text and alternatives are human
inputs. Structural validation does not prove architectural correctness.

## Windows verification

The compiled CLI inspected the example, emitted the flowchart, and verified
the requirement against the exact Stage 16 plan and its Git revision. All
three quantity checks passed and the repository stayed clean. The smoke test
also rejected wrong approval, an edited design, and a stale Git revision.
The 24 focused tests passed, and the full Windows gate passed with 328 tests
and two existing symlink cases skipped.
