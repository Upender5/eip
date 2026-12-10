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
Browser chat request submission remains open.
