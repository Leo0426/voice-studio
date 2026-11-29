import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { startBrowserSession } from './account-routes.mjs';

const startPath = '/api/auth/oidc/start';
const transactionPath = '/api/auth/oidc';
const callbackPath = '/api/auth/oidc/callback';
const completePath = '/api/auth/oidc/complete';
const transactionCookie = '__Secure-voice-oidc-start';
const handoffCookie = '__Secure-voice-oidc-result';
const maxPending = 512;

function fail(status, message) { throw Object.assign(new Error(message), { status }); }

function readHandle(req, name) {
  const prefix = name + '=';
  const matches = (req.headers.cookie ?? '').split(';').map(value => value.trim())
    .filter(value => value.startsWith(prefix));
  const handle = matches.length === 1 ? matches[0].slice(prefix.length) : '';
  return /^[A-Za-z0-9_-]{43}$/.test(handle) ? handle : '';
}

function appendCookie(res, name, path, sameSite, handle, maxAge) {
  res.appendHeader('Set-Cookie', `${name}=${handle}; Path=${path}; Secure; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}`);
}

function usePending(entries, key) {
  const value = entries.get(key);
  entries.delete(key);
  return value?.expiresAt > Date.now() ? value : undefined;
}

function storePending(entries, value) {
  const now = Date.now();
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(key);
  }
  if (entries.size >= maxPending) fail(429, '统一登录请求过多，请稍后重试。');
  const key = randomBytes(32).toString('base64url');
  entries.set(key, value);
  return key;
}

async function connectClient({ issuer, clientId, secretFile, redirectUri }) {
  const [{ connect }, secret] = await Promise.all([import('@auth-center/oidc'), readFile(secretFile, 'utf8')]);
  return connect({ issuer, clientId, clientSecret: secret.trim(), redirectUri });
}

export function createOidcLogin({ origin, issuer, clientId, secretFile, access, connect = connectClient }) {
  if (!origin || !issuer || !clientId || !secretFile) return null;
  const transactions = new Map();
  const handoffs = new Map();
  let connecting;
  function client() {
    connecting ??= connect({ issuer, clientId, secretFile, redirectUri: origin + callbackPath })
      .catch(error => { connecting = undefined; throw error; });
    return connecting;
  }

  return async function route({ req, res, url, readObject }) {
    if (url.pathname === startPath && req.method === 'POST') {
      if (access.status().needsSetup) fail(409, '请先建立 Voice Studio 管理员账号。');
      const input = await readObject(req, 2048);
      const returnTo = typeof input.returnTo === 'string' ? input.returnTo.slice(0, 512) : '';
      transactions.delete(readHandle(req, transactionCookie));
      let request;
      try { request = await (await client()).begin(); }
      catch { fail(503, '统一登录暂不可用，可使用 Voice Studio 密码登录。'); }
      const { transaction } = request;
      const key = storePending(transactions, { transaction, returnTo, expiresAt: transaction.expiresAt });
      appendCookie(res, transactionCookie, transactionPath, 'Lax', key, 300);
      return { authorizationUrl: request.url.href };
    }
    if (url.pathname === callbackPath && req.method === 'GET') {
      const flow = usePending(transactions, readHandle(req, transactionCookie));
      appendCookie(res, transactionCookie, transactionPath, 'Lax', '', 0);
      let status = 'failed';
      if (flow) {
        try {
          const connection = await client();
          const result = await connection.finish(url, flow.transaction);
          const identity = await connection.verify(result.accessToken);
          if (identity.issuer === issuer && identity.subject === result.subject && identity.roles.includes('login')) {
            const key = storePending(handoffs, { identity, expiresAt: Date.now() + 60000 });
            appendCookie(res, handoffCookie, completePath, 'Strict', key, 60);
            status = 'ready';
          }
        } catch { /* Invalid callbacks, tokens, and expired flows share the same response. */ }
      }
      const query = new URLSearchParams({ oidc: status });
      if (flow?.returnTo) query.set('returnTo', flow.returnTo);
      res.writeHead(303, { Location: '/account.html?' + query }).end();
      return;
    }
    if (url.pathname === completePath && req.method === 'POST') {
      await readObject(req, 2048);
      const flow = usePending(handoffs, readHandle(req, handoffCookie));
      appendCookie(res, handoffCookie, completePath, 'Strict', '', 0);
      if (!flow) fail(403, '统一登录已过期，请重试。');
      const session = access.loginWithOidc(flow.identity.issuer, flow.identity.subject);
      return startBrowserSession(req, res, true, session);
    }
    fail(404, '接口不存在。');
  };
}
