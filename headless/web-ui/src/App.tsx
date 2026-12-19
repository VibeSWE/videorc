import React, { useEffect, useMemo, useRef, useState } from 'react';

interface SourceAsset {
  id: string;
  filename: string;
  path: string;
  durationMs: number;
  width?: number;
  height?: number;
  fps?: number;
}

interface Clip {
  id: string;
  sourceId: string;
  srcStartMs: number;
  srcEndMs: number;
  label?: string;
}

interface FrameNote {
  id: string;
  takeName: string;
  timelineTimeMs: number;
  sourceRef: { clipIndex: number; sourceId: string; sourceTimeMs: number } | null;
  text: string;
  annotatedImagePath?: string;
  status: 'open' | 'ready_for_review' | 'accepted' | 'changes_requested';
  agentResponse?: string;
  createdAt: string;
}

interface EditProject {
  id: string;
  name: string;
  activeTake: string;
  assets: Record<string, SourceAsset>;
  takes: Record<
    string,
    {
      name: string;
      createdBy: 'human' | 'agent';
      history: { past: Clip[][]; present: Clip[]; future: Clip[][] };
    }
  >;
  notes: FrameNote[];
}

interface MediaFile {
  filename: string;
  path: string;
  sizeBytes: number;
}

function fmtMs(ms: number): string {
  const totalSec = Math.max(0, ms) / 1000;
  const m = Math.floor(totalSec / 60);
  const s = (totalSec % 60).toFixed(2).padStart(5, '0');
  return `${m}:${s}`;
}

export function App() {
  const [token, setToken] = useState<string>(() => localStorage.getItem('videorc_gateway_token') || '');
  const [authError, setAuthError] = useState<string | null>(null);
  const [projects, setProjects] = useState<Array<{ id: string; name: string; activeTake: string; noteCount: number }>>([]);
  const [project, setProject] = useState<EditProject | null>(null);
  const [media, setMedia] = useState<MediaFile[]>([]);
  const [backendStatus, setBackendStatus] = useState<{ reachable: boolean; port?: number; error?: string } | null>(null);

  const [selectedClipIdx, setSelectedClipIdx] = useState<number>(0);
  const [newProjectName, setNewProjectName] = useState('');
  const [statusMsg, setStatusMsg] = useState<string>('');
  const [contactSheetUrl, setContactSheetUrl] = useState<string | null>(null);
  const [exportUrl, setExportUrl] = useState<string | null>(null);

  // Frame annotation state
  const [annotateMode, setAnnotateMode] = useState(false);
  const [noteText, setNoteText] = useState('');
  const [strokes, setStrokes] = useState<Array<{ color: string; width: number; points: Array<{ x: number; y: number }> }>>([]);
  const drawingRef = useRef(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // Trim/Remove Span inputs for manual fallback
  const [trimStart, setTrimStart] = useState('0');
  const [trimEnd, setTrimEnd] = useState('0');
  const [remStart, setRemStart] = useState('0');
  const [remEnd, setRemEnd] = useState('0');

  const apiFetch = async (url: string, init?: RequestInit) => {
    const headers: Record<string, string> = {
      ...(init?.headers as Record<string, string> | undefined)
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(url, { ...init, headers });
    if (res.status === 401 || res.status === 403) {
      setAuthError('Enter your Gateway Web Token (GATEWAY_WEB_TOKEN) in the top bar.');
      throw new Error(`Unauthorized (${res.status})`);
    }
    setAuthError(null);
    return res;
  };

  const refreshAll = async (activeProjectId?: string) => {
    try {
      const [pRes, mRes, hRes] = await Promise.all([
        apiFetch('/api/projects'),
        apiFetch('/api/media'),
        apiFetch('/api/backend/health')
      ]);
      const pJson = (await pRes.json()) as { projects: typeof projects };
      const mJson = (await mRes.json()) as { media: MediaFile[] };
      const hJson = (await hRes.json()) as { upstream: { reachable: boolean; port?: number; error?: string } };
      setProjects(pJson.projects || []);
      setMedia(mJson.media || []);
      setBackendStatus(hJson.upstream || null);

      const targetId = activeProjectId ?? project?.id ?? pJson.projects?.[0]?.id;
      if (targetId) {
        const one = await apiFetch(`/api/projects/${targetId}`);
        if (one.ok) {
          const data = (await one.json()) as { project: EditProject };
          setProject(data.project);
        }
      }
    } catch {
      // authError or network state already shown
    }
  };

  useEffect(() => {
    void refreshAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const activeTake = project ? project.takes[project.activeTake] : null;
  const clips = activeTake?.history.present ?? [];
  const selectedClip = clips[selectedClipIdx] ?? clips[0] ?? null;
  const selectedAsset = selectedClip && project ? project.assets[selectedClip.sourceId] : null;
  const totalDurMs = useMemo(
    () => clips.reduce((s, c) => s + Math.max(0, c.srcEndMs - c.srcStartMs), 0),
    [clips]
  );

  useEffect(() => {
    if (selectedClip) {
      setTrimStart(String(selectedClip.srcStartMs));
      setTrimEnd(String(selectedClip.srcEndMs));
      const mid = Math.floor((selectedClip.srcStartMs + selectedClip.srcEndMs) / 2);
      setRemStart(String(Math.max(selectedClip.srcStartMs, mid - 500)));
      setRemEnd(String(Math.min(selectedClip.srcEndMs, mid + 500)));
    }
  }, [selectedClip?.id, selectedClip?.srcStartMs, selectedClip?.srcEndMs]);

  const runOp = async (payload: Record<string, unknown>, label: string) => {
    if (!project) return;
    setStatusMsg(`Running ${label}...`);
    const res = await apiFetch(`/api/projects/${project.id}/op`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) {
      setStatusMsg(`Error: ${data.error || res.statusText}`);
      return;
    }
    setProject(data.project);
    setStatusMsg(`${label} applied.`);
  };

  const createProject = async () => {
    const name = newProjectName.trim() || `Edit ${projects.length + 1}`;
    const res = await apiFetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name })
    });
    const data = await res.json();
    setNewProjectName('');
    setProject(data.project);
    setSelectedClipIdx(0);
    await refreshAll(data.project.id);
  };

  const importMedia = async (filePath: string) => {
    if (!project) return;
    setStatusMsg('Probing & importing clip...');
    const res = await apiFetch(`/api/projects/${project.id}/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath, append: true })
    });
    const data = await res.json();
    if (res.ok) {
      setProject(data.project);
      setStatusMsg(`Imported ${data.asset.filename}`);
    } else {
      setStatusMsg(`Import failed: ${data.error}`);
    }
  };

  const handleUpload = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    setStatusMsg(`Uploading ${file.name}...`);
    const res = await apiFetch(`/api/media/upload?filename=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      body: file
    });
    const data = await res.json();
    if (res.ok) {
      setStatusMsg(`Uploaded ${data.filename}`);
      await refreshAll();
      if (project) await importMedia(data.path);
    } else {
      setStatusMsg(`Upload failed: ${data.error}`);
    }
  };

  const computeCurrentTimelineMs = (): number => {
    let offset = 0;
    for (let i = 0; i < selectedClipIdx && i < clips.length; i++) {
      offset += clips[i].srcEndMs - clips[i].srcStartMs;
    }
    if (selectedClip && videoRef.current) {
      const curSrcMs = Math.round(videoRef.current.currentTime * 1000);
      const local = Math.max(0, Math.min(selectedClip.srcEndMs - selectedClip.srcStartMs - 1, curSrcMs - selectedClip.srcStartMs));
      return offset + local;
    }
    return offset;
  };

  const handleSplitAtPlayhead = async () => {
    if (!selectedClip || !videoRef.current) return;
    const curSrcMs = Math.round(videoRef.current.currentTime * 1000);
    const offsetMs = curSrcMs - selectedClip.srcStartMs;
    await runOp({ op: 'split', clipIndex: selectedClipIdx, offsetMs }, 'Split at playhead');
  };

  // Freehand canvas markup handlers
  const redrawCanvas = (nextStrokes = strokes) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const st of nextStrokes) {
      if (st.points.length < 2) continue;
      ctx.strokeStyle = st.color;
      ctx.lineWidth = st.width;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(st.points[0].x * canvas.width, st.points[0].y * canvas.height);
      for (let i = 1; i < st.points.length; i++) {
        ctx.lineTo(st.points[i].x * canvas.width, st.points[i].y * canvas.height);
      }
      ctx.stroke();
    }
  };

  const onCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!annotateMode) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pt = { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
    drawingRef.current = true;
    const next = [...strokes, { color: '#f43f5e', width: 4, points: [pt] }];
    setStrokes(next);
    redrawCanvas(next);
  };

  const onCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!annotateMode || !drawingRef.current) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pt = { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
    setStrokes((prev) => {
      const copy = [...prev];
      const last = copy[copy.length - 1];
      if (last) last.points = [...last.points, pt];
      redrawCanvas(copy);
      return copy;
    });
  };

  const saveFrameNote = async () => {
    if (!project || !noteText.trim()) return;
    let annotatedDataUrl: string | undefined;
    if (videoRef.current && canvasRef.current) {
      const merged = document.createElement('canvas');
      merged.width = 960;
      merged.height = 540;
      const ctx = merged.getContext('2d');
      if (ctx) {
        ctx.drawImage(videoRef.current, 0, 0, merged.width, merged.height);
        ctx.drawImage(canvasRef.current, 0, 0, merged.width, merged.height);
        annotatedDataUrl = merged.toDataURL('image/png');
      }
    }
    const res = await apiFetch(`/api/projects/${project.id}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        timelineTimeMs: computeCurrentTimelineMs(),
        text: noteText.trim(),
        strokes,
        annotatedDataUrl
      })
    });
    const data = await res.json();
    if (res.ok) {
      setProject(data.project);
      setNoteText('');
      setStrokes([]);
      setAnnotateMode(false);
      redrawCanvas([]);
      setStatusMsg('Saved frame note for your agent.');
    }
  };

  const streamUrl =
    project && selectedAsset
      ? `/api/projects/${project.id}/assets/${selectedAsset.id}/stream${token ? `?token=${encodeURIComponent(token)}` : ''}`
      : null;

  return (
    <div className="layout">
      <header className="topbar">
        <div className="brand">
          <span>Videorc Headless</span>
          <span className="badge">Lean-Verified EDL</span>
          <span className={`badge ${backendStatus?.reachable ? 'ok' : ''}`}>
            {backendStatus?.reachable ? `Backend :${backendStatus.port}` : 'Backend Offline (Standalone Edit Mode)'}
          </span>
        </div>
        <div className="row" style={{ width: 420 }}>
          <input
            type="password"
            placeholder="Gateway Web Token (Bearer)"
            value={token}
            onChange={(e) => {
              setToken(e.target.value);
              localStorage.setItem('videorc_gateway_token', e.target.value);
            }}
          />
          <button onClick={() => void refreshAll()}>Refresh</button>
        </div>
      </header>

      {/* Left Sidebar: Projects + Media Library */}
      <aside className="sidebar">
        {authError && <div className="list-item active">{authError}</div>}

        <div>
          <h3>Projects</h3>
          <div className="row" style={{ marginBottom: 8 }}>
            <input
              placeholder="New project name..."
              value={newProjectName}
              onChange={(e) => setNewProjectName(e.target.value)}
            />
            <button className="primary" onClick={() => void createProject()}>
              New
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {projects.map((p) => (
              <div
                key={p.id}
                className={`list-item ${project?.id === p.id ? 'active' : ''}`}
                style={{ cursor: 'pointer' }}
                onClick={() => void refreshAll(p.id)}
              >
                <strong>{p.name}</strong>
                <span className="muted">
                  take: {p.activeTake} · {p.noteCount} open note(s)
                </span>
              </div>
            ))}
          </div>
        </div>

        <div>
          <h3>Media Library (PVC)</h3>
          <label style={{ display: 'block', marginBottom: 8 }}>
            <span className="muted">Upload MP4/MKV/MOV:</span>
            <input type="file" accept="video/*" onChange={(e) => void handleUpload(e)} />
          </label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {media.map((m) => (
              <div key={m.path} className="list-item">
                <span>{m.filename}</span>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="muted">{(m.sizeBytes / 1024 / 1024).toFixed(1)} MB</span>
                  <button disabled={!project} onClick={() => void importMedia(m.path)}>
                    + Add to Timeline
                  </button>
                </div>
              </div>
            ))}
            {media.length === 0 && <div className="muted">No videos on PVC yet. Upload one above.</div>}
          </div>
        </div>
      </aside>

      {/* Center Stage: Video Player + Markup Overlay */}
      <main className="stage">
        <div className="video-wrap">
          {streamUrl ? (
            <>
              <video
                ref={videoRef}
                key={streamUrl}
                src={streamUrl}
                controls={!annotateMode}
                onLoadedMetadata={() => {
                  if (videoRef.current && selectedClip) {
                    videoRef.current.currentTime = selectedClip.srcStartMs / 1000;
                  }
                }}
              />
              {annotateMode && (
                <canvas
                  ref={canvasRef}
                  width={960}
                  height={540}
                  className="markup-canvas"
                  onPointerDown={onCanvasPointerDown}
                  onPointerMove={onCanvasPointerMove}
                  onPointerUp={() => {
                    drawingRef.current = false;
                  }}
                />
              )}
            </>
          ) : (
            <div style={{ display: 'grid', placeItems: 'center', height: '100%', color: '#8e9ab5' }}>
              Create a project and add a video to start editing (with agents or manually)
            </div>
          )}
        </div>

        <div className="toolbar">
          <button
            className={annotateMode ? 'primary' : ''}
            disabled={!selectedClip}
            onClick={() => {
              if (!annotateMode && videoRef.current) videoRef.current.pause();
              setAnnotateMode((v) => !v);
            }}
          >
            {annotateMode ? 'Cancel Markup' : 'Draw Note for Agent'}
          </button>
          <button disabled={!selectedClip} onClick={() => void handleSplitAtPlayhead()}>
            Split at Playhead
          </button>
          <button
            disabled={!project || clips.length === 0}
            onClick={async () => {
              if (!project) return;
              setStatusMsg('Rendering contact sheet...');
              const res = await apiFetch(`/api/projects/${project.id}/contact-sheet`, { method: 'POST' });
              const data = await res.json();
              if (res.ok) {
                setContactSheetUrl(`${data.artifactUrl}${token ? `?token=${encodeURIComponent(token)}` : ''}`);
                setStatusMsg('Contact sheet ready.');
              }
            }}
          >
            Proof Strip
          </button>
          <button
            className="primary"
            disabled={!project || clips.length === 0}
            onClick={async () => {
              if (!project) return;
              setStatusMsg('Exporting MP4 via FFmpeg...');
              const res = await apiFetch(`/api/projects/${project.id}/export`, { method: 'POST' });
              const data = await res.json();
              if (res.ok) {
                setExportUrl(`${data.exportUrl}${token ? `?token=${encodeURIComponent(token)}` : ''}`);
                setStatusMsg(`Exported (${fmtMs(data.expectedDurationMs)}).`);
              } else {
                setStatusMsg(`Export failed: ${data.error}`);
              }
            }}
          >
            Export MP4
          </button>
          {statusMsg && <span className="muted">{statusMsg}</span>}
        </div>

        {annotateMode && (
          <div className="row" style={{ width: '100%', maxWidth: 720 }}>
            <input
              placeholder="Instruction for your agent (e.g., 'Cut this pause and create 2 pacing takes')"
              value={noteText}
              onChange={(e) => setNoteText(e.target.value)}
            />
            <button className="primary" onClick={() => void saveFrameNote()}>
              Save Note
            </button>
          </div>
        )}
      </main>

      {/* Right Inspector: Agent MCP Endpoints, Frame Notes & Manual Controls */}
      <aside className="inspector">
        <div>
          <h3>Agent MCP Endpoints</h3>
          <div className="code">Edit MCP: POST /mcp/edit</div>
          <div className="code" style={{ marginTop: 4 }}>
            Videorc Studio MCP: POST /mcp/videorc
          </div>
        </div>

        {selectedClip && (
          <div>
            <h3>Manual Fallback (Clip #{selectedClipIdx})</h3>
            <div className="list-item">
              <span className="muted">Trim Bounds (ms)</span>
              <div className="row">
                <input value={trimStart} onChange={(e) => setTrimStart(e.target.value)} />
                <input value={trimEnd} onChange={(e) => setTrimEnd(e.target.value)} />
                <button
                  onClick={() =>
                    void runOp(
                      { op: 'trim', clipIndex: selectedClipIdx, newStartMs: Number(trimStart), newEndMs: Number(trimEnd) },
                      'Trim'
                    )
                  }
                >
                  Trim
                </button>
              </div>
              <span className="muted" style={{ marginTop: 6 }}>
                Remove Span / Clean-Cut (ms)
              </span>
              <div className="row">
                <input value={remStart} onChange={(e) => setRemStart(e.target.value)} />
                <input value={remEnd} onChange={(e) => setRemEnd(e.target.value)} />
                <button
                  onClick={() =>
                    void runOp(
                      { op: 'removeSpan', clipIndex: selectedClipIdx, remStartMs: Number(remStart), remEndMs: Number(remEnd) },
                      'Remove Span'
                    )
                  }
                >
                  Cut Out
                </button>
              </div>
            </div>
          </div>
        )}

        {exportUrl && (
          <div className="list-item active">
            <strong>Latest Export</strong>
            <a href={exportUrl} target="_blank" rel="noreferrer" style={{ color: '#fb7185', fontSize: 12 }}>
              Open / Download Rendered MP4 →
            </a>
          </div>
        )}

        {contactSheetUrl && (
          <div className="list-item">
            <strong>Contact Sheet Proof</strong>
            <img src={contactSheetUrl} alt="Contact sheet" style={{ width: '100%', borderRadius: 4 }} />
          </div>
        )}

        <div>
          <h3>Agent Frame Notes ({project?.notes.length ?? 0})</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {project?.notes.map((n) => (
              <div key={n.id} className="list-item">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <strong>{fmtMs(n.timelineTimeMs)}</strong>
                  <span className="badge">{n.status}</span>
                </div>
                <div>{n.text}</div>
                {n.sourceRef && (
                  <span className="muted">
                    clip #{n.sourceRef.clipIndex} @ src {fmtMs(n.sourceRef.sourceTimeMs)}
                  </span>
                )}
                {n.agentResponse && <div className="code">Agent: {n.agentResponse}</div>}
                {n.status === 'ready_for_review' && (
                  <div className="row">
                    <button
                      className="primary"
                      onClick={async () => {
                        const res = await apiFetch(`/api/projects/${project.id}/notes/${n.id}`, {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ status: 'accepted' })
                        });
                        if (res.ok) setProject((await res.json()).project);
                      }}
                    >
                      Accept
                    </button>
                    <button
                      onClick={async () => {
                        const res = await apiFetch(`/api/projects/${project.id}/notes/${n.id}`, {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ status: 'changes_requested' })
                        });
                        if (res.ok) setProject((await res.json()).project);
                      }}
                    >
                      Request Changes
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </aside>

      {/* Bottom Timeline Dock */}
      <footer className="timeline-dock">
        <div className="toolbar" style={{ justifyContent: 'space-between' }}>
          <div className="row">
            <strong>Take:</strong>
            <select
              style={{ width: 160 }}
              value={project?.activeTake ?? ''}
              onChange={(e) => void runOp({ op: 'switchTake', takeName: e.target.value }, 'Switch Take')}
            >
              {project &&
                Object.keys(project.takes).map((t) => (
                  <option key={t} value={t}>
                    {t} ({project.takes[t].createdBy})
                  </option>
                ))}
            </select>
            <button
              disabled={!project}
              onClick={() => {
                const name = window.prompt('New take name:', `take-${Object.keys(project?.takes ?? {}).length + 1}`);
                if (name) void runOp({ op: 'createTake', takeName: name }, 'Create Take');
              }}
            >
              + Fork Take
            </button>
            <button disabled={!activeTake?.history.past.length} onClick={() => void runOp({ op: 'undo' }, 'Undo')}>
              Undo
            </button>
            <button disabled={!activeTake?.history.future.length} onClick={() => void runOp({ op: 'redo' }, 'Redo')}>
              Redo
            </button>
            <button
              disabled={!selectedClip}
              onClick={() => void runOp({ op: 'delete', clipIndex: selectedClipIdx }, 'Delete Clip')}
            >
              Delete Selected Clip
            </button>
          </div>
          <span className="muted">
            {clips.length} clip(s) · Total: {fmtMs(totalDurMs)}
          </span>
        </div>

        <div className="clips-track">
          {clips.map((c, idx) => {
            const dur = c.srcEndMs - c.srcStartMs;
            const flexGrow = Math.max(1, Math.round(dur / 500));
            return (
              <div
                key={c.id}
                className={`clip-card ${idx === selectedClipIdx ? 'selected' : ''}`}
                style={{ flex: `${flexGrow} 0 120px` }}
                onClick={() => setSelectedClipIdx(idx)}
              >
                <strong>
                  #{idx} {c.label || c.sourceId.slice(0, 8)}
                </strong>
                <span className="muted">
                  {fmtMs(c.srcStartMs)} → {fmtMs(c.srcEndMs)} ({fmtMs(dur)})
                </span>
              </div>
            );
          })}
          {clips.length === 0 && <span className="muted">Timeline is empty.</span>}
        </div>
      </footer>
    </div>
  );
}
