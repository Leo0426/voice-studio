import type { IncomingMessage, ServerResponse } from 'node:http';

export interface LoginTransaction {
  state: string;
  nonce: string;
  verifier: string;
  expiresAt: number;
}

export interface Identity {
  issuer: string;
  subject: string;
  roles: string[];
  expiresAt: number;
}

export interface OIDCClient {
  begin(options?: { silent?: boolean }): Promise<{ url: URL; transaction: LoginTransaction }>;
  finish(callback: string | URL, transaction: LoginTransaction): Promise<{ subject: string; accessToken: string }>;
  verify(accessToken: string): Promise<Identity>;
}

export function connect(options: {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  allowLoopback?: boolean;
}): Promise<OIDCClient>;

export function requireBearer(
  client: OIDCClient,
  role: string,
  handler: (req: IncomingMessage, res: ServerResponse, identity: Identity) => void | Promise<void>,
): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
