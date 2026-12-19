/**
 * FFmpeg & FFprobe execution layer for non-destructive timeline rendering,
 * frame extraction, and contact-sheet proof strips.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { EditProject, SourceAsset, Timeline } from './edl.js';
import { isTimelineWellFormed, mapTimelineToSource, totalDurationMs } from './edl.js';

const execFileAsync = promisify(execFile);

const FFMPEG_BIN = process.env.VIDEORC_FFMPEG_PATH || 'ffmpeg';
const FFPROBE_BIN = process.env.VIDEORC_FFPROBE_PATH || 'ffprobe';

export interface ProbeResult {
  durationMs: number;
  width?: number;
  height?: number;
  fps?: number;
  hasAudio: boolean;
}

export async function probeMedia(filePath: string): Promise<ProbeResult> {
  const { stdout } = await execFileAsync(FFPROBE_BIN, [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath
  ]);
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
      duration?: string;
    }>;
  };
  const streams = parsed.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  const hasAudio = streams.some((s) => s.codec_type === 'audio');
  const rawDur = Number(parsed.format?.duration ?? video?.duration ?? '0');
  const durationMs = Math.max(1, Math.round(rawDur * 1000));

  let fps: number | undefined;
  if (video?.r_frame_rate && video.r_frame_rate.includes('/')) {
    const [num, den] = video.r_frame_rate.split('/').map(Number);
    if (den > 0 && Number.isFinite(num / den)) {
      fps = Math.round((num / den) * 1000) / 1000;
    }
  }

  return {
    durationMs,
    width: video?.width,
    height: video?.height,
    fps,
    hasAudio
  };
}

/** Extract a single frame from a source asset at `timeMs` (ms) as PNG or JPEG. */
export async function extractFrame(
  sourcePath: string,
  timeMs: number,
  outPath: string
): Promise<string> {
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  const sec = (Math.max(0, timeMs) / 1000).toFixed(3);
  await execFileAsync(FFMPEG_BIN, [
    '-y',
    '-ss',
    sec,
    '-i',
    sourcePath,
    '-frames:v',
    '1',
    '-q:v',
    '2',
    outPath
  ]);
  return outPath;
}

/**
 * Render an N-frame proof contact sheet across a timeline so an AI agent can
 * visually inspect pacing, cuts, and framing without streaming full video.
 */
export async function renderContactSheet(
  project: EditProject,
  takeName: string,
  outPath: string,
  frameCount = 6
): Promise<{ outPath: string; frames: Array<{ timelineMs: number; sourceId: string; sourceMs: number }> }> {
  const take = project.takes[takeName];
  if (!take) throw new Error(`Take "${takeName}" not found`);
  const timeline = take.history.present;
  if (!isTimelineWellFormed(project.assets, timeline)) {
    throw new Error('Timeline failed EDL well-formedness check');
  }
  const dur = totalDurationMs(timeline);
  if (dur <= 0) throw new Error('Timeline is empty');

  const count = Math.max(1, Math.min(12, frameCount));
  const tmpDir = path.join(path.dirname(outPath), `.strip-${Date.now()}`);
  await fs.mkdir(tmpDir, { recursive: true });

  const sampled: Array<{ timelineMs: number; sourceId: string; sourceMs: number }> = [];
  const frameFiles: string[] = [];

  try {
    for (let i = 0; i < count; i++) {
      const tMs = count === 1 ? Math.floor(dur / 2) : Math.floor((i * (dur - 1)) / (count - 1));
      const ref = mapTimelineToSource(timeline, tMs);
      if (!ref) continue;
      const asset = project.assets[ref.sourceId];
      if (!asset) continue;
      const frameFile = path.join(tmpDir, `frame_${String(i).padStart(2, '0')}.png`);
      await extractFrame(asset.path, ref.sourceTimeMs, frameFile);
      frameFiles.push(frameFile);
      sampled.push({ timelineMs: tMs, sourceId: ref.sourceId, sourceMs: ref.sourceTimeMs });
    }

    if (frameFiles.length === 0) {
      throw new Error('No frames could be extracted for contact sheet');
    }

    await fs.mkdir(path.dirname(outPath), { recursive: true });
    const cols = Math.min(3, frameFiles.length);
    const rows = Math.ceil(frameFiles.length / cols);
    const pattern = path.join(tmpDir, 'frame_%02d.png');

    await execFileAsync(FFMPEG_BIN, [
      '-y',
      '-framerate',
      '1',
      '-i',
      pattern,
      '-vf',
      `scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,tile=${cols}x${rows}`,
      '-frames:v',
      '1',
      '-q:v',
      '3',
      outPath
    ]);

    return { outPath, frames: sampled };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Non-destructively render a verified `Timeline` to an MP4 export via FFmpeg `filter_complex`.
 * Original source files on the PVC are never modified.
 */
export async function renderTimelineToMp4(
  assets: Record<string, SourceAsset>,
  timeline: Timeline,
  outPath: string
): Promise<{ outPath: string; expectedDurationMs: number }> {
  if (!isTimelineWellFormed(assets, timeline)) {
    throw new Error('Cannot render malformed timeline (violates Lean EDL invariant)');
  }
  if (timeline.length === 0) {
    throw new Error('Cannot render an empty timeline');
  }

  await fs.mkdir(path.dirname(outPath), { recursive: true });

  // Deduplicate source file inputs
  const uniqueSources: SourceAsset[] = [];
  const sourceIndexById = new Map<string, number>();
  for (const clip of timeline) {
    if (!sourceIndexById.has(clip.sourceId)) {
      const asset = assets[clip.sourceId];
      if (!asset) throw new Error(`Missing source asset "${clip.sourceId}"`);
      sourceIndexById.set(clip.sourceId, uniqueSources.length);
      uniqueSources.push(asset);
    }
  }

  const allHaveAudio = uniqueSources.every((s) => s.hasAudio);
  const inputArgs = uniqueSources.flatMap((s) => ['-i', s.path]);
  const filters: string[] = [];
  const concatInputs: string[] = [];

  for (let i = 0; i < timeline.length; i++) {
    const clip = timeline[i];
    const inIdx = sourceIndexById.get(clip.sourceId)!;
    const startSec = (clip.srcStartMs / 1000).toFixed(3);
    const endSec = (clip.srcEndMs / 1000).toFixed(3);

    filters.push(
      `[${inIdx}:v]trim=start=${startSec}:end=${endSec},setpts=PTS-STARTPTS[v${i}]`
    );
    if (allHaveAudio) {
      filters.push(
        `[${inIdx}:a]atrim=start=${startSec}:end=${endSec},asetpts=PTS-STARTPTS[a${i}]`
      );
      concatInputs.push(`[v${i}][a${i}]`);
    } else {
      concatInputs.push(`[v${i}]`);
    }
  }

  const concatSpec = allHaveAudio
    ? `${concatInputs.join('')}concat=n=${timeline.length}:v=1:a=1[vout][aout]`
    : `${concatInputs.join('')}concat=n=${timeline.length}:v=1:a=0[vout]`;
  filters.push(concatSpec);

  const mapArgs = allHaveAudio
    ? ['-map', '[vout]', '-map', '[aout]', '-c:a', 'aac', '-b:a', '192k']
    : ['-map', '[vout]', '-an'];

  await execFileAsync(FFMPEG_BIN, [
    '-y',
    ...inputArgs,
    '-filter_complex',
    filters.join(';'),
    ...mapArgs,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    outPath
  ]);

  return {
    outPath,
    expectedDurationMs: totalDurationMs(timeline)
  };
}
