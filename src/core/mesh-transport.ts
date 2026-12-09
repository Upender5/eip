import { X509Certificate } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, request } from 'node:https';
import { isIPv4 } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import {
  inspectUnlinkedPath,
  isSameFilesystemEntry,
} from './repository-path.js';
import {
  meshClaim,
  meshEntryLimit,
  meshPair,
  meshResult,
  meshTechnologies,
  MeshRequestError,
  validMeshJobId,
  validMeshSecret,
  type MeshEvidence,
} from './mesh-store.js';

const messageLimit = 4096;
const requestLifetime = 5000;
const routes = ['/mesh/v1/pair', '/mesh/v1/claim', '/mesh/v1/result'] as const;

export function meshAddress(value: string) {
  if (
    !isIPv4(value) ||
    !/^(?:127\.0\.0\.1$|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(
      value,
    )
  )
    throw new Error('Use 127.0.0.1 or a private IPv4 address.');
  return value;
}

export function meshEndpoint(value: string) {
  const address = /^https:\/\/([\d.]+):([1-9]\d{0,4})\/?$/u.exec(value);
  if (!address || Number(address[2]) > 65535)
    throw new Error(
      'Use an HTTPS controller URL with a private IPv4 address and explicit port.',
    );
  meshAddress(address[1]!);
  return new URL(value);
}

export async function readMeshFile(path: string, limit: number) {
  const entry = await inspectUnlinkedPath(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > limit)
    throw new Error('Expected a small regular, unlinked mesh file.');
  const handle = await open(path, 'r');
  try {
    if (!isSameFilesystemEntry(entry, await handle.stat()))
      throw new Error('Mesh file changed before it could be read.');
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead > limit) throw new Error('Mesh file exceeds its size limit.');
    if (!isSameFilesystemEntry(entry, await inspectUnlinkedPath(path)))
      throw new Error('Mesh file changed while it was being read.');
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

export function objectWith(
  value: unknown,
  keys: string[],
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

async function readMessage(message: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  if (Number(message.headers['content-length']) > messageLimit)
    throw new MeshRequestError(413, 'Mesh message exceeds its size limit.');
  for await (const chunk of message as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > messageLimit)
      throw new MeshRequestError(413, 'Mesh message exceeds its size limit.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
    ) as unknown;
  } catch {
    throw new MeshRequestError(400, 'Expected a valid UTF-8 JSON message.');
  }
}

function count(value: unknown, max: number) {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= max
  );
}

function validEvidence(value: unknown): value is MeshEvidence {
  return (
    objectWith(value, [
      'fileCount',
      'warningCount',
      'complete',
      'technologies',
    ]) &&
    count(value.fileCount, meshEntryLimit) &&
    count(value.warningCount, meshEntryLimit * 4) &&
    typeof value.complete === 'boolean' &&
    value.complete === (value.warningCount === 0) &&
    Array.isArray(value.technologies) &&
    value.technologies.length <= meshTechnologies.length &&
    new Set(value.technologies).size === value.technologies.length &&
    value.technologies.every((name: unknown) =>
      meshTechnologies.some((known) => name === known),
    )
  );
}

async function route(file: string, input: IncomingMessage) {
  if (input.method !== 'POST' || !routes.some((path) => input.url === path))
    throw new MeshRequestError(404, 'Unknown mesh route.');
  if (input.headers['content-type'] !== 'application/json')
    throw new MeshRequestError(415, 'Expected application/json.');
  const body = await readMessage(input);
  if (input.url === '/mesh/v1/pair') {
    if (!objectWith(body, ['code']) || !validMeshSecret(body.code))
      throw new MeshRequestError(400, 'Invalid invitation format.');
    return meshPair(file, body.code);
  }
  const token = /^Bearer ([0-9a-f]{64})$/u.exec(
    input.headers.authorization ?? '',
  )?.[1];
  if (!token) throw new MeshRequestError(403, 'Worker credential is required.');
  if (input.url === '/mesh/v1/claim') {
    if (!objectWith(body, []))
      throw new MeshRequestError(400, 'Expected an empty claim object.');
    return meshClaim(file, token);
  }
  if (
    !objectWith(body, ['id', 'lease', 'evidence']) ||
    !validMeshJobId(body.id) ||
    !validMeshSecret(body.lease) ||
    (body.evidence !== null && !validEvidence(body.evidence))
  )
    throw new MeshRequestError(
      400,
      'Unexpected fields or invalid mesh evidence.',
    );
  await meshResult(file, token, body.id, body.lease, body.evidence);
  return { accepted: true };
}

export function createMeshController(file: string, cert: Buffer, key: Buffer) {
  const server = createServer(
    {
      cert,
      key,
      minVersion: 'TLSv1.2',
      maxHeaderSize: 4096,
      requestTimeout: requestLifetime,
      headersTimeout: requestLifetime,
      connectionsCheckingInterval: 1000,
      handshakeTimeout: requestLifetime,
    },
    (input, output) => {
      void route(file, input)
        .then(
          (body) => send(output, 200, body),
          (error: unknown) => {
            if (error instanceof MeshRequestError)
              send(output, error.status, { error: error.message });
            else
              send(output, 500, {
                error: 'Controller could not process the mesh request.',
              });
          },
        )
        .catch(() => output.destroy());
    },
  );
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(requestLifetime, (socket) => socket.destroy());
  return server;
}

export class MeshConnectionError extends Error {}

export function meshClient(endpoint: string, certificate: Buffer) {
  const address = meshEndpoint(endpoint);
  const pin = new X509Certificate(certificate).fingerprint256;
  return (
    route: 'pair' | 'claim' | 'result',
    payload: unknown,
    signal?: AbortSignal,
    token?: string,
  ) =>
    new Promise<unknown>((resolve, reject) => {
      const data = JSON.stringify(payload);
      const call = request(
        new URL(`/mesh/v1/${route}`, address),
        {
          method: 'POST',
          agent: false,
          ca: certificate,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2',
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(requestLifetime)])
            : AbortSignal.timeout(requestLifetime),
          checkServerIdentity(hostname, cert) {
            return (
              checkServerIdentity(hostname, cert) ??
              (cert.fingerprint256 === pin
                ? undefined
                : new Error('Controller certificate pin mismatch.'))
            );
          },
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(data),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        },
        (response) => {
          void readMessage(response).then((body) => {
            if (response.statusCode === 200) resolve(body);
            else
              reject(
                new MeshRequestError(
                  response.statusCode ?? 500,
                  `Controller rejected the mesh request (HTTP ${response.statusCode ?? 500}).`,
                ),
              );
          }, reject);
        },
      );
      call.on('error', (error: NodeJS.ErrnoException) => {
        const message =
          'Could not connect to the mesh controller. Check the address, trusted certificate, and network.';
        if (
          [
            'ECONNREFUSED',
            'ECONNRESET',
            'ETIMEDOUT',
            'EHOSTUNREACH',
            'ENETUNREACH',
            'ABORT_ERR',
          ].includes(error.code ?? '')
        )
          reject(new MeshConnectionError(message));
        else reject(new Error(message));
      });
      call.end(data);
    });
}
