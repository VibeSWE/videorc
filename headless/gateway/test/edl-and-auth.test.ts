import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { allowGateway, allowToolExecution, buildProxiedMcpHeaders } from '../src/auth.js';
import {
  clipDurationMs,
  commitHistory,
  createEmptyProject,
  isClipWellFormed,
  mapTimelineToSource,
  redoHistory,
  removeSpanFromClip,
  splitClipAt,
  totalDurationMs,
  trimClip,
  undoHistory,
  type Clip,
  type SourceAsset
} from '../src/edl.js';
import { probeMedia, renderContactSheet, renderTimelineToMp4 } from '../src/ffmpeg.js';
import { createGatewayServer } from '../src/server.js';

const execFileAsync = promisify(execFile);

test('Auth invariants mirror Lean HeadlessSpec.GatewayAuth theorems', () => {
  // Unauthenticated only reaches healthz
  assert.equal(allowGateway('unauthenticated', 'healthz'), true);
  assert.equal(allowGateway('unauthenticated', 'webUi'), false);
  assert.equal(allowGateway('unauthenticated', 'editMcp'), false);
  assert.equal(allowGateway('unauthenticated', 'backendWsProxy'), false);

  // Agent client can reach MCP routes, NEVER backendWsProxy or adminBootstrap
  assert.equal(allowGateway('agentClient', 'editMcp'), true);
  assert.equal(allowGateway('agentClient', 'videorcMcpProxy'), true);
  assert.equal(allowGateway('agentClient', 'backendWsProxy'), false);
  assert.equal(allowGateway('agentClient', 'adminBootstrap'), false);

  // Nobody external can reach adminBootstrap
  assert.equal(allowGateway('webUser', 'adminBootstrap'), false);

  // Proxied MCP headers satisfy upstream loopback + no-Origin invariant
  const headers = buildProxiedMcpHeaders(7440, 'vrc_agent_secret');
  assert.equal(headers.Host, '127.0.0.1:7440');
  assert.equal('Origin' in headers, false);
  assert.equal(headers.Authorization, 'Bearer vrc_agent_secret');

  // Confirm gate invariant
  assert.equal(allowToolExecution('ask', false, false), false);
  assert.equal(allowToolExecution('ask', false, true), true);
  assert.equal(allowToolExecution('switch', true, false), false);
  assert.equal(allowToolExecution('switch', true, true), true);
  assert.equal(allowToolExecution('switch', false, false), true);
});

test('EDL operations uphold Lean HeadlessSpec.Edl theorems (trim, split, removeSpan, mapToSource, undo/redo)', () => {
  const assets: Record<string, SourceAsset> = {
    a1: { id: 'a1', filename: 'test.mp4', path: '/tmp/test.mp4', durationMs: 10_000, addedAt: '' }
  };
  const clip: Clip = { id: 'c1', sourceId: 'a1', srcStartMs: 1000, srcEndMs: 9000 };
  assert.equal(isClipWellFormed(assets, clip), true);

  // Trim
  const trimmed = trimClip(assets, clip, 2000, 8000);
  assert.ok(trimmed);
  assert.equal(isClipWellFormed(assets, trimmed), true);
  assert.ok(clipDurationMs(trimmed) <= clipDurationMs(clip));
  assert.equal(trimClip(assets, clip, 500, 8000), null); // out of clip bounds
  assert.equal(trimClip(assets, clip, 5000, 5000), null); // empty clip rejected

  // Split: preserves duration and contiguous join
  const split = splitClipAt(assets, trimmed, 2500);
  assert.ok(split);
  const [left, right] = split;
  assert.equal(isClipWellFormed(assets, left), true);
  assert.equal(isClipWellFormed(assets, right), true);
  assert.equal(clipDurationMs(left) + clipDurationMs(right), clipDurationMs(trimmed));
  assert.equal(left.srcEndMs, right.srcStartMs);

  // Interior span removal reduces duration by exact span width
  const cutClips = removeSpanFromClip(trimmed, 3000, 5000);
  assert.equal(cutClips.length, 2);
  assert.equal(totalDurationMs(cutClips), clipDurationMs(trimmed) - 2000);

  // Timeline -> Source frame mapping stays strictly in bounds
  const ref1 = mapTimelineToSource(cutClips, 500);
  assert.deepEqual(ref1?.sourceTimeMs, 2500);
  const ref2 = mapTimelineToSource(cutClips, 1500);
  assert.deepEqual(ref2?.sourceTimeMs, 5500);
  assert.equal(mapTimelineToSource(cutClips, totalDurationMs(cutClips)), null);

  // Undo/redo round-trip
  let hist = { past: [] as Clip[][], present: [clip], future: [] as Clip[][] };
  hist = commitHistory(assets, hist, cutClips);
  assert.equal(totalDurationMs(hist.present), 4000);
  hist = undoHistory(hist);
  assert.equal(totalDurationMs(hist.present), 8000);
  hist = redoHistory(hist);
  assert.equal(totalDurationMs(hist.present), 4000);
});

test('End-to-end FFmpeg + Streamable HTTP MCP editing pipeline', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'videorc-headless-e2e-'));
  try {
    const mediaDir = path.join(tmpDir, 'media');
    await fsp.mkdir(mediaDir, { recursive: true });
    const sampleMp4 = path.join(mediaDir, 'sample.mp4');

    // Generate a 4-second synthetic test video with audio via FFmpeg
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=30:duration=4',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=4',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      sampleMp4
    ]);

    const probed = await probeMedia(sampleMp4);
    assert.ok(probed.durationMs >= 3900 && probed.durationMs <= 4100);
    assert.equal(probed.hasAudio, true);

    // Boot gateway on ephemeral port
    const { server } = createGatewayServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: tmpDir,
      extraMediaDirs: [],
      auth: { webToken: 'web-secret', agentToken: 'agent-secret' },
      upstream: { videorcMcpPort: 7440 }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Public healthz works without auth
      const healthRes = await fetch(`${base}/healthz`);
      assert.equal(healthRes.status, 200);

      // 2. Agent token is blocked from /api/projects (webUser-only)
      const blocked = await fetch(`${base}/api/projects`, {
        headers: { Authorization: 'Bearer agent-secret' }
      });
      assert.equal(blocked.status, 403);

      // 3. Agent creates project via /mcp/edit, removes 1s middle span, renders contact sheet & MP4
      const callMcp = async (method: string, params?: Record<string, unknown>) => {
        const res = await fetch(`${base}/mcp/edit`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer agent-secret',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
        });
        assert.equal(res.status, 200);
        return (await res.json()) as { result: { structuredContent?: Record<string, unknown>; tools?: unknown[] } };
      };

      const toolsList = await callMcp('tools/list');
      assert.ok((toolsList.result.tools?.length ?? 0) >= 15);

      const created = await callMcp('tools/call', {
        name: 'create_project',
        arguments: { name: 'Episode 1 Cut', mediaPaths: [sampleMp4] }
      });
      const projectId = String(created.result.structuredContent?.id);
      assert.ok(projectId);

      // Remove [1000ms, 2000ms) -> 4s clip becomes 3s across 2 clips
      const cut = await callMcp('tools/call', {
        name: 'edit_remove_span',
        arguments: { projectId, clipIndex: 0, remStartMs: 1000, remEndMs: 2000 }
      });
      assert.equal(cut.result.structuredContent?.clipCount, 2);
      const expectedDur = Number(cut.result.structuredContent?.totalDurationMs);
      assert.ok(expectedDur >= 2900 && expectedDur <= 3100);

      // Contact sheet proof strip
      const strip = await callMcp('tools/call', {
        name: 'render_contact_sheet',
        arguments: { projectId, frameCount: 4 }
      });
      const stripPath = String(strip.result.structuredContent?.outPath);
      const stripStat = await fsp.stat(stripPath);
      assert.ok(stripStat.size > 1000);

      // Render non-destructive MP4 export and check duration matches EDL
      const exported = await callMcp('tools/call', {
        name: 'render_export',
        arguments: { projectId, outputName: 'ep1_clean' }
      });
      const exportPath = String(exported.result.structuredContent?.outPath);
      const exportProbe = await probeMedia(exportPath);
      assert.ok(
        Math.abs(exportProbe.durationMs - expectedDur) < 250,
        `Export duration ${exportProbe.durationMs}ms differed from EDL ${expectedDur}ms`
      );
    } finally {
      server.close();
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
