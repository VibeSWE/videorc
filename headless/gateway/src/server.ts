/**
 * Videorc Headless Gateway (`web-gateway`).
 *
 * Runs alongside upstream `videorc-backend` in a Kubernetes Pod (or locally):
 *  - Public liveness probe: GET /healthz
 *  - Agent MCP (video editing): POST /mcp/edit
 *  - Agent MCP (upstream Videorc Studio proxy): POST /mcp/videorc
 *  - Thin Web UI + REST API: /, /api/*
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import {
  allowGateway,
  authenticateRequest,
  type GatewayAuthConfig,
  type GatewayRoute
} from './auth.js';
import {
  fetchUpstreamBackendHealth,
  proxyToUpstreamVideorcMcp,
  type UpstreamBridgeConfig
} from './backend-bridge.js';
import {
  commitHistory,
  createEmptyProject,
  getActiveTimeline,
  mapTimelineToSource,
  redoHistory,
  removeSpanFromClip,
  replaceClipAt,
  splitClipAt,
  totalDurationMs,
  trimClip,
  undoHistory,
  type Clip,
  type FrameNote
} from './edl.js';
import { handleEditMcpRpc } from './edit-mcp.js';
import { probeMedia, renderContactSheet, renderTimelineToMp4 } from './ffmpeg.js';
import { ProjectStore } from './store.js';

export interface GatewayConfig {
  host: string;
  port: number;
  dataDir: string;
  extraMediaDirs: string[];
  webUiDistDir?: string;
  auth: GatewayAuthConfig;
  upstream: UpstreamBridgeConfig;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm'
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Request body exceeded ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJson<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const buf = await readBody(req, 5 * 1024 * 1024);
  if (buf.length === 0) return {} as T;
  return JSON.parse(buf.toString('utf8')) as T;
}

async function streamVideoWithRange(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string
): Promise<void> {
  const stat = await fsp.stat(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const range = req.headers.range;

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(stat.size - 1, Number(match[2])) : stat.size - 1;
    if (start >= stat.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1),
      'Content-Type': contentType
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Accept-Ranges': 'bytes',
      'Content-Length': String(stat.size),
      'Content-Type': contentType
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

function classifyRoute(pathname: string): GatewayRoute {
  if (pathname === '/healthz') return 'healthz';
  if (pathname === '/mcp/edit') return 'editMcp';
  if (pathname === '/mcp/videorc') return 'videorcMcpProxy';
  if (pathname.startsWith('/api/backend/ws')) return 'backendWsProxy';
  if (pathname.startsWith('/api/')) return 'editApi';
  return 'webUi';
}

export function createGatewayServer(cfg: GatewayConfig): {
  server: http.Server;
  store: ProjectStore;
} {
  const store = new ProjectStore(cfg.dataDir);

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method || 'GET';
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const route = classifyRoute(pathname);

      if (route === 'healthz') {
        sendJson(res, 200, { ok: true, service: 'videorc-headless-gateway' });
        return;
      }

      // Serve static web UI shell assets when devNoAuth or authenticated;
      // the React app prompts for Bearer token if API returns 401.
      const principal = authenticateRequest(req, cfg.auth);
      const isStaticAsset =
        route === 'webUi' &&
        (method === 'GET' || method === 'HEAD') &&
        !pathname.startsWith('/api/');

      if (!isStaticAsset && !allowGateway(principal, route)) {
        sendJson(res, principal === 'unauthenticated' ? 401 : 403, {
          error:
            principal === 'unauthenticated'
              ? 'Authentication required (Bearer token)'
              : `Principal "${principal}" is not allowed on route "${route}"`
        });
        return;
      }

      await store.init();

      // --- MCP: Agentic Video Editing (`/mcp/edit`) ---
      if (pathname === '/mcp/edit') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Use POST for Streamable HTTP MCP' });
          return;
        }
        const rpc = await readJson(req);
        const result = await handleEditMcpRpc(store, cfg.extraMediaDirs, rpc as never);
        sendJson(res, 200, result);
        return;
      }

      // --- MCP: Upstream Videorc Studio Proxy (`/mcp/videorc`) ---
      if (pathname === '/mcp/videorc') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Use POST for Streamable HTTP MCP' });
          return;
        }
        const raw = (await readBody(req, 512 * 1024)).toString('utf8');
        const proxied = await proxyToUpstreamVideorcMcp(cfg.upstream, raw);
        res.writeHead(proxied.status, {
          'Content-Type': proxied.contentType,
          'Cache-Control': 'no-store'
        });
        res.end(proxied.body);
        return;
      }

      // --- API: Backend Status ---
      if (pathname === '/api/backend/health' && method === 'GET') {
        const status = await fetchUpstreamBackendHealth(cfg.upstream);
        sendJson(res, 200, {
          upstream: status,
          mcpEndpoints: {
            edit: '/mcp/edit',
            videorc: '/mcp/videorc'
          }
        });
        return;
      }

      // --- API: Media Library ---
      if (pathname === '/api/media' && method === 'GET') {
        const media = await store.listAvailableMedia(cfg.extraMediaDirs);
        sendJson(res, 200, { media });
        return;
      }

      // Upload raw media file via POST /api/media/upload?filename=clip.mp4
      if (pathname === '/api/media/upload' && method === 'POST') {
        const rawName = url.searchParams.get('filename') || `upload-${Date.now()}.mp4`;
        const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
        const dest = path.join(store.mediaDir, safeName);
        const body = await readBody(req, 512 * 1024 * 1024);
        await fsp.writeFile(dest, body);
        const probed = await probeMedia(dest);
        sendJson(res, 201, { filename: safeName, path: dest, ...probed });
        return;
      }

      // Stream source media asset by project & assetId
      const streamMatch = /^\/api\/projects\/([^/]+)\/assets\/([^/]+)\/stream$/.exec(pathname);
      if (streamMatch && method === 'GET') {
        const project = await store.loadProject(streamMatch[1]);
        const asset = project?.assets[streamMatch[2]];
        if (!asset || !store.isAllowedMediaPath(asset.path, cfg.extraMediaDirs)) {
          sendJson(res, 404, { error: 'Asset not found' });
          return;
        }
        await streamVideoWithRange(req, res, asset.path);
        return;
      }

      // Serve generated artifacts (contact sheets, extracted frames)
      const artifactMatch = /^\/api\/artifacts\/([^/]+)$/.exec(pathname);
      if (artifactMatch && method === 'GET') {
        const safe = path.basename(artifactMatch[1]);
        const filePath = path.join(store.artifactsDir, safe);
        const buf = await fsp.readFile(filePath);
        const ext = path.extname(safe).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        res.end(buf);
        return;
      }

      // Serve rendered MP4 exports
      const exportMatch = /^\/api\/exports\/([^/]+)$/.exec(pathname);
      if (exportMatch && method === 'GET') {
        const safe = path.basename(exportMatch[1]);
        const filePath = path.join(store.exportsDir, safe);
        await streamVideoWithRange(req, res, filePath);
        return;
      }

      // --- API: Projects CRUD ---
      if (pathname === '/api/projects' && method === 'GET') {
        sendJson(res, 200, { projects: await store.listProjects() });
        return;
      }

      if (pathname === '/api/projects' && method === 'POST') {
        const body = await readJson<{ name?: string }>(req);
        const name = (body.name || 'Untitled Edit').trim();
        const project = createEmptyProject(name);
        await store.saveProject(project);
        sendJson(res, 201, { project });
        return;
      }

      const projMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
      if (projMatch && method === 'GET') {
        const project = await store.loadProject(projMatch[1]);
        if (!project) {
          sendJson(res, 404, { error: 'Project not found' });
          return;
        }
        sendJson(res, 200, {
          project,
          totalDurationMs: totalDurationMs(getActiveTimeline(project))
        });
        return;
      }

      // Import media into project
      const importMatch = /^\/api\/projects\/([^/]+)\/import$/.exec(pathname);
      if (importMatch && method === 'POST') {
        const project = await store.loadProject(importMatch[1]);
        if (!project) {
          sendJson(res, 404, { error: 'Project not found' });
          return;
        }
        const body = await readJson<{ filePath: string; append?: boolean }>(req);
        const resolved = path.resolve(body.filePath || '');
        if (!store.isAllowedMediaPath(resolved, cfg.extraMediaDirs)) {
          sendJson(res, 403, { error: 'File path is outside allowed data root' });
          return;
        }
        const probed = await probeMedia(resolved);
        const asset = {
          id: crypto.randomUUID(),
          filename: path.basename(resolved),
          path: resolved,
          durationMs: probed.durationMs,
          width: probed.width,
          height: probed.height,
          fps: probed.fps,
          hasAudio: probed.hasAudio,
          addedAt: new Date().toISOString()
        };
        project.assets[asset.id] = asset;
        if (body.append !== false) {
          const take = project.takes[project.activeTake];
          const clip: Clip = {
            id: crypto.randomUUID(),
            sourceId: asset.id,
            srcStartMs: 0,
            srcEndMs: asset.durationMs,
            label: asset.filename
          };
          take.history = commitHistory(project.assets, take.history, [...take.history.present, clip]);
        }
        await store.saveProject(project);
        sendJson(res, 200, { project, asset });
        return;
      }

      // Manual Fallback Timeline Operations (trim, split, removeSpan, delete, undo, redo, takes)
      const opMatch = /^\/api\/projects\/([^/]+)\/op$/.exec(pathname);
      if (opMatch && method === 'POST') {
        const project = await store.loadProject(opMatch[1]);
        if (!project) {
          sendJson(res, 404, { error: 'Project not found' });
          return;
        }
        const body = await readJson<Record<string, unknown>>(req);
        const take = project.takes[project.activeTake];
        const tl = take.history.present;
        const op = String(body.op || '');

        if (op === 'trim') {
          const idx = Number(body.clipIndex);
          const trimmed = trimClip(project.assets, tl[idx], Number(body.newStartMs), Number(body.newEndMs));
          if (!trimmed) {
            sendJson(res, 400, { error: 'Invalid trim bounds' });
            return;
          }
          const next = replaceClipAt(project.assets, tl, idx, [trimmed]);
          if (!next) {
            sendJson(res, 400, { error: 'Clip index out of range' });
            return;
          }
          take.history = commitHistory(project.assets, take.history, next);
        } else if (op === 'split') {
          const idx = Number(body.clipIndex);
          const split = splitClipAt(project.assets, tl[idx], Number(body.offsetMs));
          if (!split) {
            sendJson(res, 400, { error: 'Invalid split offset' });
            return;
          }
          const next = replaceClipAt(project.assets, tl, idx, [split[0], split[1]]);
          if (!next) {
            sendJson(res, 400, { error: 'Clip index out of range' });
            return;
          }
          take.history = commitHistory(project.assets, take.history, next);
        } else if (op === 'removeSpan') {
          const idx = Number(body.clipIndex);
          const repl = removeSpanFromClip(tl[idx], Number(body.remStartMs), Number(body.remEndMs));
          const next = replaceClipAt(project.assets, tl, idx, repl);
          if (!next) {
            sendJson(res, 400, { error: 'Clip index out of range' });
            return;
          }
          take.history = commitHistory(project.assets, take.history, next);
        } else if (op === 'delete') {
          const idx = Number(body.clipIndex);
          const next = replaceClipAt(project.assets, tl, idx, []);
          if (!next) {
            sendJson(res, 400, { error: 'Clip index out of range' });
            return;
          }
          take.history = commitHistory(project.assets, take.history, next);
        } else if (op === 'undo') {
          take.history = undoHistory(take.history);
        } else if (op === 'redo') {
          take.history = redoHistory(take.history);
        } else if (op === 'createTake') {
          const takeName = String(body.takeName || '').trim();
          if (!takeName || project.takes[takeName]) {
            sendJson(res, 400, { error: 'Invalid or duplicate takeName' });
            return;
          }
          project.takes[takeName] = {
            name: takeName,
            description: body.description ? String(body.description) : undefined,
            createdBy: 'human',
            createdAt: new Date().toISOString(),
            history: { past: [], present: tl.map((c) => ({ ...c })), future: [] }
          };
          project.activeTake = takeName;
        } else if (op === 'switchTake') {
          const takeName = String(body.takeName || '');
          if (!project.takes[takeName]) {
            sendJson(res, 404, { error: 'Take not found' });
            return;
          }
          project.activeTake = takeName;
        } else {
          sendJson(res, 400, { error: `Unknown op: ${op}` });
          return;
        }

        await store.saveProject(project);
        sendJson(res, 200, {
          project,
          totalDurationMs: totalDurationMs(getActiveTimeline(project))
        });
        return;
      }

      // Human Frame Notes & Annotations (for Agent Review Loop)
      const noteCreateMatch = /^\/api\/projects\/([^/]+)\/notes$/.exec(pathname);
      if (noteCreateMatch && method === 'POST') {
        const project = await store.loadProject(noteCreateMatch[1]);
        if (!project) {
          sendJson(res, 404, { error: 'Project not found' });
          return;
        }
        const body = await readJson<{
          timelineTimeMs: number;
          text: string;
          strokes?: FrameNote['strokes'];
          annotatedDataUrl?: string;
        }>(req);
        const tl = getActiveTimeline(project);
        const sourceRef = mapTimelineToSource(tl, Number(body.timelineTimeMs));
        let annotatedImagePath: string | undefined;

        if (body.annotatedDataUrl && body.annotatedDataUrl.startsWith('data:image/png;base64,')) {
          const b64 = body.annotatedDataUrl.slice('data:image/png;base64,'.length);
          const filename = `${project.id}_note_${Date.now()}.png`;
          const full = path.join(store.artifactsDir, filename);
          await fsp.writeFile(full, Buffer.from(b64, 'base64'));
          annotatedImagePath = `/api/artifacts/${filename}`;
        }

        const now = new Date().toISOString();
        const note: FrameNote = {
          id: crypto.randomUUID(),
          takeName: project.activeTake,
          timelineTimeMs: Math.max(0, Math.trunc(Number(body.timelineTimeMs || 0))),
          sourceRef,
          text: String(body.text || '').trim(),
          strokes: Array.isArray(body.strokes) ? body.strokes : [],
          annotatedImagePath,
          status: 'open',
          createdAt: now,
          updatedAt: now
        };
        project.notes.unshift(note);
        await store.saveProject(project);
        sendJson(res, 201, { note, project });
        return;
      }

      const noteUpdateMatch = /^\/api\/projects\/([^/]+)\/notes\/([^/]+)$/.exec(pathname);
      if (noteUpdateMatch && method === 'PATCH') {
        const project = await store.loadProject(noteUpdateMatch[1]);
        const note = project?.notes.find((n) => n.id === noteUpdateMatch[2]);
        if (!project || !note) {
          sendJson(res, 404, { error: 'Note not found' });
          return;
        }
        const body = await readJson<{ status?: FrameNote['status'] }>(req);
        if (body.status) {
          note.status = body.status;
          note.updatedAt = new Date().toISOString();
        }
        await store.saveProject(project);
        sendJson(res, 200, { note, project });
        return;
      }

      // Render contact sheet
      const stripMatch = /^\/api\/projects\/([^/]+)\/contact-sheet$/.exec(pathname);
      if (stripMatch && method === 'POST') {
        const project = await store.loadProject(stripMatch[1]);
        if (!project) {
          sendJson(res, 404, { error: 'Project not found' });
          return;
        }
        const filename = `${project.id}_${project.activeTake}_strip_${Date.now()}.jpg`;
        const outPath = path.join(store.artifactsDir, filename);
        const result = await renderContactSheet(project, project.activeTake, outPath, 6);
        sendJson(res, 200, {
          artifactUrl: `/api/artifacts/${filename}`,
          frames: result.frames
        });
        return;
      }

      // Render MP4 Export
      const exportPostMatch = /^\/api\/projects\/([^/]+)\/export$/.exec(pathname);
      if (exportPostMatch && method === 'POST') {
        const project = await store.loadProject(exportPostMatch[1]);
        if (!project) {
          sendJson(res, 404, { error: 'Project not found' });
          return;
        }
        const tl = getActiveTimeline(project);
        const safe = `${project.name}-${project.activeTake}-${Date.now()}`.replace(/[^a-zA-Z0-9._-]/g, '_');
        const outPath = path.join(store.exportsDir, `${safe}.mp4`);
        const result = await renderTimelineToMp4(project.assets, tl, outPath);
        sendJson(res, 200, {
          exportUrl: `/api/exports/${path.basename(result.outPath)}`,
          expectedDurationMs: result.expectedDurationMs
        });
        return;
      }

      // --- Static Thin Web UI ---
      if (cfg.webUiDistDir && (method === 'GET' || method === 'HEAD')) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        let target = path.resolve(cfg.webUiDistDir, rel);
        if (!target.startsWith(path.resolve(cfg.webUiDistDir))) {
          sendJson(res, 403, { error: 'Forbidden' });
          return;
        }
        try {
          const stat = await fsp.stat(target);
          if (!stat.isFile()) target = path.join(cfg.webUiDistDir, 'index.html');
        } catch {
          target = path.join(cfg.webUiDistDir, 'index.html');
        }
        try {
          const buf = await fsp.readFile(target);
          const ext = path.extname(target).toLowerCase();
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
          res.end(buf);
          return;
        } catch {
          sendJson(res, 404, { error: 'Web UI dist not built yet' });
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  return { server, store };
}

// Start server when run directly
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  const host = process.env.GATEWAY_HOST || '0.0.0.0';
  const port = Number(process.env.GATEWAY_PORT || '8080');
  const dataDir = process.env.VIDEORC_DATA_DIR || '/data/videorc';
  const extraMediaDirs = (process.env.VIDEORC_EXTRA_MEDIA_DIRS || '')
    .split(':')
    .map((s) => s.trim())
    .filter(Boolean);
  const webUiDistDir =
    process.env.WEB_UI_DIST_DIR || path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../web-ui/dist');

  const webToken = process.env.GATEWAY_WEB_TOKEN || '';
  const agentToken = process.env.GATEWAY_AGENT_TOKEN || '';
  const devNoAuth = process.env.GATEWAY_DEV_NO_AUTH === '1';

  if (!devNoAuth && (!webToken || !agentToken)) {
    console.error(
      '[web-gateway] Refusing to start without GATEWAY_WEB_TOKEN and GATEWAY_AGENT_TOKEN (set GATEWAY_DEV_NO_AUTH=1 only for local dev).'
    );
    process.exit(1);
  }

  const { server } = createGatewayServer({
    host,
    port,
    dataDir,
    extraMediaDirs,
    webUiDistDir,
    auth: { webToken, agentToken, devNoAuth },
    upstream: {
      rendezvousPath: process.env.VIDEORC_BACKEND_RENDEZVOUS_PATH,
      videorcMcpPort: Number(process.env.VIDEORC_UPSTREAM_MCP_PORT || '7440'),
      videorcMcpAgentToken: process.env.VIDEORC_UPSTREAM_AGENT_TOKEN
    }
  });

  server.listen(port, host, () => {
    console.log(`[web-gateway] listening on http://${host}:${port} (dataDir=${dataDir})`);
  });
}
