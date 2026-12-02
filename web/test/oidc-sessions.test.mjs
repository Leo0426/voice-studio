import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';
import { createAccessStore } from '../backend/access.mjs';
import { createOidcSessions } from '../backend/oidc-sessions.mjs';
import { createWorkspaceServer } from '../server.mjs';

const origin = 'https://voice.example';
const issuer = 'https://id.example/realms/personal';
const baseTime = 1_000_000;
const admin = { issuer, subject: 'keycloak-subject', username: 'operator', roles: ['login', 'admin'] };

function grant(roles, time) {
  return { ...admin, roles, expiresAt: (time + 5 * 60_000) / 1000 };
}

function accessAndSessions(t, now) {
  const access = createAccessStore({ filename: ':memory:', oidcIssuer: issuer, now });
  const sessions = createOidcSessions({ access, now });
  t.after(() => {
    sessions.close();
    access.close();
  });
  return { access, sessions };
}

test('Keycloak refresh shares in-flight requests, rotates credentials and rejects a different subject', async t => {
  let tick = baseTime;
  const { access, sessions } = accessAndSessions(t, () => tick);
  const initial = grant(admin.roles, tick);
  const { token } = access.loginWithOidc(initial);
  const pending = Promise.withResolvers();
  const refreshed = [];
  let verified = initial;
  const client = {
    async refresh(refreshToken, expectedSubject) {
      assert.equal(expectedSubject, admin.subject);
      refreshed.push(refreshToken);
      if (refreshToken === 'initial') return pending.promise;
      return { accessToken: 'second-proof' };
    },
    async verify() { return verified; },
  };
  sessions.register(token, 'initial', initial, client);
  tick += 59_999;
  await sessions.check(token);
  assert.deepEqual(refreshed, []);
  tick++;
  const first = sessions.check(token);
  const second = sessions.check(token);
  assert.deepEqual(refreshed, ['initial']);
  pending.resolve({ accessToken: 'first-proof', refreshToken: 'rotated' });
  await Promise.all([first, second]);
  assert.equal(access.status(token).user?.username, 'operator');
  tick += 60_000;
  verified = { ...grant(admin.roles, tick), subject: 'different-subject' };
  await sessions.check(token);
  assert.deepEqual(refreshed, ['initial', 'rotated']);
  assert.equal(access.status(token).user, null);
});

test('Keycloak requires a fresh session after a process restart or a revoked refresh grant', async t => {
  let tick = baseTime;
  const { access, sessions } = accessAndSessions(t, () => tick);
  const identity = grant(admin.roles, tick);
  const preRestart = access.loginWithOidc(identity).token;
  await sessions.check(preRestart);
  assert.equal(access.status(preRestart).user, null);
  const revoked = access.loginWithOidc(identity).token;
  sessions.register(revoked, 'revoked', { ...identity, expiresAt: (tick + 1_000) / 1000 }, {
    async refresh() { throw Object.assign(new Error('session inactive'), { error: 'invalid_grant' }); },
  });
  tick += 1_000;
  await sessions.check(revoked);
  assert.equal(access.status(revoked).user, null);
});

async function host(t, client) {
  const server = createWorkspaceServer({
    origin, database: ':memory:', oidcIssuer: issuer, oidcClientId: 'voice-web',
    oidcSecretFile: '/fixture', oidcConnect: async () => client,
    openai: { config: async () => ({ keySource: 'none' }) },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return (path, { headers, method = 'GET' } = {}) => new Promise((resolve, reject) => {
    const req = request('http://127.0.0.1:' + server.address().port + path, {
      method, headers: { Host: new URL(origin).host, Origin: origin, 'Content-Type': 'application/json', ...headers },
    }, async response => {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      resolve({
        status: response.statusCode, location: response.headers.location,
        cookie: name => response.headers['set-cookie']?.find(value => value.startsWith(name))?.split(';')[0],
        body: body.length ? JSON.parse(body) : undefined,
      });
    });
    req.on('error', reject);
    req.end(method === 'POST' ? '{}' : undefined);
  });
}

async function signIn(http) {
  const start = await http('/api/auth/oidc/start', { method: 'POST' });
  assert.equal(start.status, 200);
  const callback = await http('/api/auth/oidc/callback', { headers: { Cookie: start.cookie('__Secure-voice-oidc-start=') } });
  assert.equal(callback.location, '/account.html?oidc=ready');
  const complete = await http('/api/auth/oidc/complete', {
    method: 'POST', headers: { Cookie: callback.cookie('__Secure-voice-oidc-result=') },
  });
  assert.equal(complete.status, 200);
  assert.ok(complete.body.permissions.includes('keys.manage'));
  return {
    Cookie: complete.cookie('voice_studio_session_'),
    'X-Voice-Proof': complete.body.browserProof,
    'X-Voice-Actor': complete.body.user.id,
  };
}

test('protected HTTP requests revalidate administrator access and fail closed during a Keycloak outage', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: baseTime });
  let roles = admin.roles;
  let keycloakAvailable = true;
  let refreshCount = 0;
  const http = await host(t, {
    async begin() {
      return { url: new URL(issuer + '/auth'), transaction: { expiresAt: Date.now() + 300000 } };
    },
    async finish() { return { subject: admin.subject, accessToken: 'first', refreshToken: 'initial' }; },
    async verify() { return grant(roles, Date.now()); },
    async refresh() {
      refreshCount++;
      if (!keycloakAvailable) throw new Error('upstream internal cause');
      return { accessToken: 'refreshed' };
    },
  });
  const headers = await signIn(http);
  assert.equal((await http('/api/openai/key', { headers })).status, 200);
  assert.equal(refreshCount, 0);
  t.mock.timers.tick(60_000);
  keycloakAvailable = false;
  const unavailable = await http('/api/openai/key', { headers });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.oidcReason, 'unavailable');
  assert.doesNotMatch(unavailable.body.error, /internal cause/);
  assert.equal((await http('/api/auth/session', { headers })).status, 503);
  assert.equal(refreshCount, 1);
  t.mock.timers.tick(5_000);
  keycloakAvailable = true;
  roles = ['login'];
  assert.equal((await http('/api/openai/key', { headers })).status, 401);
  assert.equal(refreshCount, 2);
  assert.equal((await http('/api/auth/session', { headers: { ...headers, 'X-Voice-Actor': '' } })).body.user, null);
});
