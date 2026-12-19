/**
 * Atomic JSON persistence for EditProjects on the shared PVC (`/data/videorc/edits`).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { EditProject } from './edl.js';

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.mov', '.webm']);

export class ProjectStore {
  readonly dataDir: string;
  readonly projectsDir: string;
  readonly mediaDir: string;
  readonly exportsDir: string;
  readonly artifactsDir: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.projectsDir = path.join(this.dataDir, 'edits', 'projects');
    this.mediaDir = path.join(this.dataDir, 'media');
    this.exportsDir = path.join(this.dataDir, 'exports');
    this.artifactsDir = path.join(this.dataDir, 'edits', 'artifacts');
  }

  async init(): Promise<void> {
    await Promise.all([
      fs.mkdir(this.projectsDir, { recursive: true }),
      fs.mkdir(this.mediaDir, { recursive: true }),
      fs.mkdir(this.exportsDir, { recursive: true }),
      fs.mkdir(this.artifactsDir, { recursive: true })
    ]);
  }

  private projectFile(id: string): string {
    const safe = id.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safe) throw new Error('Invalid project ID');
    return path.join(this.projectsDir, `${safe}.json`);
  }

  async saveProject(project: EditProject): Promise<EditProject> {
    project.updatedAt = new Date().toISOString();
    const target = this.projectFile(project.id);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(project, null, 2), 'utf8');
    await fs.rename(tmp, target);
    return project;
  }

  async loadProject(id: string): Promise<EditProject | null> {
    try {
      const raw = await fs.readFile(this.projectFile(id), 'utf8');
      return JSON.parse(raw) as EditProject;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async listProjects(): Promise<Array<{ id: string; name: string; activeTake: string; updatedAt: string; noteCount: number }>> {
    await this.init();
    const entries = await fs.readdir(this.projectsDir);
    const results: Array<{ id: string; name: string; activeTake: string; updatedAt: string; noteCount: number }> = [];
    for (const file of entries) {
      if (!file.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(this.projectsDir, file), 'utf8');
        const p = JSON.parse(raw) as EditProject;
        results.push({
          id: p.id,
          name: p.name,
          activeTake: p.activeTake,
          updatedAt: p.updatedAt,
          noteCount: p.notes.filter((n) => n.status === 'open' || n.status === 'changes_requested').length
        });
      } catch {
        // skip corrupted temp files
      }
    }
    return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * Lists video files available in `/data/videorc/media` AND any upstream Videorc
   * recordings folder (default `/data/videorc/recordings`).
   */
  async listAvailableMedia(extraDirs: string[] = []): Promise<Array<{ filename: string; path: string; sizeBytes: number; mtime: string }>> {
    const dirs = [this.mediaDir, path.join(this.dataDir, 'recordings'), ...extraDirs];
    const seen = new Set<string>();
    const files: Array<{ filename: string; path: string; sizeBytes: number; mtime: string }> = [];

    for (const dir of dirs) {
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const ext = path.extname(entry.name).toLowerCase();
          if (!VIDEO_EXTS.has(ext)) continue;
          const full = path.resolve(dir, entry.name);
          if (seen.has(full)) continue;
          seen.add(full);
          const stat = await fs.stat(full);
          files.push({
            filename: entry.name,
            path: full,
            sizeBytes: stat.size,
            mtime: stat.mtime.toISOString()
          });
        }
      } catch {
        // directory may not exist yet
      }
    }
    return files.sort((a, b) => b.mtime.localeCompare(a.mtime));
  }

  /** Safely resolve a path inside allowed data roots (prevents directory traversal). */
  isAllowedMediaPath(filePath: string, extraDirs: string[] = []): boolean {
    const resolved = path.resolve(filePath);
    const roots = [this.dataDir, ...extraDirs.map((d) => path.resolve(d))];
    return roots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`));
  }
}
