# Stage 16 approved feature build

The first build workflow targets one feature in a disposable Node.js inventory
project. An operator requests `Set low stock threshold to 8` in plain language.
EIP validates the setting, turns it into requirements and boundary acceptance
checks, and previews a one-file diff against a committed, tracked Git baseline.
The review identifies the exact changed line and the resulting behavior.

Reuse the local file workflow's exact digest, separate configuration-write
approval, audit receipts, protected-branch checks, and inverse changes. The new
workflow supports a fixed JSON configuration and runs the EIP-owned stock rule
against its values. The workflow never runs commands or scripts from the target
repository. A general shell runner or free-form model-generated edits would
require a broader execution boundary. An external service would add operational
cost with no benefit for this first feature.

The CLI accepts one request pattern and requires explicit local operator
approval. The Stage 14 browser chat integration remains a follow-up for this
stage. No mesh writes, provider calls, or target dependency changes are needed.
The documented Stage 15 physical LAN check remains open independently.

Verify the inventory behavior below, at, and above the configured threshold.
Exercise missing and incorrect approvals, changed Git revisions and target
bytes, protected branches, invalid requests and configuration, and an approved
rollback that restores the original exact bytes. Keep plan files and audit
receipts local and use a disposable feature branch for the first run.

## Windows verification

The compiled CLI completed the inventory plan, review, approved application,
stock check, and approved rollback on a disposable Git branch. The rollback
restored the exact original file and a clean Git status. The CLI rejected an
incorrect digest and an approval from an earlier Git revision. The full Windows
quality gate passed with 300 tests and two existing symlink cases skipped.

## Browser integration

An operator enables browser builds for an individual inventory repository in
the local chat bindings and supplies a private audit directory. A workspace
owner can preview the supported request in their own conversation. The server
stores the reviewed plan in SQLite and accepts only approval digests and server
plan IDs back from the browser. Project viewers retain read-only chat access.
The browser displays the requirements, Git revision, diff, finding and checks
before confirmation. Rollback produces its own preview and requires a separate
approval. Plans and receipts stay local. Chat can reopen them after a restart.

Verify the browser flow alongside wrong-project, viewer, revoked-token, stale
revision, edited-file, duplicate approval, and malformed input cases. Keep the
existing read-only by default. Audit records and Git state can be inspected if
the server is interrupted during an approval.

Verified on Windows with the compiled CLI and Microsoft Edge. The browser
showed the diff before the write, required a checked confirmation, applied the
feature, and required a separate confirmation for rollback. An earlier Git
revision was rejected, receipts survived reopening the conversation, and the
viewer had no build controls. The HTTP tests also exercised restart recovery,
wrong project and conversation, revoked credentials, cross-origin requests,
bad digests, duplicate requests, and intervening file edits. The Windows
quality gate passed with 304 tests and two existing symlink cases skipped.
