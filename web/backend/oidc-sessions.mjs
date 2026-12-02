import { SESSION_TTL_SECONDS } from './access.mjs';

const refreshInterval = 60_000;
const retryInterval = 5_000;

function unavailable() {
  return Object.assign(new Error('认证中心暂时无法验证会话，请稍后重试。'), {
    status: 503,
    oidcReason: 'unavailable',
  });
}

function nextCheck(identity, now) {
  return Math.min(now + refreshInterval, identity.expiresAt * 1000);
}

export function createOidcSessions({ access, now = Date.now }) {
  const credentials = new Map();
  const cleaner = setInterval(() => {
    const time = now();
    for (const [token, entry] of credentials) {
      if (entry.expiresAt <= time) credentials.delete(token);
    }
  }, refreshInterval).unref();

  function register(token, refreshToken, identity, client) {
    const time = now();
    if (!refreshToken || typeof refreshToken !== 'string' ||
        typeof client.refresh !== 'function' || !Number.isFinite(identity.expiresAt) || identity.expiresAt * 1000 <= time) {
      throw unavailable();
    }
    credentials.set(token, {
      refreshToken, client, subject: identity.subject, checkAt: nextCheck(identity, time),
      expiresAt: time + SESSION_TTL_SECONDS * 1000, retryAt: 0,
    });
  }

  function revoke(token) {
    credentials.delete(token);
    access.revokeOidcSession(token);
  }

  async function refresh(token, entry) {
    let identity;
    try {
      const tokens = await entry.client.refresh(entry.refreshToken, entry.subject);
      if (credentials.get(token) !== entry) return;
      // 令牌端点可能轮换凭据。即使公钥查询暂时失败，重试也使用新凭据。
      entry.refreshToken = tokens.refreshToken || entry.refreshToken;
      identity = await entry.client.verify(tokens.accessToken);
    } catch (error) {
      if (error?.error === 'invalid_grant') {
        revoke(token);
        return;
      }
      entry.retryAt = now() + retryInterval;
      throw unavailable();
    }

    // 刷新期间可能已退出或撤销。旧响应不能恢复已失效的会话。
    if (credentials.get(token) !== entry) return;
    const time = now();
    if (!Number.isFinite(identity.expiresAt) || identity.expiresAt * 1000 <= time ||
        !access.oidcSessionMatches(token, identity)) {
      revoke(token);
      return;
    }
    entry.checkAt = nextCheck(identity, time);
  }

  async function check(token) {
    if (!token) return;
    const entry = credentials.get(token);
    const time = now();
    if (!entry || entry.expiresAt <= time) {
      revoke(token);
      return;
    }
    if (entry.checkAt > time) return;
    if (entry.retryAt > time) throw unavailable();
    entry.refreshing ??= refresh(token, entry).finally(() => { entry.refreshing = undefined; });
    await entry.refreshing;
  }

  return {
    register, check,
    forget: token => credentials.delete(token),
    close() {
      clearInterval(cleaner);
      credentials.clear();
    },
  };
}
