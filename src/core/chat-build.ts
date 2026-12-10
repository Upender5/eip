import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ChatProblem, threadFor, type ChatScope } from './chat-store.js';
import { applyFileChange, type FileTaskPlan } from './file-workflow.js';
import {
  identityTransaction,
  withIdentityDatabase,
} from './identity-database.js';
import {
  planInventoryBuild,
  planInventoryRollback,
  reviewInventoryPlan,
} from './inventory-build.js';
import {
  inspectUnlinkedPath,
  isSameFilesystemEntry,
} from './repository-path.js';

type Directory = { root: string; identity: { dev: number; ino: number } };
type BuildRow = {
  id: string;
  original_id: string | null;
  root_key: string;
  plan: string;
  state: string;
  receipt: string | null;
};
const digest = /^[0-9a-f]{64}$/u;

function fields(
  value: unknown,
  names: string[],
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === names.length &&
    names.every((name) => Object.hasOwn(value, name))
  );
}

function publicBuildError(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (/^Use a request like/u.test(message))
    return new ChatProblem(400, message);
  if (
    /^(Use the three-line|Use the tracked|Git safety requires|The proposed replacement does not change|Rollback refused|Writes to protected)/u.test(
      message,
    )
  )
    return new ChatProblem(409, message);
  return new ChatProblem(
    409,
    'Could not prepare the build. Check the bound inventory file, feature branch, and repository access.',
  );
}

function planFrom(record: BuildRow) {
  return JSON.parse(record.plan) as FileTaskPlan;
}

function display(record: BuildRow) {
  const {
    requirements,
    diff,
    findings,
    acceptance,
    approval,
    riskApproval,
    git,
  } = reviewInventoryPlan(planFrom(record));
  return {
    id: record.id,
    original: record.original_id,
    state: record.state,
    requirements,
    diff,
    findings,
    acceptance,
    revision: git?.head,
    ...(record.state === 'pending' && { approval, riskApproval }),
    receipt: record.receipt ? (JSON.parse(record.receipt) as unknown) : null,
  };
}

async function unchanged(directory: Directory) {
  const entry = await inspectUnlinkedPath(directory.root).catch(() => null);
  if (
    !entry?.isDirectory() ||
    !isSameFilesystemEntry(directory.identity, entry)
  )
    throw new ChatProblem(
      409,
      'The configured build directory changed. Check the local binding.',
    );
}

export async function chatBuild(
  file: string,
  scope: ChatScope,
  thread: string,
  binding: Directory,
  audit: Directory,
  request: {
    method: string;
    id: string | undefined;
    action: string | undefined;
    body: unknown;
  },
  signal: AbortSignal,
) {
  const dbRead = <T>(fn: (db: DatabaseSync) => T) =>
    withIdentityDatabase(file, true, (db) => {
      threadFor(db, scope, thread, true);
      return fn(db);
    });
  const dbWrite = <T>(fn: (db: DatabaseSync) => T) =>
    withIdentityDatabase(file, false, (db) =>
      identityTransaction(db, () => {
        threadFor(db, scope, thread, true);
        return fn(db);
      }),
    );
  const key = `${binding.identity.dev}:${binding.identity.ino}`;
  const recordFor = (db: DatabaseSync, id: string) => {
    const record = db
      .prepare('SELECT * FROM chat_builds WHERE thread_id = ? AND id = ?')
      .get(thread, id) as BuildRow | undefined;
    if (!record) throw new ChatProblem(404, 'Build plan unavailable.');
    if (record.root_key !== key || planFrom(record).root !== binding.root)
      throw new ChatProblem(
        409,
        'The project binding changed. Create a fresh plan.',
      );
    return record;
  };
  const { method, id, action, body } = request;
  if (method === 'GET' && !id)
    return {
      status: 200,
      body: await dbRead((db) => ({
        builds: (
          db
            .prepare(
              'SELECT * FROM chat_builds WHERE thread_id = ? AND root_key = ? ORDER BY created_at, rowid',
            )
            .all(thread, key) as unknown as BuildRow[]
        )
          .filter((row) => planFrom(row).root === binding.root)
          .map(display),
      })),
    };

  await dbRead(() => undefined);
  await unchanged(binding);
  await unchanged(audit);
  signal.throwIfAborted();
  if (!id || action === 'rollback') {
    let review;
    if (!id) {
      if (
        !fields(body, ['message']) ||
        typeof body.message !== 'string' ||
        Buffer.byteLength(body.message) > 512
      )
        throw new ChatProblem(
          400,
          'Send one build request of up to 512 UTF-8 bytes.',
        );
      review = await planInventoryBuild(
        binding.root,
        body.message,
        signal,
      ).catch((error: unknown) => {
        throw publicBuildError(error);
      });
    } else {
      if (!fields(body, []))
        throw new ChatProblem(400, 'Send an empty rollback request.');
      const original = await dbRead((db) => recordFor(db, id));
      if (original.state !== 'applied' || original.original_id)
        throw new ChatProblem(
          409,
          'Rollback requires an applied feature plan.',
        );
      review = await planInventoryRollback(
        planFrom(original),
        binding.root,
        signal,
      ).catch((error: unknown) => {
        throw publicBuildError(error);
      });
    }
    await unchanged(binding);
    signal.throwIfAborted();
    const { version, root, task, before, after, git } = review;
    const build = await dbWrite((db) => {
      const count = db
        .prepare(
          'SELECT count(*) AS count FROM chat_builds WHERE thread_id = ?',
        )
        .get(thread)?.count;
      if (Number(count) >= (id ? 40 : 20))
        throw new ChatProblem(
          409,
          'This conversation reached its build limit.',
        );
      const record = {
        id: randomUUID(),
        original_id: id ?? null,
        root_key: key,
        plan: JSON.stringify({ version, root, task, before, after, git }),
        state: 'pending',
        receipt: null,
      };
      db.prepare(
        'INSERT INTO chat_builds VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
      ).run(
        record.id,
        thread,
        record.original_id,
        key,
        record.plan,
        Date.now(),
        record.state,
      );
      return record;
    });
    return { status: 201, body: display(build) };
  }

  if (
    !fields(body, ['approval', 'riskApproval']) ||
    typeof body.approval !== 'string' ||
    !digest.test(body.approval) ||
    typeof body.riskApproval !== 'string' ||
    !digest.test(body.riskApproval)
  )
    throw new ChatProblem(
      400,
      'Provide both approval digests from the reviewed preview.',
    );
  const { approval, riskApproval } = body;
  const build = await dbWrite((db) => {
    const stored = recordFor(db, id);
    if (stored.state !== 'pending')
      throw new ChatProblem(409, 'This plan has already been submitted.');
    const review = reviewInventoryPlan(planFrom(stored));
    if (review.approval !== approval || review.riskApproval !== riskApproval)
      throw new ChatProblem(409, 'Approval differs from the reviewed preview.');
    if (!review.acceptance.every(({ passed }) => passed))
      throw new ChatProblem(409, 'The preview failed its acceptance checks.');
    if (
      stored.original_id &&
      db
        .prepare(
          "SELECT 1 FROM chat_builds WHERE original_id = ? AND state IN ('applied','applying')",
        )
        .get(stored.original_id)
    )
      throw new ChatProblem(
        409,
        'A rollback for this feature was already submitted.',
      );
    db.prepare("UPDATE chat_builds SET state = 'applying' WHERE id = ?").run(
      id,
    );
    return stored;
  });
  const result = await applyFileChange(
    planFrom(build),
    approval,
    binding.root,
    signal,
    {
      riskApproval,
      auditPath: path.join(audit.root, id + '.jsonl'),
      authorizeWrite: async () => {
        await unchanged(binding);
        await unchanged(audit);
        await dbRead(() => undefined);
      },
    },
  );
  const completed = result.completed.includes('verified');
  const receipt = {
    completed: result.completed,
    detail: result.error
      ? /^(Git |The file differs|The target changed|Writes to protected|Workflow cancelled)/u.test(
          result.error,
        )
        ? result.error
        : 'Could not finish the write. Check the local audit and repository before retrying.'
      : null,
  };
  const state = completed ? 'applied' : 'failed';
  const recorded = JSON.stringify(receipt);
  await withIdentityDatabase(file, false, (db) => {
    db.prepare(
      'UPDATE chat_builds SET state = ?, receipt = ? WHERE id = ?',
    ).run(state, recorded, id);
  });
  await dbRead(() => undefined);
  return {
    status: completed ? 200 : 409,
    body: {
      ...display({ ...build, state, receipt: recorded }),
      ...(receipt.detail && { error: receipt.detail }),
    },
  };
}
