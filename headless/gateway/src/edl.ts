/**
 * Non-Destructive EDL (Edit Decision List) Engine.
 *
 * Direct TypeScript implementation of the Lean 4 verified specification in
 * `headless/formal/HeadlessSpec/Edl.lean`. Every clip mutation enforces
 * `0 <= srcStartMs < srcEndMs <= asset.durationMs`, preserves duration on splits,
 * maps timeline timestamps strictly in-bounds to source media, and records
 * non-destructive undo/redo history + named agent takes + frame markup notes.
 */

import crypto from 'node:crypto';

export interface SourceAsset {
  id: string;
  filename: string;
  path: string;
  durationMs: number;
  width?: number;
  height?: number;
  fps?: number;
  hasAudio?: boolean;
  addedAt: string;
}

export interface Clip {
  id: string;
  sourceId: string;
  srcStartMs: number;
  srcEndMs: number;
  label?: string;
}

export type Timeline = Clip[];

export interface SourceFrameRef {
  clipIndex: number;
  clipId: string;
  sourceId: string;
  sourceTimeMs: number;
}

export interface HistoryStack {
  past: Timeline[];
  present: Timeline;
  future: Timeline[];
}

export interface Take {
  name: string;
  description?: string;
  createdBy: 'human' | 'agent';
  createdAt: string;
  history: HistoryStack;
}

export interface FrameAnnotationStroke {
  color: string;
  width: number;
  points: Array<{ x: number; y: number }>; // normalized [0..1]
}

export interface FrameNote {
  id: string;
  takeName: string;
  timelineTimeMs: number;
  sourceRef: SourceFrameRef | null;
  text: string;
  strokes: FrameAnnotationStroke[];
  annotatedImagePath?: string;
  cleanImagePath?: string;
  status: 'open' | 'ready_for_review' | 'accepted' | 'changes_requested';
  agentResponse?: string;
  createdAt: string;
  updatedAt: string;
}

export interface EditProject {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  assets: Record<string, SourceAsset>;
  activeTake: string;
  takes: Record<string, Take>;
  notes: FrameNote[];
}

export function clipDurationMs(clip: Clip): number {
  return Math.max(0, clip.srcEndMs - clip.srcStartMs);
}

export function isClipWellFormed(
  assets: Record<string, SourceAsset>,
  clip: Clip
): boolean {
  const asset = assets[clip.sourceId];
  if (!asset) return false;
  return (
    Number.isInteger(clip.srcStartMs) &&
    Number.isInteger(clip.srcEndMs) &&
    clip.srcStartMs >= 0 &&
    clip.srcStartMs < clip.srcEndMs &&
    clip.srcEndMs <= asset.durationMs
  );
}

export function isTimelineWellFormed(
  assets: Record<string, SourceAsset>,
  timeline: Timeline
): boolean {
  return timeline.every((clip) => isClipWellFormed(assets, clip));
}

export function totalDurationMs(timeline: Timeline): number {
  return timeline.reduce((sum, clip) => sum + clipDurationMs(clip), 0);
}

/** Mirror of `HeadlessSpec.Edl.Clip.trim`. */
export function trimClip(
  assets: Record<string, SourceAsset>,
  clip: Clip,
  newStartMs: number,
  newEndMs: number
): Clip | null {
  if (!isClipWellFormed(assets, clip)) return null;
  const start = Math.trunc(newStartMs);
  const end = Math.trunc(newEndMs);
  if (clip.srcStartMs <= start && start < end && end <= clip.srcEndMs) {
    return { ...clip, srcStartMs: start, srcEndMs: end };
  }
  return null;
}

/** Mirror of `HeadlessSpec.Edl.Clip.splitAt`. */
export function splitClipAt(
  assets: Record<string, SourceAsset>,
  clip: Clip,
  offsetMs: number
): [Clip, Clip] | null {
  if (!isClipWellFormed(assets, clip)) return null;
  const off = Math.trunc(offsetMs);
  const dur = clipDurationMs(clip);
  if (off > 0 && off < dur) {
    const splitPt = clip.srcStartMs + off;
    const left: Clip = { ...clip, id: crypto.randomUUID(), srcEndMs: splitPt };
    const right: Clip = { ...clip, id: crypto.randomUUID(), srcStartMs: splitPt };
    return [left, right];
  }
  return null;
}

/** Mirror of `HeadlessSpec.Edl.Clip.removeSpan` (Clean-Cut / silence excision). */
export function removeSpanFromClip(
  clip: Clip,
  remStartMs: number,
  remEndMs: number
): Clip[] {
  const rs = Math.trunc(remStartMs);
  const re = Math.trunc(remEndMs);
  if (re <= clip.srcStartMs || clip.srcEndMs <= rs || re <= rs) {
    return [clip];
  }
  const out: Clip[] = [];
  if (clip.srcStartMs < rs) {
    out.push({ ...clip, id: crypto.randomUUID(), srcEndMs: rs });
  }
  if (re < clip.srcEndMs) {
    out.push({ ...clip, id: crypto.randomUUID(), srcStartMs: re });
  }
  return out;
}

/** Mirror of `HeadlessSpec.Edl.Timeline.mapToSource`. */
export function mapTimelineToSource(
  timeline: Timeline,
  tMs: number
): SourceFrameRef | null {
  if (tMs < 0) return null;
  let remaining = Math.trunc(tMs);
  for (let i = 0; i < timeline.length; i++) {
    const clip = timeline[i];
    const dur = clipDurationMs(clip);
    if (remaining < dur) {
      return {
        clipIndex: i,
        clipId: clip.id,
        sourceId: clip.sourceId,
        sourceTimeMs: clip.srcStartMs + remaining
      };
    }
    remaining -= dur;
  }
  return null;
}

/** Mirror of `HeadlessSpec.Edl.Timeline.replaceAt`. */
export function replaceClipAt(
  assets: Record<string, SourceAsset>,
  timeline: Timeline,
  index: number,
  replacement: Clip[]
): Timeline | null {
  if (index < 0 || index >= timeline.length) return null;
  if (!isTimelineWellFormed(assets, replacement)) return null;
  return [...timeline.slice(0, index), ...replacement, ...timeline.slice(index + 1)];
}

/** Mirror of `HeadlessSpec.Edl.HistoryStack` operations. */
export function commitHistory(
  assets: Record<string, SourceAsset>,
  history: HistoryStack,
  next: Timeline
): HistoryStack {
  if (!isTimelineWellFormed(assets, next)) {
    throw new Error('Refusing to commit malformed timeline (violates Lean EDL invariant)');
  }
  return {
    past: [history.present, ...history.past].slice(0, 100),
    present: next,
    future: []
  };
}

export function undoHistory(history: HistoryStack): HistoryStack {
  if (history.past.length === 0) return history;
  const [prev, ...rest] = history.past;
  return {
    past: rest,
    present: prev,
    future: [history.present, ...history.future]
  };
}

export function redoHistory(history: HistoryStack): HistoryStack {
  if (history.future.length === 0) return history;
  const [next, ...rest] = history.future;
  return {
    past: [history.present, ...history.past],
    present: next,
    future: rest
  };
}

export function createEmptyProject(name: string): EditProject {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    name,
    createdAt: now,
    updatedAt: now,
    assets: {},
    activeTake: 'main',
    takes: {
      main: {
        name: 'main',
        description: 'Primary timeline',
        createdBy: 'human',
        createdAt: now,
        history: { past: [], present: [], future: [] }
      }
    },
    notes: []
  };
}

export function getActiveTimeline(project: EditProject): Timeline {
  const take = project.takes[project.activeTake];
  if (!take) {
    throw new Error(`Active take "${project.activeTake}" not found`);
  }
  return take.history.present;
}
