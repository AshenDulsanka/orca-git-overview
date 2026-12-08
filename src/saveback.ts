// Save-back for file copies of repos outside the active workspace. Orca can only open files inside
// the active workspace, so such a file opens as a copy under `.orca-overview/files/`. When the copy
// is saved, its content is written to the real repo file, unless that file changed elsewhere since
// the copy was made, or the write fails: then the edit is kept under `.orca-overview/kept/` (outside
// the watched copies folder, so it never collides with a copy) and the panel shows a warning.
import { createHash } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

export const MANIFEST = '.sync.json';
/** Sibling of the copies folder that keeps edits which could not be written to the repo. */
export const KEPT = 'kept';
const SETTLE_MS = 300;
const MAX_BYTES = 5 << 20;

export interface SaveConflict {
  repo: string;
  file: string;
  /** Where the edit that could not be saved was kept. */
  yours: string;
  /** `changed`: the repo file changed or is gone; `failed`: writing it failed (read-only, locked). */
  reason: 'changed' | 'failed';
}

interface Link {
  repo: string;
  file: string;
  /** sha256 of the repo file when the copy last matched it. */
  base: string;
}

export type SyncResult = 'saved' | 'same' | 'conflict' | 'untracked' | 'refused';

export interface SaveBackOptions {
  /** Throws unless `file` may be written in `repo`: a known repo, a relative path, no link out of it. */
  verify(repo: string, file: string): Promise<void>;
  /** Watch the copies folder (off in tests, which call `sync` directly). */
  watch?: boolean;
}

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

async function readSmall(path: string): Promise<Buffer | null> {
  const st = await lstat(path).catch(() => null);
  if (!st?.isFile() || st.size > MAX_BYTES) return null;
  return readFile(path).catch(() => null);
}

async function writeAtomic(file: string, data: Buffer): Promise<void> {
  const tmp = `${file}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(tmp, data, { flag: 'wx' });
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

export function createSaveBack(opts: SaveBackOptions) {
  /** Per copies folder: links keyed by the copy's path relative to that folder. */
  const dirs = new Map<string, { links: Map<string, Link>; watcher: FSWatcher | null }>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const conflicts = new Map<string, SaveConflict>();

  const relOf = (dir: string, copy: string): string | null => {
    const r = relative(dir, copy);
    return !r || r.startsWith('..') || isAbsolute(r) ? null : r.split(sep).join('/');
  };

  async function saveManifest(dir: string): Promise<void> {
    const d = dirs.get(dir);
    if (!d) return;
    const links = Object.fromEntries(d.links);
    await writeAtomic(join(dir, MANIFEST), Buffer.from(JSON.stringify({ version: 1, links })));
  }

  function startWatch(dir: string, d: { watcher: FSWatcher | null }): void {
    if (!opts.watch || d.watcher) return;
    try {
      d.watcher = watch(dir, { recursive: true }, (_e, name) => {
        if (typeof name !== 'string') return;
        const rel = name.split(sep).join('/');
        // Only tracked copies are synced (`sync` ignores anything else, the manifest and temp files too).
        const copy = join(dir, rel);
        clearTimeout(timers.get(copy));
        timers.set(
          copy,
          setTimeout(() => {
            timers.delete(copy);
            void sync(copy);
          }, SETTLE_MS),
        );
      });
      d.watcher.on('error', () => {
        d.watcher?.close();
        d.watcher = null;
      });
    } catch {
      d.watcher = null;
    }
  }

  /** Loads a copies folder's links (after a worker restart) and starts watching it. */
  async function load(dir: string): Promise<void> {
    if (dirs.has(dir)) return;
    const d = { links: new Map<string, Link>(), watcher: null as FSWatcher | null };
    dirs.set(dir, d);
    const raw = await readSmall(join(dir, MANIFEST));
    try {
      const j = raw ? JSON.parse(raw.toString('utf8')) : null;
      for (const [k, v] of Object.entries((j?.links ?? {}) as Record<string, Link>))
        if (typeof v?.repo === 'string' && typeof v.file === 'string' && typeof v.base === 'string')
          d.links.set(k, { repo: v.repo, file: v.file, base: v.base });
    } catch {
      /* damaged manifest: start empty */
    }
    startWatch(dir, d);
  }

  /** Called before the copy is (re)written from the repo: `content` is what the repo holds now. */
  async function track(dir: string, copy: string, repo: string, file: string, content: Buffer): Promise<void> {
    const rel = relOf(dir, copy);
    if (!rel) throw new Error('copy outside its folder');
    await load(dir);
    dirs.get(dir)!.links.set(rel, { repo, file, base: sha(content) });
    conflicts.delete(copy);
    await saveManifest(dir);
  }

  /** The copy changed: write it to the repo file if that file is still as the copy started. */
  async function sync(copy: string): Promise<SyncResult> {
    try {
      return await syncOnce(copy);
    } catch {
      return 'refused';
    }
  }

  async function syncOnce(copy: string): Promise<SyncResult> {
    let dir: string | null = null;
    let rel: string | null = null;
    for (const d of dirs.keys()) {
      const r = relOf(d, copy);
      if (r && dirs.get(d)!.links.has(r)) {
        dir = d;
        rel = r;
        break;
      }
    }
    if (!dir || !rel) return 'untracked';
    const link = dirs.get(dir)!.links.get(rel)!;
    const mine = await readSmall(copy);
    if (!mine) return 'refused';
    const mineHash = sha(mine);
    if (mineHash === link.base) return 'same';
    const keepYours = async (reason: SaveConflict['reason'] = 'changed'): Promise<SyncResult> => {
      const yours = join(dirname(dir!), KEPT, ...rel!.split('/'));
      await mkdir(dirname(yours), { recursive: true });
      await writeAtomic(yours, mine);
      conflicts.set(copy, { repo: link.repo, file: link.file, yours, reason });
      return 'conflict';
    };
    // Gone from the repo, or no longer a plain file inside it: never written, the edit is kept.
    try {
      await opts.verify(link.repo, link.file);
    } catch {
      return keepYours();
    }
    const target = join(link.repo, link.file);
    const st = await lstat(target).catch(() => null);
    const theirs = st?.isFile() ? await readSmall(target) : null;
    if (!theirs) return keepYours();
    const theirsHash = sha(theirs);
    if (theirsHash === mineHash) {
      link.base = mineHash;
    } else if (theirsHash !== link.base) {
      return keepYours();
    } else {
      // In place, not by rename: keeps the file's mode and any hard links.
      try {
        await writeFile(target, mine);
      } catch {
        return keepYours('failed');
      }
      link.base = mineHash;
    }
    conflicts.delete(copy);
    await saveManifest(dir);
    return 'saved';
  }

  return {
    load,
    track,
    sync,
    conflicts: (): SaveConflict[] => [...conflicts.values()],
    dismiss(): void {
      conflicts.clear();
    },
    close(): void {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      for (const d of dirs.values()) d.watcher?.close();
      dirs.clear();
    },
  };
}
