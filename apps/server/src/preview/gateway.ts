import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { PreviewLease, PreviewLeaseStore } from './lease-store.js';

const leaseHostPattern = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.localhost:(\d{1,5})$/i;
const maxRequestBytes = 1024 * 1024;
const maxResponseBytes = 8 * 1024 * 1024;
function previewCsp(consolePort: number, applicationHtml: boolean): string {
  const ancestors = `frame-ancestors http://127.0.0.1:${consolePort} http://localhost:${consolePort}`;
  if (!applicationHtml) return ["default-src 'none'", "worker-src 'none'", "base-uri 'none'", "form-action 'none'",
    ancestors, 'sandbox'].join('; ');
  return [
    "default-src 'none'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:", "font-src 'self' data:", "connect-src 'self'", "form-action 'self'",
    "base-uri 'none'", "object-src 'none'", "frame-src 'none'", "worker-src 'none'",
    ancestors,
    'sandbox allow-scripts allow-forms allow-same-origin',
  ].join('; ');
}

export function setPreviewHeaders(res: ServerResponse, consolePort: number, applicationHtml = false): void {
  res.setHeader('Content-Security-Policy', previewCsp(consolePort, applicationHtml));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
}

function fail(res: ServerResponse, status: number, code: string): void {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(code);
}

function route(rawUrl: string, rawHost: string | undefined, port: number): { leaseId: string; upstreamPath: string } | undefined {
  const host = leaseHostPattern.exec(rawHost ?? '');
  if (!host || Number(host[2]) !== port) return undefined;
  if (rawUrl.length > 4096 || /[\\\x00-\x1f]/.test(rawUrl) || /%(?:25|2f|5c|00|2e)/i.test(rawUrl)) return undefined;
  const [rawPath, ...query] = rawUrl.split('?');
  if (!rawPath || query.length > 1) return undefined;
  let decoded: string;
  try { decoded = decodeURIComponent(rawPath); } catch { return undefined; }
  const parts = decoded.split('/');
  if (parts[0] !== '' || parts[1] === '' && parts.length > 2 ||
    parts.slice(1).some((part) => part === '..' || part === '.')) return undefined;
  const upstreamPath = `${decoded}${query.length ? `?${query[0]}` : ''}`;
  return { leaseId: host[1]!.toLowerCase(), upstreamPath };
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
  consolePort?: number;
  /** Tests can point the fixed-name container at a local HTTP fixture. Production leaves this unset. */
  upstreamForLease?: (lease: PreviewLease) => { host: string; port: number };
}

export function createPreviewGateway(store: PreviewLeaseStore, options: PreviewGatewayOptions = {}): Server {
  const timeoutMs = options.timeoutMs ?? 5000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) throw new Error('PREVIEW_TIMEOUT_INVALID');
  const consolePort = options.consolePort ?? 4870;
  if (!Number.isSafeInteger(consolePort) || consolePort < 1024 || consolePort > 65535) {
    throw new Error('CREWOS_CONSOLE_PORT_INVALID');
  }
  const server = createServer((req, res) => {
    setPreviewHeaders(res, consolePort);
    void (async () => {
      if (!req.url) return fail(res, 400, 'PREVIEW_BAD_ROUTE');
      if (req.url === '/healthz' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('ok');
        return;
      }
      if (!['GET', 'HEAD', 'POST'].includes(req.method ?? '')) return fail(res, 405, 'PREVIEW_METHOD_DENIED');
      const address = server.address();
      if (!address || typeof address === 'string') return fail(res, 503, 'PREVIEW_NOT_READY');
      const parsed = route(req.url, req.headers.host, address.port);
      if (!parsed) return fail(res, 404, 'PREVIEW_NOT_FOUND');
      const row = store.get(parsed.leaseId);
      const lease = row && store.resolve(row.project_id, parsed.leaseId);
      if (!lease || lease.container_name !== `crewos-preview-${lease.lease_id}`) return fail(res, 404, 'PREVIEW_NOT_FOUND');
      if (req.headers['service-worker'] || ['serviceworker', 'sharedworker', 'worker'].includes(String(req.headers['sec-fetch-dest']))) {
        return fail(res, 403, 'PREVIEW_WORKER_DENIED');
      }
      const current = () => {
        try {
          const active = store.resolve(lease.project_id, parsed.leaseId);
          return !!active && active.container_name === lease.container_name;
        } catch { return false; }
      };
      const upstreamAddress = options.upstreamForLease?.(lease) ?? { host: lease.container_name, port: 8080 };
      if (req.method === 'POST') {
        const origin = req.headers.origin;
        if (origin && origin !== `http://${req.headers.host}`) {
          return fail(res, 403, 'PREVIEW_ORIGIN_DENIED');
        }
      }
      let input: Buffer;
      try { input = req.method === 'POST' ? await body(req) : Buffer.alloc(0); }
      catch { return fail(res, 413, 'PREVIEW_REQUEST_TOO_LARGE'); }
      if (req.method === 'POST') {
        const type = req.headers['content-type'];
        if (type === undefined ? input.length !== 0
          : typeof type !== 'string' || !/^(?:application\/(?:json|x-www-form-urlencoded)|multipart\/form-data)(?:;|$)/i.test(type)) {
          return fail(res, 415, 'PREVIEW_BODY_TYPE_DENIED');
        }
      }
      const headers: Record<string, string> = { host: req.headers.host! };
      if (typeof req.headers.accept === 'string') headers.accept = req.headers.accept.slice(0, 256);
      if (req.method === 'POST' && typeof req.headers['content-type'] === 'string') headers['content-type'] = req.headers['content-type'];
      if (input.length) headers['content-length'] = String(input.length);
      if (!current()) return fail(res, 404, 'PREVIEW_NOT_FOUND');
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
          if (!current()) return fail(res, 404, 'PREVIEW_NOT_FOUND');
          if (type.split(';', 1)[0]?.trim().toLowerCase() === 'text/html') setPreviewHeaders(res, consolePort, true);
          res.statusCode = received.statusCode ?? 502;
          res.setHeader('Content-Type', type);
          if (req.method === 'HEAD') res.end();
          else res.end(Buffer.concat(pieces));
        });
        received.on('error', () => fail(res, 502, 'PREVIEW_UPSTREAM_FAILED'));
      });
      const deadline = setTimeout(() => upstream.destroy(new Error('deadline')), timeoutMs);
      upstream.once('close', () => clearTimeout(deadline));
      upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
      upstream.on('error', () => fail(res, 502, 'PREVIEW_UPSTREAM_FAILED'));
      upstream.end(input);
    })().catch(() => fail(res, 500, 'PREVIEW_INTERNAL_ERROR'));
  });
  return server;
}
