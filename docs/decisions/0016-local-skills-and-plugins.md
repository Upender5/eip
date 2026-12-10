# Stage 18 local skills and plugins

An EIP project owner needs to review the capabilities a plugin requests, approve
the exact version for one local project, and revoke that permission. A skill is
a reusable ordered list of tool calls. It can request calls from the controller
but cannot grant access. Both formats are versioned, bounded JSON. The initial
plugin uses EIP's built-in repository readers to return aggregate file counts or
recognized technologies. Manifests carry no executable code or tool endpoints.

The owner binds a local repository while approving a plugin. EIP records the
scope, current version, repository identity, and grant revision in SQLite.
Normal execution accepts a project identifier and approved capability. EIP
resolves the stored repository binding. It rechecks project authorization and
the grant before returning results. EIP allows one run per project, bounds
repository traversal and execution time, and writes credential-free activity
records. The controller operator remains responsible for choosing the initial
repository directory. Project grants cannot claim overlapping registered roots.

An upgrade presents added and removed permissions and requires a new digest.
Downgrades and replacing a manifest under an existing version are rejected.
Disabling the plugin stops new executions and invalidates pending results and
old approvals. A restored database requires explicit re-enablement.

A marketplace loading executable extensions in-process would inherit the
controller's filesystem and network privileges. Keeping a bounded capability
registry lets us test project scope and lifecycle without adding a sandbox,
marketplace account, or runtime dependency.

Verify a valid skill and manifest, an approved run, an upgrade with added
permissions, stale and tampered approval denial, role and project isolation,
input bounds, activity records, and disablement or restored database behavior.

## Windows verification

The compiled CLI refused skill steps outside the active grant, required a new
approval for the expanded version, and denied attempts by an unrelated project
member or a viewer trying to change a grant. It also rejected an alternate
repository path, enforced the entry limit, and recorded disablement and
re-enablement. The focused suite verified timeout, concurrency, in-flight
revocation, and restore. All 20 Stage 18 tests passed. The full Windows gate
passed with 348 tests and two existing symlink cases skipped.
