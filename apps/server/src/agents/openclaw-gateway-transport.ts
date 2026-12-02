import { createPublicKey, createPrivateKey, randomUUID, sign } from 'node:crypto';
import { readFile, lstat, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { GatewayClient, type GatewayClientRequestOptions, type GatewayClientOptions } from '@openclaw/gateway-client';

export type GatewayEvent = { event: string; payload?: unknown; seq?: number };
export interface GatewayRpc {
  request<T>(method: string, params: unknown, options?: GatewayClientRequestOptions): Promise<T>;
  subscribe(listener: (event: GatewayEvent) => void): () => void;
  connect(): Promise<void>;
}

interface DeviceIdentityFile { deviceId: string; publicKeyPem: string; privateKeyPem: string }
interface DeviceTokenFile { deviceId: string; role: string; token: string; scopes: string[] }

function checkedIdentity(value: unknown): DeviceIdentityFile {
  if (!value || typeof value !== 'object') throw new Error('GATEWAY_IDENTITY_INVALID');
  const item = value as Partial<DeviceIdentityFile>;
  if (!item.deviceId || !item.publicKeyPem || !item.privateKeyPem) throw new Error('GATEWAY_IDENTITY_INVALID');
  const derived = createPublicKey(createPrivateKey(item.privateKeyPem)).export({ type: 'spki', format: 'der' });
  const stated = createPublicKey(item.publicKeyPem).export({ type: 'spki', format: 'der' });
  if (!derived.equals(stated)) throw new Error('GATEWAY_IDENTITY_KEY_MISMATCH');
  return item as DeviceIdentityFile;
}

export class OpenClawGatewayTransport implements GatewayRpc {
  private client?: GatewayClient;
  private connecting?: Promise<void>;
  private readonly listeners = new Set<(event: GatewayEvent) => void>();
  private readonly waiters = new Set<{ resolve: () => void; reject: (error: Error) => void }>();

  constructor(readonly options: { url: string; bootstrapToken: string; identityFile: string;
    deviceTokenFile: string }) {
    let endpoint: URL;
    try { endpoint = new URL(options.url); } catch { throw new Error('GATEWAY_CONFIG_INVALID'); }
    const localPlaintext = endpoint.protocol === 'ws:'
      && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    if (!(endpoint.protocol === 'wss:' || localPlaintext) || endpoint.username || endpoint.password
      || endpoint.hash || !options.bootstrapToken || !path.isAbsolute(options.identityFile)
      || !path.isAbsolute(options.deviceTokenFile)) throw new Error('GATEWAY_CONFIG_INVALID');
  }

  subscribe(listener: (event: GatewayEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async connect(): Promise<void> {
    if (this.client?.connected) return;
    if (this.connecting) return this.connecting;
    if (this.client) return this.waitForConnection();
    this.connecting = this.open().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private waitForConnection(): Promise<void> {
    if (this.client?.connected) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiter = { resolve: () => { clearTimeout(timer); this.waiters.delete(waiter); resolve(); },
        reject: (error: Error) => { clearTimeout(timer); this.waiters.delete(waiter); reject(error); } };
      const timer = setTimeout(() => waiter.reject(new Error('GATEWAY_CONNECT_TIMEOUT')), 20_000);
      timer.unref();
      this.waiters.add(waiter);
      if (this.client?.connected) waiter.resolve();
    });
  }

  private settleWaiters(error?: Error): void {
    for (const waiter of [...this.waiters]) error ? waiter.reject(error) : waiter.resolve();
  }

  private async open(): Promise<void> {
    const identityStat = await lstat(this.options.identityFile);
    if (!identityStat.isFile() || identityStat.isSymbolicLink()
      || (process.platform !== 'win32' && (identityStat.mode & 0o077)))
      throw new Error('GATEWAY_IDENTITY_PERMISSIONS');
    const identity = checkedIdentity(JSON.parse(await readFile(this.options.identityFile, 'utf8')));
    const ready = this.waitForConnection();
    const options: GatewayClientOptions = {
      url: this.options.url, token: this.options.bootstrapToken,
      deviceIdentity: identity, role: 'operator', scopes: ['operator.read', 'operator.write'], caps: ['tool-events'],
      hostDeps: {
        signDevicePayload: (privateKeyPem, payload) => sign(null, Buffer.from(payload, 'utf8'), privateKeyPem).toString('base64url'),
        publicKeyRawBase64UrlFromPem: (publicKeyPem) => {
          const der = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
          if (der.length !== 44) throw new Error('GATEWAY_PUBLIC_KEY_INVALID');
          return der.subarray(-32).toString('base64url');
        },
        loadDeviceAuthToken: async ({ deviceId, role }) => {
          try {
            const tokenStat = await lstat(this.options.deviceTokenFile);
            if (!tokenStat.isFile() || tokenStat.isSymbolicLink()
              || (process.platform !== 'win32' && (tokenStat.mode & 0o077)))
              throw new Error('GATEWAY_TOKEN_PERMISSIONS');
            const stored = JSON.parse(await readFile(this.options.deviceTokenFile, 'utf8')) as DeviceTokenFile;
            return stored.deviceId === deviceId && stored.role === role && typeof stored.token === 'string'
              && Array.isArray(stored.scopes) && stored.scopes.every((scope) => typeof scope === 'string')
              ? { token: stored.token, scopes: stored.scopes } : null;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
          }
        },
        storeDeviceAuthToken: async ({ deviceId, role, token, scopes }) => {
          const target = this.options.deviceTokenFile;
          const temporary = `${target}.${randomUUID()}.tmp`;
          try {
            await writeFile(temporary, JSON.stringify({ deviceId, role, token, scopes }), { mode: 0o600, flag: 'wx' });
            await rename(temporary, target);
          } finally { await rm(temporary, { force: true }); }
        },
        clearDeviceAuthToken: async ({ deviceId, role }) => {
          try {
            const stored = JSON.parse(await readFile(this.options.deviceTokenFile, 'utf8')) as DeviceTokenFile;
            if (stored.deviceId === deviceId && stored.role === role) await rm(this.options.deviceTokenFile, { force: true });
          } catch { /* no token to clear */ }
        },
      },
      onEvent: (event) => {
        for (const listener of this.listeners) listener(event);
      },
      onHelloOk: () => this.settleWaiters(),
      onConnectError: () => this.settleWaiters(new Error('GATEWAY_CONNECT_FAILED')),
      onReconnectPaused: () => this.settleWaiters(new Error('GATEWAY_RECONNECT_PAUSED')),
    };
    const client = new GatewayClient(options);
    this.client = client;
    client.start();
    try {
      await ready;
    } catch (error) {
      await client.stopAndWait();
      this.client = undefined;
      throw error;
    }
  }

  async request<T>(method: string, params: unknown, options?: GatewayClientRequestOptions): Promise<T> {
    const timeout = options?.timeoutMs && options.timeoutMs > 0 ? AbortSignal.timeout(options.timeoutMs) : undefined;
    const signal = options?.signal && timeout ? AbortSignal.any([options.signal, timeout]) : options?.signal ?? timeout;
    signal?.throwIfAborted();
    const connecting = this.connect();
    if (signal) {
      await new Promise<void>((resolve, reject) => {
        const aborted = () => { signal.removeEventListener('abort', aborted); reject(signal.reason); };
        signal.addEventListener('abort', aborted, { once: true });
        connecting.then(() => { signal.removeEventListener('abort', aborted); resolve(); },
          (error: unknown) => { signal.removeEventListener('abort', aborted); reject(error); });
        if (signal.aborted) aborted();
      });
    } else await connecting;
    // A shared reconnect may finish after this caller has cancelled. Never
    // dispatch its RPC once its own wait or deadline has ended.
    signal?.throwIfAborted();
    return this.client!.request<T>(method, params, { ...options, ...(signal ? { signal } : {}) });
  }

  async close(): Promise<void> {
    this.settleWaiters(new Error('GATEWAY_CLOSED'));
    await this.client?.stopAndWait();
    this.client = undefined;
  }
}
