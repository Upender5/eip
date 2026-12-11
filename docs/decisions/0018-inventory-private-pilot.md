# Stage 20 private inventory pilot

Use a retail inventory threshold review as the first industry workflow. The
operator compares a whole-number stock observation with the configured threshold
in an explicitly approved synthetic or sanitized repository. The workflow
classifies the observation and records a content-free receipt. It does not
determine order quantity or produce purchase orders. Inventory owners review
reorder policy, demand, lead times, units, safety stock, and exceptions.

An authenticated workspace owner reviews an exact repository, project member,
device, duration, and declared data boundary before issuing a pilot approval.
The controller stores the approval and events in SQLite. A pilot participant
still needs a valid project grant and the approved device must be paired. The
device can run only the existing aggregate repository scan. The threshold check
runs locally and does not transfer repository files. The controller operator
is responsible for sanitization and for assigning the approved working copies
to those devices.

Use existing TLS pairing, local identity, inventory checks, and backup and
restore. Revoke the pilot and device together. Expiry prevents future claims
and results. Restore retains audit history and disables approvals and software
credentials. Renewing a closed or expired pilot requires another exact approval
and pairing. This avoids introducing a new agent, third-party plugin, or
remote execution boundary in the pilot.

Rehearse installation and the complete lifecycle with a disposable repository
and synthetic accounts. Exercise invalid approval, wrong participants or
projects, missing pairing, expired or revoked access, and restored data. The
owner of an actual private pilot must approve the named repository, people,
devices, actions, and data before onboarding. The stage closeout accepted
a Windows controller and an Ubuntu VM worker on an isolated virtual network
as the pilot setup. Independent physical devices remain a separate deployment
verification.

## Verification and sign-off

A clean Windows checkout copy installed from the committed lockfile using the
offline npm cache and built with Node 24.16.0. Its compiled CLI completed the
synthetic approval, TLS pairing, aggregate scan, threshold checks, backup,
restore, and revocation on one workstation over loopback. A restored pilot
required a fresh owner approval and pairing before another review could run.
The focused pilot and mesh cases passed. The full Windows quality gate passed
with 359 tests and two existing symlink cases skipped.

Stage 20 closed on 2026-12-11. The operator confirmed owner approval and
reported that the worker paired over the virtual network, invitation replay
was rejected, the aggregate scan and inventory checks passed, restore
disabled prior access, and revocation denied the analyst and worker.
The controller and worker shared one physical host. Physical LAN deployment
and independent host failures remain outside this verification.
