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

function fail(status, message, oidcReason) {
  throw Object.assign(new Error(message), { status, oidcReason });
}

function supportedLocale(value) {
  return value === 'en' || value === 'zh-CN' ? value : undefined;
}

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
  return connect({ issuer, clientId, clientSecret: secret.trim(), redirectUri, requireVerifiedEmail: true });
}

export function createOidcLogin({ origin, issuer, clientId, secretFile, access, sessions, connect = connectClient }) {
  if (!origin || !issuer || !clientId || !secretFile) return null;
  if (!sessions) throw new TypeError('An authentication center session registry is required');
  const transactions = new Map();
  const handoffs = new Map();
  const lastReported = new Map();

  function report(reason) {
    const now = Date.now();
    const previous = lastReported.get(reason);
    if (previous !== undefined && now - previous < 60000) return;
    lastReported.set(reason, now);
    console.warn(JSON.stringify({ event: 'oidc.login.failed', reason }));
  }
  let connecting;
  function client() {
    connecting ??= connect({ issuer, clientId, secretFile, redirectUri: origin + callbackPath })
      .catch(error => { connecting = undefined; throw error; });
    return connecting;
  }

  return async function route({ req, res, url, readObject }) {
    if (url.pathname === startPath && req.method === 'POST') {
      const input = await readObject(req, 2048);
      const returnTo = typeof input.returnTo === 'string' ? input.returnTo.slice(0, 512) : '';
      const locale = supportedLocale(input.locale);
      transactions.delete(readHandle(req, transactionCookie));
      let request;
      try {
        request = await (await client()).begin({ locale });
      } catch {
        report('authorization_unavailable');
        fail(503, '认证中心登录暂不可用，请稍后重试。', 'unavailable');
      }
      const { transaction } = request;
      const key = storePending(transactions, { transaction, returnTo, locale, expiresAt: transaction.expiresAt });
      appendCookie(res, transactionCookie, transactionPath, 'Lax', key, 300);
      return { authorizationUrl: request.url.href };
    }
    if (url.pathname === callbackPath && req.method === 'GET') {
      const flow = usePending(transactions, readHandle(req, transactionCookie));
      appendCookie(res, transactionCookie, transactionPath, 'Lax', '', 0);
      let status = 'expired';
      let verifiedLocale;
      if (flow) {
        status = 'failed';
        let reason = 'callback_validation';
        try {
          const connection = await client();
          const result = await connection.finish(url, flow.transaction);
          const identity = await connection.verify(result.accessToken);
          if (identity.issuer === issuer && identity.subject === result.subject) {
            verifiedLocale = supportedLocale(identity.locale);
            if (!identity.roles.includes('login')) {
              status = 'denied';
              reason = 'missing_login_role';
            } else if (typeof result.refreshToken === 'string' && result.refreshToken) {
              const locale = verifiedLocale ?? flow.locale;
              const expiresAt = Math.min(Date.now() + 60000, identity.expiresAt * 1000);
              const key = storePending(handoffs, { identity, refreshToken: result.refreshToken, locale, expiresAt });
              appendCookie(res, handoffCookie, completePath, 'Strict', key, 60);
              status = 'ready';
            } else {
              reason = 'missing_refresh_token';
            }
          }
        } catch (error) {
          if (url.searchParams.get('error') === 'access_denied' && error?.error === 'access_denied') {
            status = 'cancelled';
          }
        }
        if (status === 'failed' || status === 'denied') report(reason);
      }
      const query = new URLSearchParams({ oidc: status });
      if (flow?.returnTo) query.set('returnTo', flow.returnTo);
      if (status !== 'ready' && verifiedLocale) query.set('locale', verifiedLocale);
      res.writeHead(303, { Location: '/account.html?' + query }).end();
      return;
    }
    if (url.pathname === completePath && req.method === 'POST') {
      await readObject(req, 2048);
      const flow = usePending(handoffs, readHandle(req, handoffCookie));
      appendCookie(res, handoffCookie, completePath, 'Strict', '', 0);
      if (!flow) fail(403, '统一登录已过期，请重试。', 'expired');
      const session = access.loginWithOidc(flow.identity);
      try {
        await sessions.register(session.token, flow.refreshToken, flow.identity, await client());
      } catch {
        access.logout(session.token);
        report('session_registration');
        fail(503, '认证中心登录暂不可用，请稍后重试。', 'unavailable');
      }
      return { ...startBrowserSession(req, res, true, session), locale: flow.locale };
    }
    fail(404, '接口不存在。');
  };
}
