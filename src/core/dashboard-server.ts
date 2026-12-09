import { readFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { analyzeRepository } from './repository-analysis.js';
import { secretLines } from './quality-review.js';
import { describeRun } from './orchestration.js';
import { openRunState } from './orchestration-state.js';
import { compareChoices, readLocalJson } from './project-knowledge.js';
import {
  dashboardUser,
  type DashboardConfig,
  type DashboardProject,
} from './dashboard-config.js';

const staticFiles = [
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/dashboard.css', 'dashboard.css', 'text/css; charset=utf-8'],
  ['/dashboard.js', 'dashboard.js', 'text/javascript; charset=utf-8'],
] as const;

function send(
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  contentType = 'application/json; charset=utf-8',
) {
  res.writeHead(status, localResponseHeaders(contentType));
  res.end(body);
}

export function localResponseHeaders(contentType: string) {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Security-Policy':
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}

function json(res: ServerResponse, status: number, value: unknown) {
  send(res, status, JSON.stringify(value));
}

function problem(res: ServerResponse, status: number, error: string) {
  json(res, status, { error });
}

export function localRequest(req: IncomingMessage, port: number) {
  const matches = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const host = req.headers.host ?? '';
  return (
    matches.has(host) &&
    (req.headers.origin === undefined ||
      req.headers.origin === 'http://' + host) &&
    req.headers['sec-fetch-site'] !== 'cross-site'
  );
}

async function viewProject(
  project: DashboardProject,
  view: string,
  signal: AbortSignal,
) {
  if (view === 'analysis') {
    const result = await analyzeRepository(project.root, {
      maxEntries: 2000,
      signal,
    });
    return {
      complete: result.complete,
      warningCount: result.warnings.length,
      fileCount: result.structure.fileCount,
      evidenceCount: result.signals.length,
      evidence: result.signals
        .slice(0, 100)
        .map(({ technology, manifest }) => ({
          technology,
          manifest: secretLines(manifest).length ? '[redacted path]' : manifest,
        })),
    };
  }
  if (view === 'workflow') {
    if (!project.workflow) return null;
    const store = await openRunState(project.root, project.workflow);
    const report = describeRun(await store.read());
    return {
      objective: report.objective,
      status: report.status,
      tasks: report.tasks.map(
        ({ id, state, durationMs, attempts, failure, output }) => ({
          id,
          state,
          durationMs,
          attempts,
          failure,
          needsAttention: output?.needsAttention ?? false,
        }),
      ),
    };
  }
  if (!project.requirements) return null;
  const report = compareChoices(await readLocalJson(project.requirements));
  return {
    objective: report.objective,
    category: report.category,
    asOf: report.asOf,
    decision: report.decision,
    leaders: report.leaders,
    preference: report.preference,
    alternatives: report.alternatives.map(
      ({
        id,
        name,
        score,
        eligibility,
        confidence,
        lifecycle,
        provenance,
        reviewStatus,
        reasons,
      }) => ({
        id,
        name,
        score,
        eligibility,
        confidence,
        lifecycle,
        provenance,
        reviewStatus,
        reasons,
      }),
    ),
  };
}

export async function createDashboardServer(config: DashboardConfig) {
  const assets = new Map(
    await Promise.all(
      staticFiles.map(
        async ([url, file, type]) =>
          [
            url as string,
            {
              type,
              body: await readFile(
                new URL('../../dashboard/' + file, import.meta.url),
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
      async function route() {
        const address = server.address();
        if (
          !address ||
          typeof address === 'string' ||
          !localRequest(req, address.port)
        )
          return problem(res, 403, 'Use the local dashboard address.');
        if (
          req.method !== 'GET' ||
          req.headers['transfer-encoding'] ||
          (req.headers['content-length'] &&
            req.headers['content-length'] !== '0')
        )
          return problem(
            res,
            405,
            'The dashboard accepts read-only GET requests.',
          );
        const url = req.url ?? '';
        if (url === '/healthz') return json(res, 200, { status: 'ok' });
        const asset = assets.get(url);
        if (asset) return send(res, 200, asset.body, asset.type);
        if (!url.startsWith('/api/'))
          return problem(res, 404, 'Page unavailable.');
        const user = dashboardUser(config.users, req.headers.authorization);
        if (!user)
          return problem(res, 401, 'A valid dashboard token is required.');
        if (url === '/api/projects')
          return json(res, 200, {
            user: { id: user.id, role: user.role },
            projects: config.projects
              .filter((project) => user.projects.includes(project.id))
              .map(({ id, name }) => ({ id, name })),
          });
        const match =
          /^\/api\/projects\/([a-z0-9-]{1,48})\/(analysis|workflow|recommendations)$/u.exec(
            url,
          );
        if (!match) return problem(res, 404, 'Dashboard view unavailable.');
        const project = config.projects.find(
          ({ id }) => id === match[1] && user.projects.includes(id),
        );
        if (!project) return problem(res, 404, 'Dashboard view unavailable.');
        const view = match[2]!;
        if (view !== 'analysis' && user.role !== 'reviewer')
          return problem(res, 403, 'Reviewer permission is required.');
        if (active >= 2)
          return problem(res, 503, 'Dashboard is busy. Try again shortly.');
        const disconnected = new AbortController();
        const signal = AbortSignal.any([
          disconnected.signal,
          AbortSignal.timeout(20_000),
        ]);
        res.once('close', () => disconnected.abort());
        active++;
        try {
          const result = await viewProject(project, view, signal);
          signal.throwIfAborted();
          if (!result)
            return problem(
              res,
              404,
              'No saved report is configured for this view.',
            );
          return json(res, 200, result);
        } finally {
          active--;
        }
      }
      void route().catch(() => {
        if (!res.headersSent && !res.destroyed)
          problem(
            res,
            503,
            'Project data is unavailable. Check the local dashboard configuration and saved reports.',
          );
      });
    },
  );
  server.maxConnections = 64;
  server.keepAliveTimeout = 2000;
  return server;
}
