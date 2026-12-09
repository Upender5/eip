# Stage 15 two-device mesh

EIP operators need to inspect an authorized project on a second local device while keeping source and repository paths on that device. The controller owns project scopes, device pairing, job leases, and results. The worker resolves a project to one operator-configured local repository and runs the existing read-only analysis. The only shared result is aggregate file and warning counts, completeness, and recognized technology names.

Use HTTPS with an explicitly trusted controller certificate and SQLite for controller state. The default listener is loopback. Operators can select a private IPv4 address for two-device operation. This uses Node built-ins and existing analysis code. It does not need a cloud account, discovery service, message broker, or Ollama. A direct client-to-controller connection avoids the overhead of an overlay mesh and provides the controller with one place to enforce scope.

Pair with a single-use, five-minute invitation. Store only credential and invitation digests on the controller. Keep the worker credential in a per-user protected directory. An operator with access to the controller database can queue a scan for a device, revoke a device, and pair it again for rotation. Expired leases can be claimed once more. Revocation cancels outstanding work and rejects late results. A worker already scanning may finish its local read before learning it was revoked. Restoring a database invalidates worker credentials and invitations and cancels unfinished jobs.

The first release is a controller and one worker, with explicit project bindings and intentionally limited capabilities. Device identity is software-based. Physical validation requires a second machine on a private LAN, a scoped firewall rule where needed, and a trusted way to copy the public certificate and invitation. The protocol has no dependency on desktop GUI code. A future mobile controller client needs a separate user-facing API and device role, OS-backed credential storage, and independently scoped permissions. Hardware-backed worker identity, device attestation, mobile background operation, and remote access require separate verification.

## Acceptance checks

1. Run controller and worker separately and confirm that transmitted and stored results omit source, names, and local paths.
2. Check TLS trust and IP validation, single-use pairing, invitation expiry, and credential rotation.
3. Run a read-only scan and confirm a worker cannot claim or submit work outside its device and project scope.
4. Disconnect a worker and verify lease retry, stale result rejection, and revocation.
5. Repeat the successful and denied paths using two physical devices on a private LAN. Keep this check open until hardware is available.

## Verification on Windows

Checks 1–4 passed using Node 24.16.0. The compiled controller and worker ran
as separate loopback processes. After terminating and restarting the controller,
the same worker reconnected and completed a second scan. Revoking it denied
further requests with HTTP 403. Re-pairing enabled a fresh credential and the
controller recorded the enrollment and revocation events. The automated suite
also exercises invitation races and expiry, lease expiry, scope, database restore,
and invalid TLS and evidence. The Windows quality gate passed with 296 tests and
two existing file-symlink cases skipped.

Check 5 remains open. Follow the
[Windows walkthrough](../MESH_SETUP.md#4-repeat-across-two-physical-devices)
for the two-device sign-off.
