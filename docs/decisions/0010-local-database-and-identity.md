# Stage 12 local database and identity

EIP needs a local controller store for users, workspace ownership and project access before the controller can enforce quotas or delegate work. The intended operator is the trusted OS user running EIP on one computer. Inputs are an explicit local database path and validated identity or project records. The CLI provides JSON status, authorized project reads, and backup and recovery receipts.

| Check | Acceptance                                                                                                                               |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| S12-1 | Document the operator, roles, workspace ownership and local storage boundary.                                                            |
| S12-2 | Persist identity and ownership using SQLite constraints. Keep raw credentials out of the database.                                       |
| S12-3 | Initialize deterministically. Upgrade the previous schema in a transaction, retain existing data, and reject foreign or newer databases. |
| S12-4 | Verify owner and member rights, scoped project grants, token rotation, revocation and cross-workspace denial.                            |
| S12-5 | Verify consistent backups and isolated restoration without overwriting existing files.                                                   |

Use the built-in Node.js SQLite module so Stage 12 needs no database server, cloud account or additional dependency. SQLite is an embedded database that writes to a local file. An explicit initialization or upgrade applies ordered migrations. Short transactions preserve ownership relationships and prevent a partially applied migration. Bind input values in prepared statements and enable foreign keys on every connection.

An OS operator with write access can manage identities and grants. A workspace owner inherits project access in that workspace. A workspace member needs a separate viewer grant for each project. Authentication uses one cryptographically random token per user, with only a SHA-256 verifier stored in a dedicated table. Rotation replaces the verifier. Revocation removes it. Both user-facing project reads derive the actor from the token. Database access, backups and restores depend on the permissions of the OS account, so keep all database files in a protected local directory.

Use a consistent SQLite snapshot for backups. Restore to a new file, verify integrity and foreign keys, and clear credential verifiers before making the result available. This avoids reactivating tokens revoked since the backup. The restored users and grants remain intact. Keep the original database and test the restored copy before changing the deployment configuration.

SQLite avoids the operational cost of a separate service. JSON files would avoid SQL but provide fewer guarantees for multi-record writes and workspace-scoped relationships. PostgreSQL remains an option when multiple controller processes, write contention or high availability justify it. The first release uses short synchronous database operations in the CLI. Revisit execution isolation before exposing them through a shared server. Stage 12 leaves the existing dashboard authentication and Git workflows independent.

References verified December 9, 2026. [Node.js SQLite](https://nodejs.org/api/sqlite.html) · [SQLite foreign keys](https://sqlite.org/foreignkeys.html) · [SQLite snapshot semantics](https://sqlite.org/lang_vacuum.html)

## Verification

Windows Node.js 24.16.0 with SQLite 3.53.0 passed the full quality gate with two Vitest workers. The result was 271 passed and two existing Windows symlink skips. Focused tests covered fresh initialization, idempotence, a version 1 upgrade, migration rollback, unrelated and newer databases, linked paths, ownership and project denial, token rotation and revocation, and restored grants with fresh credentials.

The compiled CLI smoke test created two workspaces with the same project ID, rejected an invalid grant and a cross-workspace read, then verified that restore preserved the permitted project and refused both an old token and an attempt to overwrite the original database.
