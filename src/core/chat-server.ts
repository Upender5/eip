import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import path from 'node:path';
import {
  beginChatTurn,
  ChatProblem,
  createChatThread,
  finishChatTurn,
  listChatThreads,
  readChatThread,
  type ChatMode,
  type ChatScope,
} from './chat-store.js';
import { chatBuild } from './chat-build.js';
import { localRequest, localResponseHeaders } from './dashboard-server.js';
import { generateWithUsage } from './generation-usage.js';
import { getIdentityProject, listIdentityProjects } from './identity-store.js';
import {
  CONTEXT_TOKENS,
  MAX_PROMPT_BYTES,
  type ModelProvider,
} from './model-provider.js';
import { ollamaModelProvider } from './ollama.js';
import { secretLines } from './quality-review.js';
import { analyzeRepository } from './repository-analysis.js';
import {
  inspectUnlinkedPath,
  isSameFilesystemEntry,
  resolveRepositoryDirectory,
} from './repository-path.js';

export interface ChatBinding {
  workspace: string;
  project: string;
  root: string;
  inventoryBuild?: true;
}
const identifier = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const bodyLimit = 8192;
const replyByteLimit = 16 * 1024;
const routes =
  /^\/api\/chat\/([a-z0-9-]{1,48})\/([a-z0-9-]{1,48})\/threads(?:\/([a-f0-9-]{36})(\/turns)?)?$/u;
const buildRoutes =
  /^\/api\/chat\/([a-z0-9-]{1,48})\/([a-z0-9-]{1,48})\/threads\/([a-f0-9-]{36})\/builds(?:\/([a-f0-9-]{36})\/(apply|rollback))?$/u;

export function validateChatBindings(value: unknown): ChatBinding[] {
  if (!Array.isArray(value) || !value.length || value.length > 32)
    throw new Error(
      'Configure a JSON array containing 1 to 32 repository bindings.',
    );
  const keys = new Set<string>();
  return (value as unknown[]).map((item) => {
    if (!item || typeof item !== 'object')
      throw new Error('Invalid chat repository binding.');
    const { workspace, project, root, inventoryBuild } =
      item as Partial<ChatBinding>;
    if (
      typeof workspace !== 'string' ||
      !identifier.test(workspace) ||
      typeof project !== 'string' ||
      !identifier.test(project) ||
      typeof root !== 'string' ||
      !path.isAbsolute(root) ||
      /\p{Cc}/u.test(root) ||
      (process.platform === 'win32' &&
        !/^[a-z]:\\/iu.test(path.normalize(root))) ||
      Object.keys(item).some(
        (key) =>
          !['workspace', 'project', 'root', 'inventoryBuild'].includes(key),
      ) ||
      (Object.hasOwn(item, 'inventoryBuild') && inventoryBuild !== true)
    )
      throw new Error(
        'A binding needs workspace, project, and an absolute local repository path.',
      );
    const key = workspace + '/' + project;
    if (keys.has(key)) throw new Error('Duplicate chat project binding.');
    keys.add(key);
    return {
      workspace,
      project,
      root,
      ...(inventoryBuild && { inventoryBuild }),
    };
  });
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(
    status,
    localResponseHeaders('application/json; charset=utf-8'),
  );
  res.end(JSON.stringify(data));
}

function publicProblem(error: unknown) {
  if (error instanceof ChatProblem) return error;
  const message = error instanceof Error ? error.message : '';
  if (message === 'A valid EIP identity token is required.')
    return new ChatProblem(401, message);
  if (message === 'Project is unavailable.')
    return new ChatProblem(404, message);
  if (message === 'Only workspace owners can manage builds.')
    return new ChatProblem(403, message);
  if (
    (error instanceof Error && error.name === 'TimeoutError') ||
    /^Ollama timed out\b/u.test(message)
  )
    return new ChatProblem(504, 'The operation reached its time limit.');
  if (/^(Daily |Workspace concurrency limit)/u.test(message))
    return new ChatProblem(429, message);
  if (/^(Prompt is too large|Provide a nonblank prompt)/u.test(message))
    return new ChatProblem(400, message);
  return new ChatProblem(
    503,
    'The local service could not finish. Check Ollama, repository access and controller status.',
  );
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (
    req.headers['content-encoding'] ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(
      req.headers['content-type'] ?? '',
    )
  )
    throw new ChatProblem(415, 'Send UTF-8 JSON.');
  if (Number(req.headers['content-length']) > bodyLimit)
    throw new ChatProblem(413, 'Request body is too large.');
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req.iterator({
    destroyOnReturn: false,
  }) as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > bodyLimit)
      throw new ChatProblem(413, 'Request body is too large.');
    parts.push(part);
  }
  try {
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)),
    ) as unknown;
  } catch {
    throw new ChatProblem(400, 'Invalid JSON request.');
  }
}

function validatedTurn(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ChatProblem(400, 'Invalid chat request.');
  const data = value as {
    id?: unknown;
    message?: unknown;
    mode?: unknown;
    includeRepository?: unknown;
  };
  if (
    Object.keys(data).length !== 4 ||
    typeof data.id !== 'string' ||
    !uuid.test(data.id) ||
    typeof data.message !== 'string' ||
    !data.message.trim() ||
    Buffer.byteLength(data.message) > MAX_PROMPT_BYTES ||
    /\p{Cc}/u.test(data.message.replace(/[\n\r\t]/gu, '')) ||
    (data.mode !== 'ask' && data.mode !== 'scan') ||
    typeof data.includeRepository !== 'boolean'
  )
    throw new ChatProblem(
      400,
      'Provide a request UUID, mode, evidence flag and message up to 1,024 UTF-8 bytes.',
    );
  return {
    id: data.id,
    message: data.message.trim(),
    mode: data.mode as ChatMode,
    includeRepository: data.includeRepository,
  };
}

function prefix(value: string, bytes: number) {
  let result = '';
  for (const character of value) {
    if (Buffer.byteLength(result + character) > bytes) break;
    result += character;
  }
  return result;
}

async function repositoryEvidence(
  binding: { root: string; identity: { dev: number; ino: number } },
  signal: AbortSignal,
) {
  const check = async () => {
    if (
      !isSameFilesystemEntry(
        binding.identity,
        await inspectUnlinkedPath(binding.root),
      )
    )
      throw new ChatProblem(
        503,
        'The configured repository changed. Check the local binding.',
      );
  };
  await check();
  const report = await analyzeRepository(binding.root, {
    maxEntries: 2000,
    signal,
  });
  await check();
  return {
    complete: report.complete,
    files: report.structure.fileCount,
    warnings: report.warnings.length,
    signalCount: report.signals.length,
    manifests: report.signals.slice(0, 8).map(({ technology, manifest }) => ({
      technology,
      manifest: secretLines(manifest).length
        ? '[redacted path]'
        : prefix(manifest, 220),
    })),
  };
}

type Evidence = Awaited<ReturnType<typeof repositoryEvidence>>;

function scanText(evidence: Evidence) {
  const technologies = [
    ...new Set(evidence.manifests.map((item) => item.technology)),
  ].join(', ');
  return (
    `${evidence.complete ? 'Repository analysis complete.' : 'Repository analysis is partial.'}\n` +
    `${evidence.files} files discovered. ${evidence.warnings} warnings. ${evidence.signalCount} technology signals.\n` +
    (technologies
      ? `Detected ${technologies}.`
      : 'No supported technology signals detected.')
  );
}

export async function createChatServer(
  file: string,
  bindings: ChatBinding[],
  provider: ModelProvider = ollamaModelProvider,
  auditRoot?: string,
) {
  const roots = new Map(
    await Promise.all(
      validateChatBindings(bindings).map(async (item) => {
        const root = await resolveRepositoryDirectory(item.root);
        return [
          item.workspace + '/' + item.project,
          {
            root,
            inventoryBuild: item.inventoryBuild,
            identity: await inspectUnlinkedPath(root),
          },
        ] as const;
      }),
    ),
  );
  const audit = auditRoot
    ? {
        root: path.resolve(auditRoot),
        identity: await inspectUnlinkedPath(path.resolve(auditRoot)),
      }
    : undefined;
  const within = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      !path.isAbsolute(relative) &&
      relative !== '..' &&
      !relative.startsWith('..' + path.sep)
    );
  };
  for (const binding of roots.values()) {
    if (
      audit &&
      (!audit.identity.isDirectory() ||
        within(binding.root, audit.root) ||
        within(audit.root, binding.root))
    )
      throw new Error(
        'Choose a separate existing private audit directory outside all project repositories.',
      );
    if (
      binding.inventoryBuild &&
      (!audit ||
        [...roots.values()].some(
          (other) =>
            other !== binding &&
            (within(binding.root, other.root) ||
              within(other.root, binding.root)),
        ))
    )
      throw new Error(
        'Browser builds require an audit directory and a repository binding that does not overlap another project.',
      );
  }
  const assets = new Map(
    await Promise.all(
      [
        ['/', 'chat.html', 'text/html; charset=utf-8'],
        ['/chat.css', 'chat.css', 'text/css; charset=utf-8'],
        ['/chat.js', 'chat.js', 'text/javascript; charset=utf-8'],
      ].map(
        async ([url, name, type]) =>
          [
            url!,
            {
              type: type!,
              bytes: await readFile(
                new URL('../../dashboard/' + name, import.meta.url),
              ),
            },
          ] as const,
      ),
    ),
  );
  let active = 0;
  const server = createServer(
    { headersTimeout: 5000, requestTimeout: 10000, maxHeaderSize: 8192 },
    (req, res) => {
      const abort = new AbortController();
      res.once('close', () => abort.abort());
      const signal = AbortSignal.any([
        abort.signal,
        AbortSignal.timeout(110_000),
      ]);
      async function event(data: unknown) {
        signal.throwIfAborted();
        if (!res.write(JSON.stringify(data) + '\n'))
          await once(res, 'drain', { signal });
      }
      async function route() {
        const address = server.address();
        if (
          !address ||
          typeof address === 'string' ||
          !localRequest(req, address.port)
        )
          throw new ChatProblem(403, 'Use the local chat address.');
        const url = req.url ?? '';
        const method = req.method;
        if (
          method === 'GET' &&
          (req.headers['transfer-encoding'] ||
            Number(req.headers['content-length'] ?? '0') > 0)
        )
          throw new ChatProblem(400, 'GET requests do not accept a body.');
        const asset = assets.get(url);
        if (asset && method === 'GET') {
          res.writeHead(200, localResponseHeaders(asset.type));
          res.end(asset.bytes);
          return;
        }
        if (url === '/healthz' && method === 'GET')
          return json(res, 200, { status: 'ok' });
        const token = req.headers.authorization?.startsWith('Bearer ')
          ? req.headers.authorization.slice(7)
          : undefined;
        if (url === '/api/chat/projects' && method === 'GET') {
          const report = await listIdentityProjects(file, token);
          return json(res, 200, {
            ...report,
            projects: report.projects.map((p) => ({
              ...p,
              repositoryConfigured: roots.has(p.workspace + '/' + p.id),
              ...(p.access === 'owner' &&
                roots.get(p.workspace + '/' + p.id)?.inventoryBuild && {
                  inventoryBuild: true,
                }),
            })),
          });
        }
        const buildMatch = buildRoutes.exec(url);
        if (buildMatch) {
          const [, workspace, project, thread, id, action] = buildMatch;
          if (
            !workspace ||
            !identifier.test(workspace) ||
            !project ||
            !identifier.test(project) ||
            !thread ||
            !uuid.test(thread) ||
            (id && !uuid.test(id))
          )
            throw new ChatProblem(404, 'Chat endpoint unavailable.');
          if (method !== 'POST' && (method !== 'GET' || id))
            throw new ChatProblem(405, 'Method unavailable.');
          const access = await getIdentityProject(
            file,
            token,
            workspace,
            project,
          );
          if (access.access !== 'owner')
            throw new ChatProblem(
              403,
              'Only workspace owners can manage builds.',
            );
          const binding = roots.get(workspace + '/' + project);
          if (!binding?.inventoryBuild || !audit)
            throw new ChatProblem(409, 'Builds are disabled for this project.');
          if (active >= 4)
            throw new ChatProblem(
              429,
              'The local chat is busy. Try again shortly.',
            );
          active++;
          try {
            const result = await chatBuild(
              file,
              { workspace, project, token },
              thread,
              binding,
              audit,
              {
                method,
                id,
                action,
                body: method === 'POST' ? await readJson(req) : undefined,
              },
              AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            );
            return json(res, result.status, result.body);
          } finally {
            active--;
          }
        }
        const match = routes.exec(url);
        if (!match) throw new ChatProblem(404, 'Chat endpoint unavailable.');
        const [, workspace, project, thread, turns] = match;
        if (
          !workspace ||
          !identifier.test(workspace) ||
          !project ||
          !identifier.test(project) ||
          (thread && !uuid.test(thread))
        )
          throw new ChatProblem(404, 'Chat endpoint unavailable.');
        const scope: ChatScope = { workspace, project, token };
        if (!thread && method === 'GET')
          return json(res, 200, {
            threads: await listChatThreads(file, scope),
          });
        if (!thread && method === 'POST') {
          const body = await readJson(req);
          if (
            !body ||
            typeof body !== 'object' ||
            Array.isArray(body) ||
            Object.keys(body).length
          )
            throw new ChatProblem(
              400,
              'Send an empty JSON object to create a conversation.',
            );
          return json(res, 201, await createChatThread(file, scope));
        }
        if (thread && !turns && method === 'GET')
          return json(res, 200, await readChatThread(file, scope, thread));
        if (!thread || !turns || method !== 'POST')
          throw new ChatProblem(405, 'Method unavailable.');
        const request = validatedTurn(await readJson(req));
        const binding = roots.get(workspace + '/' + project);
        if (active >= 4)
          throw new ChatProblem(
            429,
            'The local chat is busy. Try again shortly.',
          );
        active++;
        try {
          signal.throwIfAborted();
          const recent = await beginChatTurn(file, scope, thread, request);
          let evidence: Evidence | null = null;
          let saved = false;
          try {
            res.writeHead(
              200,
              localResponseHeaders('application/x-ndjson; charset=utf-8'),
            );
            await event({ type: 'started', id: request.id });
            if (request.mode === 'scan' || request.includeRepository) {
              if (!binding)
                throw new ChatProblem(
                  409,
                  'No repository is configured for this project.',
                );
              evidence = await repositoryEvidence(
                binding,
                AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
              );
              await event({ type: 'evidence', evidence });
            }
            let answer: string;
            let detail = null;
            let usage = null;
            if (request.mode === 'scan' && evidence) {
              answer = scanText(evidence);
            } else {
              const context = [
                ...(evidence
                  ? [
                      scanText(evidence),
                      ...evidence.manifests.map(
                        (item) =>
                          item.technology + ' manifest ' + item.manifest,
                      ),
                    ]
                  : []),
                ...recent.map((turn) =>
                  prefix(`Earlier turn: ${turn.message} / ${turn.answer}`, 220),
                ),
              ];
              let streamedBytes = 0;
              const result = await generateWithUsage(
                file,
                {
                  ...scope,
                  requestId: request.id,
                  prompt: request.message,
                  evidence: context,
                  contextTokens: CONTEXT_TOKENS,
                  replyTokens: 256,
                  signal,
                  onText: async (text) => {
                    streamedBytes += Buffer.byteLength(text);
                    if (streamedBytes > replyByteLimit)
                      throw new ChatProblem(
                        413,
                        'The reply exceeded its size limit.',
                      );
                    await event({ type: 'delta', text });
                  },
                },
                provider,
              );
              if (Buffer.byteLength(result.text) > replyByteLimit)
                throw new ChatProblem(
                  413,
                  'The reply exceeded its size limit.',
                );
              answer = result.text;
              usage = {
                chargedTokens: result.chargedTokens,
                context: result.context,
              };
              if (result.finishReason === 'length')
                detail = 'Reply reached its token limit.';
            }
            signal.throwIfAborted();
            await finishChatTurn(
              file,
              request.id,
              'completed',
              answer,
              evidence,
              detail,
            );
            saved = true;
            await event({ type: 'done', answer, detail, usage });
          } catch (error) {
            if (saved) return;
            const failure = publicProblem(error);
            const status = abort.signal.aborted ? 'cancelled' : 'failed';
            const detail =
              status === 'cancelled'
                ? 'Stopped before completion.'
                : failure.message;
            await finishChatTurn(
              file,
              request.id,
              status,
              null,
              evidence,
              detail,
            );
            if (!res.destroyed && !signal.aborted)
              await event({ type: 'failed', detail });
          } finally {
            if (!res.destroyed) res.end();
          }
        } finally {
          active--;
        }
      }
      void route().catch((error: unknown) => {
        if (res.destroyed) return;
        if (!res.headersSent) {
          req.resume();
          const problem = publicProblem(error);
          json(res, problem.status, { error: problem.message });
        } else res.end();
      });
    },
  );
  server.maxConnections = 48;
  server.keepAliveTimeout = 2000;
  return server;
}
