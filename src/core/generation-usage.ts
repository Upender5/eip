import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { prepareGenerationContext } from './generation-context.js';
import {
  identityTransaction,
  withIdentityDatabase,
} from './identity-database.js';
import { identifier, requireIdentityProject } from './identity-store.js';
import {
  CONTEXT_TOKENS,
  MAX_OUTPUT_TOKENS,
  type ModelProvider,
} from './model-provider.js';
import { LOCAL_DIGEST } from './ollama.js';

const leaseMs = 120_000;
const defaultLimits = {
  workspaceTokens: 32768,
  projectTokens: 16384,
  userTokens: 8192,
  modelTokens: 32768,
  concurrent: 2,
};
type Limits = typeof defaultLimits;
interface ProjectScope {
  workspace: string;
  project: string;
  token?: string | undefined;
}
interface UsageRequest extends ProjectScope {
  prompt: string;
  evidence: readonly string[];
  contextTokens: number;
  replyTokens: number;
  requestId?: string | undefined;
  signal?: AbortSignal | undefined;
  onText?: Parameters<ModelProvider['generate']>[0]['onText'];
}

function dayAt(now: number) {
  return new Date(now).toISOString().slice(0, 10);
}

function profile(db: DatabaseSync) {
  const row = db
    .prepare(
      `SELECT id, revision, model, model_digest AS modelDigest, context_tokens AS contextTokens,
    max_reply_tokens AS maxReplyTokens FROM generation_profiles WHERE id = 'local-qwen' AND revision = 1`,
    )
    .get();
  if (
    row?.id !== 'local-qwen' ||
    row.revision !== 1 ||
    row.model !== 'qwen3.5:2b' ||
    row.modelDigest !== LOCAL_DIGEST ||
    row.contextTokens !== CONTEXT_TOKENS ||
    row.maxReplyTokens !== MAX_OUTPUT_TOKENS
  )
    throw new Error('The verified local generation profile is unavailable.');
  return {
    id: row.id,
    revision: row.revision,
    model: row.model,
    modelDigest: row.modelDigest,
    contextTokens: row.contextTokens,
    maxReplyTokens: row.maxReplyTokens,
  };
}

export function generationProfile(file: string) {
  return withIdentityDatabase(file, true, profile);
}

export function setGenerationLimits(
  file: string,
  workspace: string,
  limits: Limits,
) {
  const values = [
    limits.workspaceTokens,
    limits.projectTokens,
    limits.userTokens,
    limits.modelTokens,
    limits.concurrent,
  ];
  if (
    values.some(
      (value, index) =>
        !Number.isSafeInteger(value) ||
        value < 0 ||
        value > (index === 4 ? 16 : 1_000_000_000),
    )
  )
    throw new Error(
      'Use nonnegative whole-number limits, up to 16 concurrent runs and 1 billion tokens per scope.',
    );
  return withIdentityDatabase(file, false, (db) => {
    db.prepare(
      `INSERT INTO usage_policies VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id) DO UPDATE SET workspace_tokens=excluded.workspace_tokens,
      project_tokens=excluded.project_tokens, user_tokens=excluded.user_tokens,
      model_tokens=excluded.model_tokens, concurrent=excluded.concurrent`,
    ).run(identifier(workspace), ...values);
    return { workspace, ...limits };
  });
}

function available(
  db: DatabaseSync,
  workspace: string,
  project: string,
  user: string,
  model: string,
  now: number,
) {
  const policy = db
    .prepare(
      `SELECT workspace_tokens AS workspaceTokens, project_tokens AS projectTokens,
    user_tokens AS userTokens, model_tokens AS modelTokens, concurrent
    FROM usage_policies WHERE workspace_id = ?`,
    )
    .get(workspace) as Limits | undefined;
  const limits = policy ?? defaultLimits;
  const used = db
    .prepare(
      `SELECT COALESCE(SUM(charged_tokens),0) AS workspace,
    COALESCE(SUM(CASE WHEN project_id = ? THEN charged_tokens ELSE 0 END),0) AS project,
    COALESCE(SUM(CASE WHEN user_id = ? THEN charged_tokens ELSE 0 END),0) AS user,
    COALESCE(SUM(CASE WHEN model = ? THEN charged_tokens ELSE 0 END),0) AS model
    FROM usage_runs WHERE workspace_id = ? AND day = ?`,
    )
    .get(project, user, model, workspace, dayAt(now))!;
  const active = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM usage_runs
    WHERE workspace_id = ? AND status = 'reserved' AND expires_at > ?`,
      )
      .get(workspace, now)?.count,
  );
  return {
    remaining: {
      workspace: Math.max(0, limits.workspaceTokens - Number(used.workspace)),
      project: Math.max(0, limits.projectTokens - Number(used.project)),
      user: Math.max(0, limits.userTokens - Number(used.user)),
      model: Math.max(0, limits.modelTokens - Number(used.model)),
    },
    active,
    concurrent: limits.concurrent,
    resetsAt: new Date(Date.parse(dayAt(now)) + 86_400_000).toISOString(),
  };
}

export function generationUsageReport(
  file: string,
  scope: ProjectScope,
  now = Date.now(),
) {
  return withIdentityDatabase(file, true, (db) => {
    const { workspace, project, token } = scope;
    const user = requireIdentityProject(db, token, workspace, project);
    const model = profile(db);
    const usage = available(db, workspace, project, user, model.model, now);
    const runs = db
      .prepare(
        `SELECT request_id AS requestId, day, profile_id AS profileId, profile_revision AS profileRevision,
      context_tokens AS contextTokens, reply_tokens AS replyTokens, reserved_tokens AS reservedTokens,
      estimated_prompt_tokens AS estimatedPromptTokens, evidence_included AS evidenceIncluded,
      evidence_omitted AS evidenceOmitted, charged_tokens AS chargedTokens, prompt_tokens AS promptTokens, output_tokens AS outputTokens,
      CASE WHEN status = 'reserved' AND expires_at <= ? THEN 'unknown' ELSE status END AS status
      FROM usage_runs WHERE workspace_id = ? AND project_id = ? AND user_id = ?
      ORDER BY expires_at DESC, request_id LIMIT 20`,
      )
      .all(now, workspace, project, user);
    return { workspace, project, profile: model, ...usage, runs };
  });
}

function blockedBy(usage: ReturnType<typeof available>, reserve: number) {
  if (usage.active >= usage.concurrent)
    return 'Workspace concurrency limit reached.';
  const restricted = Object.entries(usage.remaining).find(
    ([, remaining]) => remaining < reserve,
  );
  return restricted
    ? `Daily ${restricted[0]} token budget cannot reserve ${reserve} tokens. Resets ${usage.resetsAt}.`
    : null;
}

export function previewGeneration(
  file: string,
  request: UsageRequest,
  now = Date.now(),
) {
  const { context } = prepareGenerationContext(
    request.prompt,
    request.evidence,
    request.contextTokens,
    request.replyTokens,
  );
  return withIdentityDatabase(file, true, (db) => {
    const { workspace, project, token } = request;
    const user = requireIdentityProject(db, token, workspace, project);
    const selected = profile(db);
    const usage = available(db, workspace, project, user, selected.model, now);
    return {
      profile: selected,
      context,
      ...usage,
      reserveTokens: selected.contextTokens,
      blockedBy: blockedBy(usage, selected.contextTokens),
    };
  });
}

export async function generateWithUsage(
  file: string,
  request: UsageRequest,
  provider: ModelProvider,
  clock: () => number = Date.now,
) {
  const { workspace, project, token, signal } = request;
  const contextPlan = prepareGenerationContext(
    request.prompt,
    request.evidence,
    request.contextTokens,
    request.replyTokens,
  );
  const id = request.requestId ?? randomUUID();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id))
    throw new Error('Provide a lowercase UUID as the request ID.');
  signal?.throwIfAborted();
  const reservation = await withIdentityDatabase(file, false, (db) =>
    identityTransaction(db, () => {
      signal?.throwIfAborted();
      const user = requireIdentityProject(db, token, workspace, project);
      const model = profile(db);
      const now = clock();
      if (
        db
          .prepare(
            'SELECT 1 FROM usage_runs WHERE workspace_id = ? AND user_id = ? AND request_id = ?',
          )
          .get(workspace, user, id)
      )
        throw new Error('This request ID has already been used.');
      db.prepare(
        `UPDATE usage_runs SET status = 'unknown'
      WHERE workspace_id = ? AND status = 'reserved' AND expires_at <= ?`,
      ).run(workspace, now);
      const usage = available(db, workspace, project, user, model.model, now);
      const blocked = blockedBy(usage, model.contextTokens);
      if (blocked) throw new Error(blocked);
      const { context } = contextPlan;
      db.prepare(
        `INSERT INTO usage_runs (
      workspace_id, project_id, user_id, request_id, profile_id, profile_revision, model, day, expires_at,
      context_tokens, reply_tokens, estimated_prompt_tokens, evidence_included, evidence_omitted,
      reserved_tokens, charged_tokens, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved')`,
      ).run(
        workspace,
        project,
        user,
        id,
        model.id,
        model.revision,
        model.model,
        dayAt(now),
        now + leaseMs,
        context.contextTokens,
        context.replyTokens,
        context.estimatedPromptTokens,
        context.included.length,
        context.omitted.length,
        model.contextTokens,
        model.contextTokens,
      );
      return { model, user };
    }),
  );
  async function settle(
    status: 'completed' | 'cancelled' | 'unknown',
    prompt: number | null,
    output: number | null,
  ) {
    return withIdentityDatabase(file, false, (db) => {
      const changed = db
        .prepare(
          `UPDATE usage_runs SET status = ?, prompt_tokens = ?, output_tokens = ?,
        charged_tokens = COALESCE(? + ?, reserved_tokens)
        WHERE workspace_id = ? AND user_id = ? AND request_id = ? AND status = 'reserved' AND expires_at > ?`,
        )
        .run(
          status,
          prompt,
          output,
          prompt,
          output,
          workspace,
          reservation.user,
          id,
          clock(),
        );
      return changed.changes === 1;
    });
  }
  const deadline = AbortSignal.timeout(90_000);
  const providerSignal = signal
    ? AbortSignal.any([signal, deadline])
    : deadline;
  let result;
  try {
    providerSignal.throwIfAborted();
    result = await provider.generate({
      model: reservation.model.model,
      prompt: contextPlan.prepared,
      maxTokens: request.replyTokens,
      signal: providerSignal,
      onText: request.onText,
    });
    providerSignal.throwIfAborted();
    const { promptTokens, outputTokens } = result.usage;
    if (
      result.model !== reservation.model.model ||
      [promptTokens, outputTokens].some(
        (value) => !Number.isSafeInteger(value) || value < 0,
      ) ||
      outputTokens > request.replyTokens ||
      promptTokens + outputTokens > reservation.model.contextTokens
    )
      throw new Error(
        'Provider usage was invalid or exceeded the verified model bounds.',
      );
  } catch (error) {
    await settle(signal?.aborted ? 'cancelled' : 'unknown', null, null);
    throw error;
  }
  const { promptTokens, outputTokens } = result.usage;
  if (!(await settle('completed', promptTokens, outputTokens)))
    throw new Error(
      'The model reservation expired. The full token reserve remains charged.',
    );
  if (promptTokens > contextPlan.context.inputBudget)
    throw new Error(
      'Provider prompt tokens exceeded the planned input budget. Usage was recorded; shorten the request before retrying.',
    );
  return {
    ...result,
    requestId: id,
    profile: reservation.model,
    context: contextPlan.context,
    chargedTokens: promptTokens + outputTokens,
  };
}
