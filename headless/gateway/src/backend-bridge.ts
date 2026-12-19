/**
 * Bridge from `web-gateway` to the colocated upstream `videorc-backend` container
 * over loopback (`127.0.0.1`).
 *
 * Reads the atomic 0600 rendezvous JSON written by `videorc-backend` via
 * `VIDEORC_BACKEND_RENDEZVOUS_PATH` and proxies:
 *  - `/api/backend/health` (for `webUser` only, stripping admin credentials)
 *  - `/mcp/videorc` (to `127.0.0.1:<mcpPort>/mcp` with Lean-verified loopback headers)
 */

import fs from 'node:fs/promises';
import { buildProxiedMcpHeaders } from './auth.js';

export interface BackendRendezvousFile {
  version: number;
  bootstrap: {
    port: number;
    token: string;
    adminToken?: string;
    pid?: number;
  };
  writtenAt: number;
}

export interface UpstreamBridgeConfig {
  rendezvousPath?: string;
  videorcMcpPort: number;
  videorcMcpAgentToken?: string;
}

export async function readBackendRendezvous(
  rendezvousPath?: string
): Promise<BackendRendezvousFile | null> {
  if (!rendezvousPath) return null;
  try {
    const raw = await fs.readFile(rendezvousPath, 'utf8');
    const parsed = JSON.parse(raw) as BackendRendezvousFile;
    if (!parsed?.bootstrap?.port || !parsed?.bootstrap?.token) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function fetchUpstreamBackendHealth(
  cfg: UpstreamBridgeConfig
): Promise<{ reachable: boolean; port?: number; health?: unknown; error?: string }> {
  const rdv = await readBackendRendezvous(cfg.rendezvousPath);
  if (!rdv) {
    return { reachable: false, error: 'Backend rendezvous file not present yet' };
  }
  try {
    const url = `http://127.0.0.1:${rdv.bootstrap.port}/health?token=${encodeURIComponent(rdv.bootstrap.token)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) {
      return { reachable: false, port: rdv.bootstrap.port, error: `HTTP ${res.status}` };
    }
    const health = await res.json();
    return { reachable: true, port: rdv.bootstrap.port, health };
  } catch (err) {
    return {
      reachable: false,
      port: rdv.bootstrap.port,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * Forwards a Streamable HTTP MCP JSON-RPC POST payload to upstream
 * `videorc-backend`'s loopback `/mcp` listener while strictly enforcing
 * the admission invariants proved in `HeadlessSpec.GatewayAuth`:
 *  - Host = 127.0.0.1:<port>
 *  - No Origin header
 *  - Method = POST
 *  - Valid Videorc Bearer token
 */
export async function proxyToUpstreamVideorcMcp(
  cfg: UpstreamBridgeConfig,
  rawJsonBody: string
): Promise<{ status: number; contentType: string; body: string }> {
  if (!cfg.videorcMcpAgentToken) {
    return {
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message:
            'Upstream videorc-backend MCP token (VIDEORC_UPSTREAM_AGENT_TOKEN) is not configured in this pod.'
        },
        id: null
      })
    };
  }

  const headers = buildProxiedMcpHeaders(cfg.videorcMcpPort, cfg.videorcMcpAgentToken);
  const url = `http://127.0.0.1:${cfg.videorcMcpPort}/mcp`;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: rawJsonBody,
    signal: AbortSignal.timeout(30_000)
  });

  const body = await res.text();
  return {
    status: res.status,
    contentType: res.headers.get('content-type') || 'application/json',
    body
  };
}
