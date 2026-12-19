/**
 * Gateway authorization & upstream MCP proxy invariants.
 *
 * Direct TypeScript implementation of `headless/formal/HeadlessSpec/GatewayAuth.lean`:
 * - Unauthenticated callers can only access `healthz`.
 * - `agentClient` can NEVER reach `backendWsProxy` or `adminBootstrap`.
 * - Upstream `/mcp` proxied requests always use loopback Host, no Origin, and POST.
 * - Confirmation-gated tools (`ask` / enabled `switch`) require explicit human approval.
 */

import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export type Principal = 'unauthenticated' | 'webUser' | 'agentClient';

export type GatewayRoute =
  | 'healthz'
  | 'webUi'
  | 'editApi'
  | 'backendWsProxy'
  | 'videorcMcpProxy'
  | 'editMcp'
  | 'adminBootstrap';

export type ConfirmMode = 'never' | 'ask' | 'switch';

/** Mirror of `HeadlessSpec.GatewayAuth.allowGateway`. */
export function allowGateway(principal: Principal, route: GatewayRoute): boolean {
  if (route === 'healthz') return true;
  if (route === 'adminBootstrap') return false;
  if (principal === 'webUser') {
    return (
      route === 'webUi' ||
      route === 'editApi' ||
      route === 'backendWsProxy' ||
      route === 'videorcMcpProxy' ||
      route === 'editMcp'
    );
  }
  if (principal === 'agentClient') {
    return route === 'videorcMcpProxy' || route === 'editMcp';
  }
  return false;
}

/** Mirror of `HeadlessSpec.GatewayAuth.allowToolExecution`. */
export function allowToolExecution(
  confirm: ConfirmMode,
  switchEnabled: boolean,
  humanApproved: boolean
): boolean {
  switch (confirm) {
    case 'never':
      return true;
    case 'ask':
      return humanApproved;
    case 'switch':
      return switchEnabled ? humanApproved : true;
  }
}

export interface GatewayAuthConfig {
  /** Token for browser / thin web UI access (or behind OIDC proxy). */
  webToken: string;
  /** Token for external AI agents connecting to `/mcp/edit` or `/mcp/videorc`. */
  agentToken: string;
  /** If true (dev only), allow unauthenticated browser requests as `webUser`. */
  devNoAuth?: boolean;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function extractBearerToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (token.length > 0) return token;
  }
  // Support query token for <video src="/api/media/.../stream?token=..."> in browsers.
  if (req.url) {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      const qt = parsed.searchParams.get('token');
      if (qt && qt.trim().length > 0) return qt.trim();
    } catch {
      // ignore malformed URL
    }
  }
  return null;
}

export function authenticateRequest(req: IncomingMessage, cfg: GatewayAuthConfig): Principal {
  const token = extractBearerToken(req);
  if (token) {
    if (cfg.webToken && timingSafeEqualStr(token, cfg.webToken)) {
      return 'webUser';
    }
    if (cfg.agentToken && timingSafeEqualStr(token, cfg.agentToken)) {
      return 'agentClient';
    }
    return 'unauthenticated';
  }
  if (cfg.devNoAuth) {
    return 'webUser';
  }
  return 'unauthenticated';
}

/**
 * Mirror of `HeadlessSpec.GatewayAuth.buildProxiedMcpRequest`:
 * Constructs upstream headers guaranteed to satisfy `crates/videorc-backend/src/agent_mcp.rs`
 * (loopback Host, no Origin header, POST method, Bearer token).
 */
export function buildProxiedMcpHeaders(
  upstreamLoopbackPort: number,
  upstreamVideorcAgentToken: string
): Record<string, string> {
  return {
    Host: `127.0.0.1:${upstreamLoopbackPort}`,
    Authorization: `Bearer ${upstreamVideorcAgentToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream'
  };
}
