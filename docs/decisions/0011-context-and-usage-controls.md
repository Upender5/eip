# Stage 13 context and usage controls

An authenticated project user needs a predictable local generation budget. Keep the Stage 12 SQLite database and the verified Ollama adapter. Add a governed CLI entry point for project requests. The existing standalone commands remain available to trusted local operators.

| Check | Acceptance                                                                                                                                              |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S13-1 | Read a versioned model profile and record the applied limits with each reservation.                                                                     |
| S13-2 | Reserve reply space, show estimated prompt use and included or omitted evidence, and refuse a required prompt that cannot fit before contacting Ollama. |
| S13-3 | Enforce UTC daily limits for workspace, project, user and model, plus workspace concurrency.                                                            |
| S13-4 | Reserve and settle atomically, prevent duplicate dispatch, and retain a conservative charge after cancellation, failure or an expired reservation.      |
| S13-5 | Verify accounting under overlapping requests, failure and exhaustion, then exercise the compiled CLI with local Ollama.                                 |

The model runs on loopback with its existing 2,048-token provider context and pinned model artifact. The request context limit can be smaller. Size the prompt using UTF-8 bytes plus a documented template allowance. This is a conservative admission estimate, and provider token accounting remains authoritative for successful runs. Required input is never silently shortened. Optional text evidence is added in order until it no longer fits. Record evidence positions and counts instead of its contents.

A request reserves the full verified provider context before dispatch. The SQLite transaction checks the strictest applicable quota and available concurrency before inserting a reservation. Successful calls replace the reservation with measured input and output counts. Failed, cancelled or interrupted calls retain the full charge when exact usage is unavailable. Reservation expiry frees an abandoned concurrency slot. The UTC day of reservation owns the charge. A request identifier is single-use within its workspace and user, and a genuine retry uses a new identifier and budget. EIP does not automatically retry generation.

Defaults allow 32,768 workspace tokens, 16,384 tokens per project, 8,192 per user within the workspace and 32,768 per model within the workspace, with two concurrent requests per workspace. The OS operator can set smaller or larger limits, including zero to stop new requests. A preview is informational and reserves nothing. Admission rechecks all limits when generation starts. The lease lasts 120 seconds, longer than the 90-second model deadline. Restore snapshots only for controlled single-controller recovery so two controllers cannot spend separate copies of the same allowance.

The usage database contains identities, profile revisions, request identifiers, timing, token counts, estimated sizes and outcomes. It stores no prompt text, output text, source snippets or keywords for training. A project user supplies the prompt and any optional evidence directly. This endpoint does not read repository paths. Local OS operators set the budget policy. The standalone `ask` and file-change workflow are separate trusted-operator paths, so this milestone is not a machine-wide Ollama quota.

Alternatives include an exact tokenizer for each supported model and an external quota service. The former requires a verified tokenizer and chat template for every artifact. The latter introduces another service without helping the initial single-controller deployment. Keep Stage 13 bounded to the verified model and SQLite. Conversation memory and the user-facing chat arrive in Stage 14.

## Verification

The full Windows quality gate passed with 282 tests passing and two existing symlink tests skipped, using two Vitest workers. Stage 13 tests covered schema upgrade, context and reply admission, unauthorized project access, all four quotas, UTC rollover, overlapping requests, cancellation, duplicate IDs, expiry and settlement.

The compiled CLI returned `EIP_OK` from the verified loopback Ollama model and settled a 2,048-token reservation at 26 measured tokens. The preview left the ledger empty. Excess context, duplicate dispatch and a low quota were refused. The smoke test checked that the synthetic prompt was absent from the SQLite file.
