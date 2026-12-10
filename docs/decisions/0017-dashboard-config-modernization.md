# Stage 19 dashboard configuration modernization

The baseline is commit `38230b7`, the TypeScript CLI built by `npm.cmd run build`.
On Windows the baseline dashboard suite passed two tests. Node 24.16.0,
npm 11.18.0, Git 2.54.0.windows.1, and Docker CLI 29.10.1 were installed. The
previous complete Windows gate recorded 348 passing tests and two symlink cases
skipped. EIP declares Node 24 or later. This stage verifies Node 24 on Windows.

The v1 loader accepted an absolute path containing a carriage return and line
feed. This means `dashboard users` can report success for invalid configuration
and the problem surfaces later when the dashboard reads a project. Reject
control characters during validation for repository roots and saved reports.
Preserve valid paths containing spaces and Unicode.

Keep TypeScript and migrate only the dashboard configuration format. Version 2
groups optional workflow and requirements paths under `reports`. Both versions
normalize to the same runtime object and use identical authorization. An
explicit conversion command writes a new file and preserves the original for
rollback. The receipt exposes only format versions and counts. A destination
must be local, private, and able to publish a complete file without overwriting
an existing file. Conversion never changes project contents or SQLite state.

Verify valid and invalid v1/v2 inputs, matching responses and denials using the
same fixtures, forward and reverse conversion, and refusal of pre-existing or
invalid destinations. Cut over after checking matching users, grants, and
representative HTTP responses. Older EIP builds require v1. Roll back by
restarting against the original file or a verified v2-to-v1 copy.

## Windows verification

Ten real HTTP requests used the same saved fixture and credentials before and
after rebuilding. All status codes and JSON bodies matched on the updated v1
loader, the v2 candidate, and the v1 rollback copy. This covered health, project
listing, analysis, workflow, recommendations, and authorization and write
denials. The CLI refused the malformed path and an existing destination. The
original configuration remained byte-for-byte unchanged. The seven dashboard
tests and full Windows gate passed with 353 tests and two existing symlink
cases skipped. The new format was verified on the local Windows dashboard.
