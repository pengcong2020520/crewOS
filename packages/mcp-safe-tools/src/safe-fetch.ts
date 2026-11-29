import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import ipaddr from 'ipaddr.js';

export interface ResolvedAddress { address: string; family: 4 | 6 }
export type AddressResolver = (hostname: string) => Promise<ResolvedAddress[]>;
const defaultResolver: AddressResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, order: 'verbatim' });
  return records.map((record) => ({ address: record.address, family: record.family as 4 | 6 }));
};

export function isPublicAddress(value: string): boolean {
  try {
    const parsed = ipaddr.parse(value);
    if (parsed instanceof ipaddr.IPv6 && parsed.isIPv4MappedAddress()) return isPublicAddress(parsed.toIPv4Address().toString());
    return parsed.range() === 'unicast';
  } catch { return false; }
}

export async function resolvePublicTarget(input: string, resolver: AddressResolver = defaultResolver): Promise<{ url: URL; address: ResolvedAddress }> {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('SAFE_FETCH_URL_DENIED');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const literalKind = ipaddr.isValid(hostname) ? ipaddr.parse(hostname).kind() : null;
  const addresses = literalKind
    ? [{ address: hostname, family: literalKind === 'ipv4' ? 4 as const : 6 as const }]
    : await resolver(hostname);
  if (!addresses.length || addresses.some((record) => !isPublicAddress(record.address))) throw new Error('SAFE_FETCH_ADDRESS_DENIED');
  return { url, address: addresses[0]! };
}

export interface SafeFetchResult { status: number; contentType: string; body: Buffer; finalUrl: string }
export interface SafeFetchOptions { resolver?: AddressResolver; timeoutMs?: number; maxBytes?: number; maxRedirects?: number; signal?: AbortSignal }

export async function safePublicFetch(input: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const maxRedirects = options.maxRedirects ?? 3;
  const maxBytes = options.maxBytes ?? 2_000_000;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (maxRedirects < 0 || maxBytes <= 0 || timeoutMs <= 0) throw new Error('SAFE_FETCH_INVALID_LIMIT');
  let current = input;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const { url, address } = await resolvePublicTarget(current, options.resolver);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const transport = url.protocol === 'https:' ? https : http;
    const response = await new Promise<{ status: number; location?: string; contentType: string; body: Buffer }>((resolve, reject) => {
      const req = transport.request({
        hostname: address.address,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { host: url.host, accept: '*/*', 'user-agent': 'CrewOS-SafeFetch/0.1' },
        servername: url.protocol === 'https:' ? hostname : undefined,
        signal: options.signal,
        timeout: timeoutMs,
      }, (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        const contentType = String(res.headers['content-type'] ?? 'application/octet-stream');
        if (status >= 300 && status < 400 && location) {
          res.destroy();
          resolve({ status, location, contentType, body: Buffer.alloc(0) });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) req.destroy(new Error('SAFE_FETCH_SIZE_LIMIT'));
          else chunks.push(chunk);
        });
        res.on('end', () => resolve({ status, contentType, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('SAFE_FETCH_TIMEOUT')));
      req.on('error', reject);
      req.end();
    });
    if (response.location) {
      if (hop === maxRedirects) throw new Error('SAFE_FETCH_REDIRECT_LIMIT');
      current = new URL(response.location, url).toString();
      continue;
    }
    return { status: response.status, contentType: response.contentType, body: response.body, finalUrl: url.toString() };
  }
  throw new Error('SAFE_FETCH_REDIRECT_LIMIT');
}
