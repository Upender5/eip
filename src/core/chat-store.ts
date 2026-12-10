import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  identityTransaction,
  withIdentityDatabase,
} from './identity-database.js';
import { requireIdentityProject } from './identity-store.js';

export class ChatProblem extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ChatScope {
  workspace: string;
  project: string;
  token: string | undefined;
}
export type ChatMode = 'ask' | 'scan';
type TurnStatus = 'completed' | 'failed' | 'cancelled';
const leaseMs = 120_000;
const maxThreads = 100;
const maxTurns = 100;

export function threadFor(
  db: DatabaseSync,
  scope: ChatScope,
  id: string,
  ownerOnly = false,
) {
  const user = requireIdentityProject(
    db,
    scope.token,
    scope.workspace,
    scope.project,
    ownerOnly,
  );
  const thread = db
    .prepare(
      'SELECT id, title FROM chat_threads WHERE id=? AND workspace_id=? AND project_id=? AND user_id=?',
    )
    .get(id, scope.workspace, scope.project, user);
  if (!thread) throw new ChatProblem(404, 'Conversation unavailable.');
  return thread;
}

export function listChatThreads(file: string, scope: ChatScope) {
  return withIdentityDatabase(file, true, (db) => {
    const user = requireIdentityProject(
      db,
      scope.token,
      scope.workspace,
      scope.project,
    );
    return db
      .prepare(
        `SELECT id, title, updated_at AS updatedAt FROM chat_threads
      WHERE workspace_id=? AND project_id=? AND user_id=?
      ORDER BY updated_at DESC, id LIMIT ${maxThreads}`,
      )
      .all(scope.workspace, scope.project, user);
  });
}

export function createChatThread(file: string, scope: ChatScope) {
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      const user = requireIdentityProject(
        db,
        scope.token,
        scope.workspace,
        scope.project,
      );
      const count = db
        .prepare(
          'SELECT COUNT(*) AS count FROM chat_threads WHERE workspace_id=? AND project_id=? AND user_id=?',
        )
        .get(scope.workspace, scope.project, user);
      if (Number(count?.count) >= maxThreads)
        throw new ChatProblem(
          409,
          'This project has reached its conversation limit.',
        );
      const thread = {
        id: randomUUID(),
        title: 'New conversation',
        updatedAt: Date.now(),
      };
      db.prepare('INSERT INTO chat_threads VALUES (?, ?, ?, ?, ?, ?)').run(
        thread.id,
        scope.workspace,
        scope.project,
        user,
        thread.title,
        thread.updatedAt,
      );
      return thread;
    }),
  );
}

export function readChatThread(
  file: string,
  scope: ChatScope,
  id: string,
  now = Date.now(),
) {
  return withIdentityDatabase(file, true, (db) => {
    const thread = threadFor(db, scope, id);
    const turns = db
      .prepare(
        `SELECT id, mode, message, answer, evidence, detail,
      created_at AS createdAt,
      CASE WHEN status='running' AND created_at<=? THEN 'interrupted' ELSE status END AS status
      FROM chat_turns WHERE thread_id=? ORDER BY created_at, rowid LIMIT ${maxTurns}`,
      )
      .all(now - leaseMs, id);
    return {
      ...thread,
      turns: turns.map(({ evidence, ...turn }) => ({
        ...turn,
        evidence:
          typeof evidence === 'string'
            ? (JSON.parse(evidence) as unknown)
            : null,
      })),
    };
  });
}

export function beginChatTurn(
  file: string,
  scope: ChatScope,
  threadId: string,
  turn: { id: string; mode: ChatMode; message: string },
  now = Date.now(),
) {
  return withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      threadFor(db, scope, threadId);
      if (db.prepare('SELECT 1 FROM chat_turns WHERE id=?').get(turn.id))
        throw new ChatProblem(
          409,
          'This request was already submitted. Refresh the conversation.',
        );
      db.prepare(
        `UPDATE chat_turns SET status='interrupted'
      WHERE thread_id=? AND status='running' AND created_at<=?`,
      ).run(threadId, now - leaseMs);
      if (
        db
          .prepare(
            "SELECT 1 FROM chat_turns WHERE thread_id=? AND status='running'",
          )
          .get(threadId)
      )
        throw new ChatProblem(
          409,
          'A turn is already running in this conversation.',
        );
      const count = Number(
        db
          .prepare('SELECT COUNT(*) AS count FROM chat_turns WHERE thread_id=?')
          .get(threadId)?.count,
      );
      if (count >= maxTurns)
        throw new ChatProblem(
          409,
          'This conversation is full. Start a new conversation.',
        );
      const recent = db
        .prepare(
          `SELECT message, answer FROM chat_turns WHERE thread_id=? AND mode='ask'
      AND status='completed' ORDER BY created_at DESC, rowid DESC LIMIT 2`,
        )
        .all(threadId)
        .reverse();
      db.prepare(
        `INSERT INTO chat_turns (id,thread_id,mode,message,created_at,status) VALUES (?,?,?,?,?,'running')`,
      ).run(turn.id, threadId, turn.mode, turn.message, now);
      const title = Array.from(turn.message.replace(/\s+/gu, ' ').trim())
        .slice(0, 70)
        .join('');
      db.prepare(
        'UPDATE chat_threads SET updated_at=?, title=CASE WHEN ?=0 THEN ? ELSE title END WHERE id=?',
      ).run(now, count, title, threadId);
      return recent;
    }),
  );
}

export function finishChatTurn(
  file: string,
  turnId: string,
  status: TurnStatus,
  answer: string | null,
  evidence: unknown,
  detail: string | null,
) {
  return withIdentityDatabase(file, false, (db) => {
    const result = db
      .prepare(
        `UPDATE chat_turns SET status=?,answer=?,evidence=?,detail=?
      WHERE id=? AND status='running'`,
      )
      .run(
        status,
        answer,
        evidence === null ? null : JSON.stringify(evidence),
        detail,
        turnId,
      );
    if (result.changes !== 1)
      throw new ChatProblem(
        409,
        'This turn is no longer active. Refresh the conversation.',
      );
  });
}
