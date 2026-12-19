/**
 * Streamable HTTP JSON-RPC 2.0 MCP Server (`/mcp/edit`) for agentic video editing.
 *
 * Exposes non-destructive EDL editing, named takes, frame annotation review,
 * contact-sheet inspection, and FFmpeg exports—all strictly guarded by the
 * invariants proved in `headless/formal/HeadlessSpec/Edl.lean` and `GatewayAuth.lean`.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { allowToolExecution, type ConfirmMode } from './auth.js';
import {
  clipDurationMs,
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
  type EditProject
} from './edl.js';
import { extractFrame, probeMedia, renderContactSheet, renderTimelineToMp4 } from './ffmpeg.js';
import type { ProjectStore } from './store.js';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface McpToolDef {
  name: string;
  description: string;
  confirm: ConfirmMode;
  inputSchema: Record<string, unknown>;
}

const TOOL_DEFS: McpToolDef[] = [
  {
    name: 'list_media',
    description: 'List source video files available on the shared PVC (Videorc recordings + imported media).',
    confirm: 'never',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'list_projects',
    description: 'List non-destructive video edit projects stored on the PVC.',
    confirm: 'never',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'create_project',
    description: 'Create a new non-destructive edit project, optionally importing initial media paths onto the main take.',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        mediaPaths: { type: 'array', items: { type: 'string' } }
      },
      required: ['name']
    }
  },
  {
    name: 'get_project',
    description: 'Inspect a project: assets, active take, clips, total duration, takes list, and open human frame notes.',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      required: ['projectId']
    }
  },
  {
    name: 'import_media',
    description: 'Probe a video file on the PVC via ffprobe, register it as an immutable SourceAsset, and optionally append it to the active take.',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        filePath: { type: 'string' },
        appendToTimeline: { type: 'boolean' }
      },
      required: ['projectId', 'filePath']
    }
  },
  {
    name: 'edit_trim_clip',
    description: 'Trim a clip to [newStartMs, newEndMs) within its current bounds (Lean-verified bounds safety).',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        clipIndex: { type: 'integer' },
        newStartMs: { type: 'integer' },
        newEndMs: { type: 'integer' }
      },
      required: ['projectId', 'clipIndex', 'newStartMs', 'newEndMs']
    }
  },
  {
    name: 'edit_split_clip',
    description: 'Split a clip at a strictly interior offsetMs into two contiguous clips with zero duration drift.',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        clipIndex: { type: 'integer' },
        offsetMs: { type: 'integer' }
      },
      required: ['projectId', 'clipIndex', 'offsetMs']
    }
  },
  {
    name: 'edit_remove_span',
    description: 'Remove a source-time span [remStartMs, remEndMs) from a clip (Clean-Cut / silence or retake removal).',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        clipIndex: { type: 'integer' },
        remStartMs: { type: 'integer' },
        remEndMs: { type: 'integer' }
      },
      required: ['projectId', 'clipIndex', 'remStartMs', 'remEndMs']
    }
  },
  {
    name: 'edit_delete_clip',
    description: 'Delete a clip from the active timeline (non-destructive; original media untouched, undoable).',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        clipIndex: { type: 'integer' }
      },
      required: ['projectId', 'clipIndex']
    }
  },
  {
    name: 'create_take',
    description: 'Fork the active take into a new named take so the user can compare multiple agent versions in the web UI.',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        takeName: { type: 'string' },
        description: { type: 'string' },
        activate: { type: 'boolean' }
      },
      required: ['projectId', 'takeName']
    }
  },
  {
    name: 'switch_take',
    description: 'Switch the project active take.',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        takeName: { type: 'string' }
      },
      required: ['projectId', 'takeName']
    }
  },
  {
    name: 'undo',
    description: 'Undo the last edit on the active take.',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      required: ['projectId']
    }
  },
  {
    name: 'redo',
    description: 'Redo the last undone edit on the active take.',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      required: ['projectId']
    }
  },
  {
    name: 'list_frame_notes',
    description: 'Read human frame annotations & markup notes left in the web UI, including exact mapped source timestamps.',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      required: ['projectId']
    }
  },
  {
    name: 'mark_note_ready',
    description: 'Mark a human frame note ready for review with a summary of the agent edit.',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        noteId: { type: 'string' },
        agentResponse: { type: 'string' }
      },
      required: ['projectId', 'noteId', 'agentResponse']
    }
  },
  {
    name: 'render_contact_sheet',
    description: 'Render a multi-frame JPEG contact sheet across the active take so you can visually verify your cuts.',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        takeName: { type: 'string' },
        frameCount: { type: 'integer' }
      },
      required: ['projectId']
    }
  },
  {
    name: 'extract_timeline_frame',
    description: 'Extract a single frame at edited timelineTimeMs using the Lean-verified timeline->source mapper.',
    confirm: 'never',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        timelineTimeMs: { type: 'integer' }
      },
      required: ['projectId', 'timelineTimeMs']
    }
  },
  {
    name: 'render_export',
    description: 'Render the active take non-destructively to an MP4 export via FFmpeg. Set humanApproved=true if overwriteExisting=true.',
    confirm: 'switch',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        takeName: { type: 'string' },
        outputName: { type: 'string' },
        overwriteExisting: { type: 'boolean' },
        humanApproved: { type: 'boolean' }
      },
      required: ['projectId']
    }
  }
];

function summarizeProject(p: EditProject) {
  const tl = getActiveTimeline(p);
  return {
    id: p.id,
    name: p.name,
    activeTake: p.activeTake,
    takes: Object.keys(p.takes),
    totalDurationMs: totalDurationMs(tl),
    clipCount: tl.length,
    clips: tl.map((c, idx) => ({
      index: idx,
      id: c.id,
      sourceId: c.sourceId,
      srcStartMs: c.srcStartMs,
      srcEndMs: c.srcEndMs,
      durationMs: clipDurationMs(c),
      label: c.label
    })),
    assets: Object.values(p.assets),
    openNotes: p.notes.filter((n) => n.status === 'open' || n.status === 'changes_requested').length
  };
}

export async function handleEditMcpRpc(
  store: ProjectStore,
  extraMediaDirs: string[],
  req: JsonRpcRequest
): Promise<Record<string, unknown>> {
  const id = req.id ?? null;

  if (req.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'videorc-headless-edit', version: '0.1.0' }
      }
    };
  }

  if (req.method === 'notifications/initialized') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (req.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: TOOL_DEFS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema
        }))
      }
    };
  }

  if (req.method !== 'tools/call') {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` }
    };
  }

  const name = String(req.params?.name ?? '');
  const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
  const def = TOOL_DEFS.find((t) => t.name === name);
  if (!def) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: `Unknown tool: ${name}` }
    };
  }

  try {
    const data = await executeEditTool(store, extraMediaDirs, def, args);
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        structuredContent: data
      }
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }]
      }
    };
  }
}

async function requireProject(store: ProjectStore, args: Record<string, unknown>): Promise<EditProject> {
  const projectId = String(args.projectId ?? '');
  const project = await store.loadProject(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  return project;
}

async function registerMediaFile(
  store: ProjectStore,
  extraMediaDirs: string[],
  project: EditProject,
  filePath: string,
  append: boolean
) {
  const resolved = path.resolve(filePath);
  if (!store.isAllowedMediaPath(resolved, extraMediaDirs)) {
    throw new Error(`Media path outside allowed data directory: ${filePath}`);
  }
  const probed = await probeMedia(resolved);
  const existing = Object.values(project.assets).find((a) => a.path === resolved);
  const asset =
    existing ??
    ({
      id: crypto.randomUUID(),
      filename: path.basename(resolved),
      path: resolved,
      durationMs: probed.durationMs,
      width: probed.width,
      height: probed.height,
      fps: probed.fps,
      hasAudio: probed.hasAudio,
      addedAt: new Date().toISOString()
    });
  project.assets[asset.id] = asset;

  if (append) {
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
  return asset;
}

async function executeEditTool(
  store: ProjectStore,
  extraMediaDirs: string[],
  def: McpToolDef,
  args: Record<string, unknown>
): Promise<unknown> {
  switch (def.name) {
    case 'list_media':
      return { media: await store.listAvailableMedia(extraMediaDirs) };

    case 'list_projects':
      return { projects: await store.listProjects() };

    case 'create_project': {
      const name = String(args.name ?? '').trim();
      if (!name) throw new Error('name is required');
      const project = createEmptyProject(name);
      const mediaPaths = Array.isArray(args.mediaPaths) ? args.mediaPaths.map(String) : [];
      for (const mp of mediaPaths) {
        await registerMediaFile(store, extraMediaDirs, project, mp, true);
      }
      await store.saveProject(project);
      return summarizeProject(project);
    }

    case 'get_project': {
      const project = await requireProject(store, args);
      return summarizeProject(project);
    }

    case 'import_media': {
      const project = await requireProject(store, args);
      const asset = await registerMediaFile(
        store,
        extraMediaDirs,
        project,
        String(args.filePath ?? ''),
        args.appendToTimeline !== false
      );
      await store.saveProject(project);
      return { asset, project: summarizeProject(project) };
    }

    case 'edit_trim_clip': {
      const project = await requireProject(store, args);
      const take = project.takes[project.activeTake];
      const tl = take.history.present;
      const idx = Number(args.clipIndex);
      const clip = tl[idx];
      if (!clip) throw new Error(`Clip index ${idx} out of range`);
      const trimmed = trimClip(project.assets, clip, Number(args.newStartMs), Number(args.newEndMs));
      if (!trimmed) {
        throw new Error('Invalid trim bounds (must satisfy clip.srcStartMs <= newStartMs < newEndMs <= clip.srcEndMs)');
      }
      const next = replaceClipAt(project.assets, tl, idx, [trimmed]);
      if (!next) throw new Error('Failed to replace clip');
      take.history = commitHistory(project.assets, take.history, next);
      await store.saveProject(project);
      return summarizeProject(project);
    }

    case 'edit_split_clip': {
      const project = await requireProject(store, args);
      const take = project.takes[project.activeTake];
      const tl = take.history.present;
      const idx = Number(args.clipIndex);
      const clip = tl[idx];
      if (!clip) throw new Error(`Clip index ${idx} out of range`);
      const split = splitClipAt(project.assets, clip, Number(args.offsetMs));
      if (!split) {
        throw new Error('Invalid split offsetMs (must be strictly inside 0 < offsetMs < clip.durationMs)');
      }
      const next = replaceClipAt(project.assets, tl, idx, [split[0], split[1]]);
      if (!next) throw new Error('Failed to replace split clip');
      take.history = commitHistory(project.assets, take.history, next);
      await store.saveProject(project);
      return summarizeProject(project);
    }

    case 'edit_remove_span': {
      const project = await requireProject(store, args);
      const take = project.takes[project.activeTake];
      const tl = take.history.present;
      const idx = Number(args.clipIndex);
      const clip = tl[idx];
      if (!clip) throw new Error(`Clip index ${idx} out of range`);
      const replacement = removeSpanFromClip(clip, Number(args.remStartMs), Number(args.remEndMs));
      const next = replaceClipAt(project.assets, tl, idx, replacement);
      if (!next) throw new Error('Failed to apply span removal');
      take.history = commitHistory(project.assets, take.history, next);
      await store.saveProject(project);
      return summarizeProject(project);
    }

    case 'edit_delete_clip': {
      const project = await requireProject(store, args);
      const take = project.takes[project.activeTake];
      const tl = take.history.present;
      const idx = Number(args.clipIndex);
      const next = replaceClipAt(project.assets, tl, idx, []);
      if (!next) throw new Error(`Clip index ${idx} out of range`);
      take.history = commitHistory(project.assets, take.history, next);
      await store.saveProject(project);
      return summarizeProject(project);
    }

    case 'create_take': {
      const project = await requireProject(store, args);
      const takeName = String(args.takeName ?? '').trim();
      if (!takeName) throw new Error('takeName is required');
      if (project.takes[takeName]) throw new Error(`Take "${takeName}" already exists`);
      const base = project.takes[project.activeTake].history.present.map((c) => ({ ...c }));
      project.takes[takeName] = {
        name: takeName,
        description: args.description ? String(args.description) : undefined,
        createdBy: 'agent',
        createdAt: new Date().toISOString(),
        history: { past: [], present: base, future: [] }
      };
      if (args.activate !== false) {
        project.activeTake = takeName;
      }
      await store.saveProject(project);
      return summarizeProject(project);
    }

    case 'switch_take': {
      const project = await requireProject(store, args);
      const takeName = String(args.takeName ?? '');
      if (!project.takes[takeName]) throw new Error(`Take "${takeName}" not found`);
      project.activeTake = takeName;
      await store.saveProject(project);
      return summarizeProject(project);
    }

    case 'undo': {
      const project = await requireProject(store, args);
      const take = project.takes[project.activeTake];
      take.history = undoHistory(take.history);
      await store.saveProject(project);
      return summarizeProject(project);
    }

    case 'redo': {
      const project = await requireProject(store, args);
      const take = project.takes[project.activeTake];
      take.history = redoHistory(take.history);
      await store.saveProject(project);
      return summarizeProject(project);
    }

    case 'list_frame_notes': {
      const project = await requireProject(store, args);
      return { notes: project.notes };
    }

    case 'mark_note_ready': {
      const project = await requireProject(store, args);
      const note = project.notes.find((n) => n.id === String(args.noteId ?? ''));
      if (!note) throw new Error('Note not found');
      note.status = 'ready_for_review';
      note.agentResponse = String(args.agentResponse ?? '');
      note.updatedAt = new Date().toISOString();
      await store.saveProject(project);
      return { note };
    }

    case 'render_contact_sheet': {
      const project = await requireProject(store, args);
      const takeName = args.takeName ? String(args.takeName) : project.activeTake;
      const frameCount = args.frameCount ? Number(args.frameCount) : 6;
      const filename = `${project.id}_${takeName}_strip_${Date.now()}.jpg`;
      const outPath = path.join(store.artifactsDir, filename);
      const res = await renderContactSheet(project, takeName, outPath, frameCount);
      return {
        artifactUrl: `/api/artifacts/${filename}`,
        outPath: res.outPath,
        frames: res.frames
      };
    }

    case 'extract_timeline_frame': {
      const project = await requireProject(store, args);
      const tl = getActiveTimeline(project);
      const tMs = Number(args.timelineTimeMs);
      const ref = mapTimelineToSource(tl, tMs);
      if (!ref) throw new Error(`Timestamp ${tMs}ms is outside timeline duration ${totalDurationMs(tl)}ms`);
      const asset = project.assets[ref.sourceId];
      const filename = `${project.id}_frame_${tMs}ms_${Date.now()}.jpg`;
      const outPath = path.join(store.artifactsDir, filename);
      await extractFrame(asset.path, ref.sourceTimeMs, outPath);
      return {
        artifactUrl: `/api/artifacts/${filename}`,
        outPath,
        sourceRef: ref
      };
    }

    case 'render_export': {
      const overwrite = Boolean(args.overwriteExisting);
      const humanApproved = Boolean(args.humanApproved);
      if (!allowToolExecution(def.confirm, overwrite, humanApproved)) {
        throw new Error('Overwriting an existing export requires explicit human approval (humanApproved=true).');
      }
      const project = await requireProject(store, args);
      const takeName = args.takeName ? String(args.takeName) : project.activeTake;
      const take = project.takes[takeName];
      if (!take) throw new Error(`Take "${takeName}" not found`);
      const safeName = (args.outputName ? String(args.outputName) : `${project.name}-${takeName}-${Date.now()}`)
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .replace(/\.mp4$/i, '');
      const outPath = path.join(store.exportsDir, `${safeName}.mp4`);
      const res = await renderTimelineToMp4(project.assets, take.history.present, outPath);
      return {
        exportUrl: `/api/exports/${path.basename(res.outPath)}`,
        outPath: res.outPath,
        expectedDurationMs: res.expectedDurationMs
      };
    }

    default:
      throw new Error(`Unhandled tool: ${def.name}`);
  }
}
