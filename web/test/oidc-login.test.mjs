import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createOidcLogin } from '../backend/oidc-login.mjs';
import { createAccessStore } from '../backend/access.mjs';

const origin = 'https://voice.example';
const issuer = 'https://id.example/realms/example';
const subject = 'first-time-user';
const refreshToken = 'fixture-refresh-token';

function transaction() {
  return { url: new URL(issuer + '/auth'), transaction: { expiresAt: Date.now() + 300000 } };
}

function identity(locale, roles = ['login', 'admin']) {
  return { issuer, subject, roles, locale, username: 'first-time-user@example.test', expiresAt: Math.floor(Date.now() / 1000) + 300 };
}

async function harness(t, { access, client, sessions = { register() {} } }) {
  const route = createOidcLogin({ origin, issuer, clientId: 'voice', secretFile: '/fixture', access, sessions,
    connect: async () => client });
  const server = createServer(async (req, res) => {
    try {
      const result = await route({
        req, res, url: new URL(req.url, origin),
        async readObject() {
          let data = '';
          for await (const chunk of req) data += chunk;
          return JSON.parse(data);
        },
      });
      if (!res.writableEnded) res.end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(error.status ?? 500).end(JSON.stringify({ oidcReason: error.oidcReason }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/auth/oidc';
  return {
    start: (input = {}) => fetch(url + '/start', { method: 'POST', body: JSON.stringify(input) }),
    callback: (cookie, params = {}) => fetch(url + '/callback?' + new URLSearchParams({ state: 'matching-state', ...params }),
      { redirect: 'manual', headers: { Cookie: cookie } }),
    complete: cookie => fetch(url + '/complete', { method: 'POST', headers: { Cookie: cookie }, body: '{}' }),
  };
}

function cookiePair(response, name) {
  return response.headers.getSetCookie().find(value => value.startsWith(name + '='))?.split(';')[0];
}

test('统一登录回调与会话交接只能使用一次，并返回 Keycloak 当前选择的语言', async t => {
  const access = createAccessStore({ filename: ':memory:', oidcIssuer: issuer });
  t.after(() => access.close());
  const client = {
    async begin(options) {
      assert.deepEqual(options, { locale: 'en' });
      return transaction();
    },
    async finish(callback) {
      assert.equal(callback.searchParams.get('state'), 'matching-state');
      return { subject, accessToken: 'fixture', refreshToken };
    },
    async verify() { return identity('zh-CN'); },
  };
  const registrations = [];
  const api = await harness(t, { access, client, sessions: { register(...args) { registrations.push(args); } } });
  const start = await api.start({ returnTo: '/history.html', locale: 'en' });
  assert.equal(start.status, 200);
  assert.match(start.headers.getSetCookie()[0], /HttpOnly; SameSite=Lax/);
  assert.equal((await api.callback('')).headers.get('location'), '/account.html?oidc=expired');
  const state = cookiePair(start, '__Secure-voice-oidc-start');
  const response = await api.callback(state);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/account.html?oidc=ready&returnTo=%2Fhistory.html');
  assert.equal((await api.callback(state)).headers.get('location'), '/account.html?oidc=expired');
  assert.match(response.headers.getSetCookie()[1], /HttpOnly; SameSite=Strict/);
  const expired = await api.complete('');
  assert.equal(expired.status, 403);
  assert.equal((await expired.json()).oidcReason, 'expired');
  const cookie = cookiePair(response, '__Secure-voice-oidc-result');
  const result = await api.complete(cookie);
  const data = await result.json();
  const { user, browserProof, oidcOnly, oidcEnabled, needsSetup, locale } = data;
  assert.equal(user.username, 'first-time-user@example.test');
  assert.deepEqual(user.roleIds, ['admin']);
  assert.deepEqual(access.listOidc(issuer).map(row => ({ ...row })), [{ subject, userId: user.id }]);
  assert.equal(oidcOnly, true);
  assert.equal(oidcEnabled, true);
  assert.equal(needsSetup, false);
  assert.equal(locale, 'zh-CN');
  assert.equal(Object.hasOwn(data, 'refreshToken'), false);
  assert.match(browserProof, /^[A-Za-z0-9_-]{21}$/);
  assert.ok(result.headers.getSetCookie().some(value => /^voice_studio_session_.+=[A-Za-z0-9_-]{22};/.test(value)));
  assert.equal(registrations.length, 1);
  assert.match(registrations[0][0], /^[A-Za-z0-9_-]{43}$/);
  assert.equal(registrations[0][1], refreshToken);
  assert.equal(registrations[0][2].subject, subject);
  assert.equal(registrations[0][3], client);
  assert.equal((await api.complete(cookie)).status, 403);
});

test('统一登录区分已取消、缺少登录权限和验证失败，诊断仅包含固定原因', async t => {
  const messages = t.mock.method(console, 'warn', () => {});
  const client = {
    async begin({ locale }) {
      assert.equal(locale, undefined);
      return transaction();
    },
    async finish(callback) {
      if (callback.searchParams.get('error') === 'access_denied') {
        throw Object.assign(new Error('untrusted-details'), { error: 'access_denied' });
      }
      const accessToken = callback.searchParams.get('code');
      return { subject, accessToken, ...(accessToken !== 'missing-refresh' && { refreshToken }) };
    },
    async verify(token) {
      if (token === 'bad') throw new Error('untrusted-token-details');
      return identity(token === 'missing-role' ? 'zh-CN' : 'es', token === 'missing-refresh' ? ['login'] : []);
    },
  };
  const api = await harness(t, { client });
  for (const [params, expected] of [
    [{ code: 'bad' }, 'failed'],
    [{ code: 'bad' }, 'failed'],
    [{ code: 'missing-role' }, 'denied&locale=zh-CN'],
    [{ code: 'missing-refresh' }, 'failed'],
    [{ error: 'access_denied' }, 'cancelled'],
  ]) {
    const start = await api.start({ locale: 'es' });
    assert.equal(start.status, 200);
    const response = await api.callback(cookiePair(start, '__Secure-voice-oidc-start'), params);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/account.html?oidc=' + expected);
    assert.equal(cookiePair(response, '__Secure-voice-oidc-result'), undefined);
  }
  assert.deepEqual(messages.mock.calls.map(call => JSON.parse(call.arguments[0])), [
    { event: 'oidc.login.failed', reason: 'callback_validation' },
    { event: 'oidc.login.failed', reason: 'missing_login_role' },
    { event: 'oidc.login.failed', reason: 'missing_refresh_token' },
  ]);
});

test('Keycloak 未返回支持的语言时，回退到 Voice Studio 发起登录时选择的语言', async t => {
  const access = createAccessStore({ filename: ':memory:', oidcIssuer: issuer });
  t.after(() => access.close());
  const client = {
    async begin({ locale }) {
      assert.equal(locale, 'zh-CN');
      return transaction();
    },
    async finish() { return { subject, accessToken: 'fixture', refreshToken }; },
    async verify() { return identity('fr'); },
  };
  const api = await harness(t, { access, client });
  const start = await api.start({ locale: 'zh-CN' });
  const callback = await api.callback(cookiePair(start, '__Secure-voice-oidc-start'));
  const done = await api.complete(cookiePair(callback, '__Secure-voice-oidc-result'));
  assert.equal(done.status, 200);
  assert.equal((await done.json()).locale, 'zh-CN');
});

test('会话登记失败时清除刚建立的会话，且不会发送登录凭据', async t => {
  t.mock.method(console, 'warn', () => {});
  const access = createAccessStore({ filename: ':memory:', oidcIssuer: issuer });
  t.after(() => access.close());
  let sessionToken;
  const client = {
    async begin() { return transaction(); },
    async finish() { return { subject, accessToken: 'fixture', refreshToken }; },
    async verify() { return identity('en'); },
  };
  const sessions = {
    register(token) {
      sessionToken = token;
      throw new Error('registry unavailable');
    },
  };
  const api = await harness(t, { access, client, sessions });
  const start = await api.start();
  const callback = await api.callback(cookiePair(start, '__Secure-voice-oidc-start'));
  const done = await api.complete(cookiePair(callback, '__Secure-voice-oidc-result'));
  assert.equal(done.status, 503);
  assert.equal((await done.json()).oidcReason, 'unavailable');
  assert.ok(done.headers.getSetCookie().every(cookie => !cookie.startsWith('voice_studio_session_')));
  assert.match(sessionToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(access.status(sessionToken).user, null);
});
