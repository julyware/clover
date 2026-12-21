/**
 * Auth BFF routes.
 *
 * Web/Desktop call these endpoints on the local server; the local server
 * performs the device-flow and proxies /api/auth/profile against julyware.com.
 * Tokens are encrypted at rest so a browser-side SameSite policy never needs
 * to carry the cloud JWT across sites.
 */
import express from 'express';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const AUTH_ORIGIN = 'https://julyware.com';
const SIGN_IN_URL = `${AUTH_ORIGIN}/clover/signin/`;
const TOKEN_TTL_MS = 5 * 60 * 1000;

interface PendingLogin {
  state: string;
  deviceCode: string;
  codeVerifier: string;
  platform: string;
  version: string;
  createdAt: number;
}

const pending = new Map<string, PendingLogin>();

function base64url(value: Buffer): string {
  return value.toString('base64url');
}

function keyFor(dir: string): Buffer {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'auth.key');
  if (existsSync(path)) return readFileSync(path);
  const key = randomBytes(32);
  writeFileSync(path, key, { mode: 0o600 });
  return key;
}

// Wire-compatible with server-rust's auth.rs: HMAC-SHA256 keystream + tag,
// hex-encoded `nonce:tag:cipher`. Both servers read/write the same
// ~/.clover/auth.token.enc so Desktop and Web share one login session.
function keystream(key: Buffer, nonce: Buffer, len: number): Buffer {
  const out = Buffer.alloc(len);
  let offset = 0;
  let counter = 0n;
  while (offset < len) {
    const counterBuf = Buffer.alloc(8);
    counterBuf.writeBigUInt64LE(counter);
    const block = createHmac('sha256', key).update(nonce).update(counterBuf).digest();
    block.copy(out, offset);
    offset += block.length;
    counter += 1n;
  }
  return out;
}

function tagFor(key: Buffer, nonce: Buffer, cipher: Buffer): Buffer {
  return createHmac('sha256', key).update(nonce).update(cipher).digest();
}

function encrypt(text: string, key: Buffer): string {
  const nonce = randomBytes(16);
  const plaintext = Buffer.from(text, 'utf8');
  const stream = keystream(key, nonce, plaintext.length);
  const cipher = Buffer.from(plaintext.map((b, i) => b ^ stream[i]));
  return [nonce, tagFor(key, nonce, cipher), cipher].map(b => b.toString('hex')).join(':');
}

function decrypt(payload: string, key: Buffer): string | null {
  try {
    const [nonceHex, tagHex, dataHex] = payload.split(':');
    const nonce = Buffer.from(nonceHex, 'hex');
    const tag = Buffer.from(tagHex, 'hex');
    const cipher = Buffer.from(dataHex, 'hex');
    const expected = tagFor(key, nonce, cipher);
    if (tag.length !== expected.length || !timingSafeEqual(tag, expected)) return null;
    const stream = keystream(key, nonce, cipher.length);
    return Buffer.from(cipher.map((b, i) => b ^ stream[i])).toString('utf8');
  } catch {
    return null;
  }
}

async function postJson<T>(path: string, body: unknown, token?: string): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const response = await fetch(`${AUTH_ORIGIN}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Auth request failed: ${response.status}`);
  return response.json() as Promise<T>;
}

export interface AuthServices {
  /** Directory holding the encrypted token + key (typically ~/.clover). */
  stateDir: string;
}

export function setupAuthRoutes(app: express.Application, services: AuthServices): void {
  const { stateDir } = services;
  const key = keyFor(stateDir);
  const tokenPath = join(stateDir, 'auth.token.enc');

  const readToken = (): string | null =>
    existsSync(tokenPath) ? decrypt(readFileSync(tokenPath, 'utf8'), key) : null;
  const writeToken = (token: string): void =>
    writeFileSync(tokenPath, encrypt(token, key), { mode: 0o600 });
  const clearToken = (): void => {
    if (existsSync(tokenPath)) unlinkSync(tokenPath);
  };

  app.use('/api/auth', express.json());

  app.post('/api/auth/login/start', async (req, res) => {
    const platform = typeof req.body?.platform === 'string' ? req.body.platform : 'Web';
    const version = typeof req.body?.version === 'string' ? req.body.version : '';
    try {
      const codeVerifier = base64url(randomBytes(32));
      const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
      const transaction = await postJson<{
        transactionId: string;
        deviceCode: string;
        verificationUri: string;
        expiresIn: number;
        interval: number;
      }>('/api/auth/desktop/transactions', { codeChallenge });

      const state = transaction.transactionId;
      pending.set(state, {
        state,
        deviceCode: transaction.deviceCode,
        codeVerifier,
        platform,
        version,
        createdAt: Date.now(),
      });
      for (const [id, item] of pending) {
        if (Date.now() - item.createdAt > TOKEN_TTL_MS) pending.delete(id);
      }

      const url = new URL(SIGN_IN_URL);
      url.searchParams.set('platform', platform);
      url.searchParams.set('state', state);
      url.searchParams.set('version', version);
      res.json({ state, url: url.href });
    } catch (error) {
      console.error('login/start failed:', error);
      res.status(502).json({ error: (error as Error).message });
    }
  });

  app.get('/api/auth/login/status', async (req, res) => {
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const item = pending.get(state);
    if (!item) {
      res.status(404).json({ status: 'unknown' });
      return;
    }
    try {
      const status = await postJson<{ status: string }>('/api/auth/desktop/transactions/status', {
        deviceCode: item.deviceCode,
      });
      if (status.status !== 'approved') {
        res.json({ status: status.status });
        return;
      }
      const session = await postJson<{ accessToken: string }>('/api/auth/desktop/token', {
        deviceCode: item.deviceCode,
        codeVerifier: item.codeVerifier,
      });
      writeToken(session.accessToken);
      // /api/auth/desktop/token 只返回 token，不带 profile；用 accessToken 再取一次。
      const profileResponse = await fetch(`${AUTH_ORIGIN}/api/auth/profile`, {
        headers: { Authorization: `Bearer ${session.accessToken}`, Accept: 'application/json' },
      });
      const user = profileResponse.ok ? await profileResponse.json() : null;
      pending.delete(state);
      res.json({ status: 'approved', user });
    } catch (error) {
      console.error('login/status failed:', error);
      res.status(502).json({ status: 'error', error: (error as Error).message });
    }
  });

  // Server-side proxy: the browser talks only to this same-origin endpoint,
  // so the cloud JWT never has to survive a cross-site SameSite=Lax request.
  app.get('/api/auth/profile', async (_req, res) => {
    const token = readToken();
    if (!token) {
      res.status(401).json({ message: 'Not signed in' });
      return;
    }
    try {
      const response = await fetch(`${AUTH_ORIGIN}/api/auth/profile`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      });
      const body = await response.text();
      res.status(response.status)
        .type('application/json')
        .send(body || '{}');
    } catch (error) {
      console.error('profile proxy failed:', error);
      res.status(502).json({ error: (error as Error).message });
    }
  });

  app.post('/api/auth/logout', async (_req, res) => {
    clearToken();
    res.json({ ok: true });
  });
}
