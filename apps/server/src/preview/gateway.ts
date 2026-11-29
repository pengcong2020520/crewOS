import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { PreviewLease, PreviewLeaseStore } from './lease-store.js';

const projectIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxRequestBytes = 1024 * 1024;
const maxResponseBytes = 8 * 1024 * 1024;
const csp = [
  "default-src 'none'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "font-src 'self' data:", "connect-src 'self'", "form-action 'self'",
  "base-uri 'none'", "object-src 'none'", "frame-src 'none'",
  'frame-ancestors http://127.0.0.1:4870 http://localhost:4870',
  'sandbox allow-scripts allow-forms',
].join('; ');

export function setPreviewHeaders(res: ServerResponse): void {
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
}

function fail(res: ServerResponse, status: number, code: string): void {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(code);
}

function route(rawUrl: string): { projectId: string; leaseId: string; upstreamPath: string } | undefined {
  if (rawUrl.length > 4096 || /[\\\x00-\x1f]/.test(rawUrl) || /%(?:2f|5c|00|2e)/i.test(rawUrl)) return undefined;
  const [rawPath, ...query] = rawUrl.split('?');
  if (!rawPath || query.length > 1) return undefined;
  let decoded: string;
  try { decoded = decodeURIComponent(rawPath); } catch { return undefined; }
  const parts = decoded.split('/');
  if (parts.length < 4 || parts[0] !== '' || parts[1] !== 'p' ||
    !projectIdPattern.test(parts[2] ?? '') || !projectIdPattern.test(parts[3] ?? '') ||
    parts.slice(4).some((part) => part === '..' || part === '.')) return undefined;
  const upstreamPath = `/${parts.slice(4).join('/')}${query.length ? `?${query[0]}` : ''}`;
  return { projectId: parts[2]!, leaseId: parts[3]!, upstreamPath };
}

function permittedContentType(value: string): boolean {
  const type = value.split(';', 1)[0]?.trim().toLowerCase();
  return Boolean(type && (/^text\/(?:html|css|plain|javascript)$/.test(type) ||
    /^(?:application\/(?:javascript|json|wasm)|image\/(?:png|jpeg|gif|webp|svg\+xml|x-icon)|font\/(?:woff|woff2))$/.test(type)));
}

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    length += bytes.length;
    if (length > maxRequestBytes) throw new Error('PREVIEW_REQUEST_TOO_LARGE');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export interface PreviewGatewayOptions {
  timeoutMs?: number;
  /** Tests can point the fixed-name container at a local HTTP fixture. Production leaves this unset. */
  upstreamForLease?: (lease: PreviewLease) => { host: string; port: number };
}

export function createPreviewGateway(store: PreviewLeaseStore, options: PreviewGatewayOptions = {}): Server {
  const timeoutMs = options.timeoutMs ?? 5000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) throw new Error('PREVIEW_TIMEOUT_INVALID');
  return createServer((req, res) => {
    setPreviewHeaders(res);
    void (async () => {
      if (!req.url) return fail(res, 400, 'PREVIEW_BAD_ROUTE');
      if (req.url === '/healthz' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('ok');
        return;
      }
      if (!['GET', 'HEAD', 'POST'].includes(req.method ?? '')) return fail(res, 405, 'PREVIEW_METHOD_DENIED');
      const parsed = route(req.url);
      if (!parsed) return fail(res, 404, 'PREVIEW_NOT_FOUND');
      const lease = store.resolve(parsed.projectId, parsed.leaseId);
      if (!lease || lease.container_name !== `crewos-preview-${lease.lease_id}`) return fail(res, 404, 'PREVIEW_NOT_FOUND');
      const upstreamAddress = options.upstreamForLease?.(lease) ?? { host: lease.container_name, port: 8080 };
      if (req.method === 'POST') {
        const origin = req.headers.origin;
        if (origin && !['null', 'http://127.0.0.1:4871', 'http://localhost:4871'].includes(origin)) {
          return fail(res, 403, 'PREVIEW_ORIGIN_DENIED');
        }
        const type = req.headers['content-type'] ?? '';
        if (typeof type !== 'string' || !/^(?:application\/(?:json|x-www-form-urlencoded)|multipart\/form-data)(?:;|$)/i.test(type)) {
          return fail(res, 415, 'PREVIEW_BODY_TYPE_DENIED');
        }
      }
      let input: Buffer;
      try { input = req.method === 'POST' ? await body(req) : Buffer.alloc(0); }
      catch { return fail(res, 413, 'PREVIEW_REQUEST_TOO_LARGE'); }
      const headers: Record<string, string> = { host: `${lease.container_name}:8080` };
      if (typeof req.headers.accept === 'string') headers.accept = req.headers.accept.slice(0, 256);
      if (req.method === 'POST' && typeof req.headers['content-type'] === 'string') headers['content-type'] = req.headers['content-type'];
      if (input.length) headers['content-length'] = String(input.length);
      const upstream = httpRequest({ hostname: upstreamAddress.host, port: upstreamAddress.port, method: req.method,
        path: parsed.upstreamPath, headers, timeout: timeoutMs }, (received) => {
        const type = String(received.headers['content-type'] ?? '');
        if ((received.statusCode ?? 500) >= 300 && (received.statusCode ?? 500) < 400) {
          received.resume(); return fail(res, 502, 'PREVIEW_REDIRECT_DENIED');
        }
        if (!permittedContentType(type)) {
          received.resume(); return fail(res, 502, 'PREVIEW_CONTENT_TYPE_DENIED');
        }
        const pieces: Buffer[] = [];
        let size = 0;
        received.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxResponseBytes) { received.destroy(); fail(res, 502, 'PREVIEW_RESPONSE_TOO_LARGE'); }
          else pieces.push(chunk);
        });
        received.on('end', () => {
          if (res.destroyed || res.writableEnded || size > maxResponseBytes) return;
          res.statusCode = received.statusCode ?? 502;
          res.setHeader('Content-Type', type);
          if (req.method === 'HEAD') res.end();
          else res.end(Buffer.concat(pieces));
        });
        received.on('error', () => fail(res, 502, 'PREVIEW_UPSTREAM_FAILED'));
      });
      upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
      upstream.on('error', () => fail(res, 502, 'PREVIEW_UPSTREAM_FAILED'));
      upstream.end(input);
    })().catch(() => fail(res, 500, 'PREVIEW_INTERNAL_ERROR'));
  });
}
