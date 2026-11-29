import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createOidcLogin } from '../backend/oidc-login.mjs';

test('统一登录的回调和浏览器会话交接都只能使用一次', async t => {
  const origin = 'https://voice.example';
  const issuer = 'https://id.example/realms/example';
  const subject = 'bound-user';
  let completed = 0;
  const access = {
    status: () => ({ needsSetup: false }),
    loginWithOidc(actualIssuer, actualSubject) {
      assert.equal(actualIssuer, issuer);
      assert.equal(actualSubject, subject);
      assert.equal(++completed, 1);
      return { token: 'A'.repeat(43), user: { id: 'original-account' }, permissions: [] };
    },
  };
  const connect = async () => ({
    async begin() {
      return { url: new URL(issuer + '/auth'), transaction: { expiresAt: Date.now() + 300000 } };
    },
    async finish(callback) {
      assert.equal(callback.searchParams.get('state'), 'matching-state');
      return { subject, accessToken: 'fixture' };
    },
    async verify() { return { issuer, subject, roles: ['login'] }; },
  });
  const route = createOidcLogin({ origin, issuer, clientId: 'voice', secretFile: '/fixture', access, connect });
  const server = createServer(async (req, res) => {
    try {
      const result = await route({ req, res, url: new URL(req.url, origin), readObject: async () => ({ returnTo: '/history.html' }) });
      if (!res.writableEnded) res.end(JSON.stringify(result));
    } catch (error) { res.writeHead(error.status ?? 500).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/auth/oidc';
  const start = await fetch(url + '/start', { method: 'POST' });
  assert.equal(start.status, 200);
  const startCookie = start.headers.getSetCookie()[0];
  assert.match(startCookie, /HttpOnly; SameSite=Lax/);
  const callback = cookie => fetch(url + '/callback?state=matching-state', { redirect: 'manual', headers: { Cookie: cookie } });
  assert.equal((await callback('')).headers.get('location'), '/account.html?oidc=failed');
  const state = startCookie.split(';')[0];
  const response = await callback(state);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/account.html?oidc=ready&returnTo=%2Fhistory.html');
  assert.equal((await callback(state)).headers.get('location'), '/account.html?oidc=failed');
  const exchange = response.headers.getSetCookie()[1];
  assert.match(exchange, /HttpOnly; SameSite=Strict/);
  const complete = cookie => fetch(url + '/complete', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal((await complete('')).status, 403);
  const cookie = exchange.split(';')[0];
  const result = await complete(cookie);
  const { user, browserProof } = await result.json();
  assert.equal(user.id, 'original-account');
  assert.equal(browserProof, 'A'.repeat(21));
  assert.ok(result.headers.getSetCookie().some(value => /^voice_studio_session_.+=A{22};/.test(value)));
  assert.equal((await complete(cookie)).status, 403);
});
