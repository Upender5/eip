import type { Command } from 'commander';

export function registerIdentityCommand(program: Command) {
  const identity = program
    .command('identity')
    .description('Manage the local controller identity database')
    .requiredOption(
      '--db <path>',
      'Identity database (.sqlite) in an existing private directory',
    );
  const db = () => identity.opts<{ db: string }>().db;
  const database = () => import('./core/identity-database.js');
  const store = () => import('./core/identity-store.js');
  const json = (value: unknown) => console.log(JSON.stringify(value));

  identity
    .command('init')
    .description('Create or explicitly upgrade the database')
    .action(async () =>
      json(await (await database()).initIdentityDatabase(db())),
    );
  identity
    .command('status')
    .description('Check schema version and database integrity')
    .action(async () => json(await (await database()).identityStatus(db())));
  identity
    .command('backup <destination>')
    .description('Create a consistent snapshot in a new file')
    .action(async (destination: string) =>
      json(
        await (await database()).copyIdentityDatabase(db(), destination, false),
      ),
    );
  identity
    .command('restore <destination>')
    .description('Restore into a new database and clear all tokens')
    .action(async (destination: string) =>
      json(
        await (await database()).copyIdentityDatabase(db(), destination, true),
      ),
    );

  identity
    .command('user-add <user> <display-name>')
    .description('Add a user as the local OS operator')
    .action(async (user: string, name: string) =>
      json(await (await store()).addIdentityUser(db(), user, name)),
    );
  identity
    .command('workspace-add <workspace> <owner> <name>')
    .description('Create a workspace with an existing user as owner')
    .action(async (workspace: string, owner: string, name: string) =>
      json(
        await (
          await store()
        ).addIdentityWorkspace(db(), workspace, owner, name),
      ),
    );
  identity
    .command('member-add <workspace> <user>')
    .description('Add a workspace member without granting project access')
    .action(async (workspace: string, user: string) =>
      json(await (await store()).addIdentityMember(db(), workspace, user)),
    );
  identity
    .command('project-add <workspace> <project> <name>')
    .description('Add a project within a workspace')
    .action(async (workspace: string, project: string, name: string) =>
      json(
        await (
          await store()
        ).addIdentityProject(db(), workspace, project, name),
      ),
    );
  identity
    .command('project-grant <workspace> <project> <user>')
    .description('Grant project viewing to a workspace member')
    .action(async (workspace: string, project: string, user: string) =>
      json(
        await (
          await store()
        ).setIdentityProjectGrant(db(), workspace, project, user, true),
      ),
    );
  identity
    .command('project-revoke <workspace> <project> <user>')
    .description('Remove an explicit project viewing grant')
    .action(async (workspace: string, project: string, user: string) =>
      json(
        await (
          await store()
        ).setIdentityProjectGrant(db(), workspace, project, user, false),
      ),
    );
  identity
    .command('token-issue <user>')
    .description('Rotate a user token and print the new value once')
    .action(async (user: string) =>
      json(await (await store()).issueIdentityToken(db(), user)),
    );
  identity
    .command('token-revoke <user>')
    .description('Revoke the current token for a user')
    .action(async (user: string) =>
      json(await (await store()).revokeIdentityToken(db(), user)),
    );
  identity
    .command('projects')
    .description('List projects visible to EIP_IDENTITY_TOKEN')
    .action(async () =>
      json(
        await (
          await store()
        ).listIdentityProjects(db(), process.env.EIP_IDENTITY_TOKEN),
      ),
    );
  identity
    .command('project <workspace> <project>')
    .description('Read a project visible to EIP_IDENTITY_TOKEN')
    .action(async (workspace: string, project: string) =>
      json(
        await (
          await store()
        ).getIdentityProject(
          db(),
          process.env.EIP_IDENTITY_TOKEN,
          workspace,
          project,
        ),
      ),
    );
}
