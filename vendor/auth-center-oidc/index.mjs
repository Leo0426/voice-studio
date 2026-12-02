import * as oidc from 'openid-client';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { endpoint } from './urls.mjs';

export async function connect({
  issuer, clientId, clientSecret, redirectUri, allowLoopback = false, requireVerifiedEmail = false,
}) {
  const issuerUrl = endpoint(issuer, allowLoopback);
  const redirect = endpoint(redirectUri, allowLoopback);
  if (!clientId || !clientSecret) throw new TypeError('Client ID and secret are required');

  const execute = [oidc.enableNonRepudiationChecks];
  if (issuerUrl.protocol === 'http:') execute.unshift(oidc.allowInsecureRequests);
  const config = await oidc.discovery(issuerUrl, clientId, {
    id_token_signed_response_alg: 'RS256',
  }, oidc.ClientSecretBasic(clientSecret), { execute, timeout: 5 });
  const jwksUrl = endpoint(config.serverMetadata().jwks_uri, allowLoopback);
  if (jwksUrl.origin !== issuerUrl.origin) throw new Error('JWKS origin must match issuer origin');
  const jwks = createRemoteJWKSet(jwksUrl);
  function ownClient(payload) {
    const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    return audience.length === 1 && audience[0] === clientId && payload.azp === clientId;
  }
  function verifyPerson(payload) {
    if (!payload || !ownClient(payload) || payload.typ !== 'ID' ||
        payload.email_verified !== true || typeof payload.sub !== 'string' || !payload.sub) {
      throw new Error('Expected a verified person signed in for this client');
    }
  }

  return {
    async begin({ silent = false, locale } = {}) {
      const transaction = {
        state: oidc.randomState(),
        nonce: oidc.randomNonce(),
        verifier: oidc.randomPKCECodeVerifier(),
        expiresAt: Date.now() + 5 * 60_000,
      };
      const url = oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirect.href,
        scope: 'openid',
        state: transaction.state,
        nonce: transaction.nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(transaction.verifier),
        code_challenge_method: 'S256',
        ...(locale && { ui_locales: locale }),
        ...(silent && { prompt: 'none' }),
      });
      return { url, transaction };
    },

    async finish(callback, transaction) {
      const url = new URL(callback);
      if (url.origin !== redirect.origin || url.pathname !== redirect.pathname || url.hash ||
          !transaction || transaction.expiresAt <= Date.now() || !transaction.state ||
          !transaction.verifier || !transaction.nonce) {
        throw new Error('Invalid login callback or transaction');
      }
      const tokens = await oidc.authorizationCodeGrant(config, url, {
        expectedState: transaction.state,
        expectedNonce: transaction.nonce,
        pkceCodeVerifier: transaction.verifier,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (requireVerifiedEmail) verifyPerson(claims);
      return { subject: claims.sub, accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
    },

    async refresh(refreshToken, expectedSubject) {
      if (requireVerifiedEmail && !expectedSubject) throw new Error('Expected bound subject required');
      const tokens = await oidc.refreshTokenGrant(config, refreshToken);
      if (requireVerifiedEmail) {
        const { payload } = await jwtVerify(tokens.id_token, jwks, {
          issuer, audience: clientId, algorithms: ['RS256'],
          requiredClaims: ['exp', 'iat', 'sub', 'azp', 'typ', 'email_verified'],
        });
        verifyPerson(payload);
        if (payload.sub !== expectedSubject) throw new Error('Refreshed identity no longer matches the session');
      }
      return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
    },

    async verify(accessToken) {
      const { payload } = await jwtVerify(accessToken, jwks, {
        issuer,
        audience: clientId,
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'iat', 'sub', 'azp', 'typ'],
      });
      if (!ownClient(payload) || payload.typ !== 'Bearer' ||
          (requireVerifiedEmail && payload.email_verified !== true) ||
          typeof payload.sub !== 'string' || !payload.sub) {
        throw new Error('Expected a Keycloak access token issued for this client');
      }
      const roles = Object.hasOwn(payload.resource_access ?? {}, clientId)
        ? payload.resource_access[clientId]?.roles
        : undefined;
      return {
        issuer: payload.iss,
        subject: payload.sub,
        ...(typeof payload.preferred_username === 'string' && { username: payload.preferred_username }),
        ...(typeof payload.locale === 'string' && { locale: payload.locale }),
        roles: Array.isArray(roles) ? roles.filter(role => typeof role === 'string') : [],
        expiresAt: payload.exp,
      };
    },
  };
}

export function requireBearer(client, role, handler) {
  return authorizeBearer(client, identity => identity.roles.includes(role), handler);
}

export function appPermissions(identity, rolePermissions) {
  if (!identity.roles.includes('login')) return new Set();
  return new Set(identity.roles.flatMap(role =>
    Object.hasOwn(rolePermissions, role) ? rolePermissions[role] : []));
}

export function requireAppPermission(client, rolePermissions, permission, handler) {
  return authorizeBearer(client, identity => appPermissions(identity, rolePermissions).has(permission), handler);
}

function authorizeBearer(client, allows, handler) {
  return async (req, res) => {
    const token = /^Bearer ([^\s,]+)$/i.exec(req.headers.authorization ?? '')?.[1];
    let identity;
    try {
      if (token) identity = await client.verify(token);
    } catch {
      // Authentication failures deliberately share one public response.
    }
    if (!identity) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end('Unauthorized');
    } else if (!allows(identity)) {
      res.writeHead(403).end('Forbidden');
    } else {
      await handler(req, res, identity);
    }
  };
}
