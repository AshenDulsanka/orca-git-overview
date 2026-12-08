// Save-back for file copies of repos outside the active workspace. Orca can only open files inside
// the active workspace, so such a file opens as a copy under `.orca-overview/files/`. When the copy
// is saved, its content is written to the real repo file, unless that file changed elsewhere since
// the copy was made, or the write fails: then the edit is kept under `.orca-overview/kept/` (outside
// the watched copies folder, so it never collides with a copy) and the panel shows a warning.
// An existing copy is never replaced on its own (the editor may be saving it at that moment): when the
// repo moved on, the panel offers "Refresh copy", which keeps the old copy under `kept/` first.
import { createHash } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { link as hardLink, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

export const MANIFEST = '.sync.json';
/** Sibling of the copies folder that keeps edits which could not be written to the repo. */
export const KEPT = 'kept';
const SETTLE_MS = 300;
const MAX_BYTES = 5 << 20;

export interface SaveConflict {
  repo: string;
  file: string;
  /** The copy this warning is about. */
  copy: string;
  /** Where the edit that could not be saved was kept. */
  yours: string;
  /**
   * `changed`: the repo file changed or is gone; `failed`: writing it failed (read-only, locked);
   * `stale`: the repo file changed since the copy was made, and the copy holds no edit of yours;
   * `kept`: Refresh copy replaced the copy and kept what it held at `yours`;
   * `unrefreshed`: Refresh copy moved the old copy to `yours` but could not make the new one.
   */
  reason: 'changed' | 'failed' | 'stale' | 'kept' | 'unrefreshed';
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
  /** Tests only: runs after Refresh copy moved the old copy aside, before the new one is made. */
  afterMoveAside?: () => Promise<void>;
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
    await writeAtomic(join(dir, MANIFEST), Buffer.from(JSON.stringify({ version: 2, links })));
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
      const entries = Object.entries((j?.links ?? {}) as Record<string, Link>);
      for (const [k, v] of entries) {
        if (typeof v?.repo !== 'string' || typeof v.file !== 'string' || typeof v.base !== 'string') continue;
        // Version 1 (0.7.0) wrote a conflict on `x` to `x.yours` next to the copies, which could land
        // on the copy of a real `x.yours` (any letter case, on Windows and macOS). Such a copy is not
        // trusted to sync: reopening it links it again only if it matches the repo file.
        if ((j?.version ?? 1) < 2 && k.toLowerCase().endsWith('.yours')) continue;
        d.links.set(k, { repo: v.repo, file: v.file, base: v.base });
      }
    } catch {
      /* damaged manifest: start empty */
    }
    startWatch(dir, d);
  }

  const findDir = (copy: string): { dir: string; rel: string } | null => {
    for (const dir of dirs.keys()) {
      const rel = relOf(dir, copy);
      if (rel) return { dir, rel };
    }
    return null;
  };

  /**
   * Before a copy is opened. No copy yet: it is created from `read` (never over one the editor
   * made meanwhile). A copy already there is never replaced: an edit still waiting in it is saved
   * first, and if the repo moved on since, a warning offers `refresh`. Returns true when the copy
   * now matches the repo.
   */
  async function track(
    dir: string,
    copy: string,
    repo: string,
    file: string,
    read: () => Promise<Buffer>,
  ): Promise<boolean> {
    const rel = relOf(dir, copy);
    if (!rel) throw new Error('copy outside its folder');
    await load(dir);
    const links = dirs.get(dir)!.links;
    const warn = (reason: SaveConflict['reason']): false => {
      const had = conflicts.get(copy);
      // A warning about an unsaved edit (changed or failed) stays: it says more than "stale". A
      // "kept" notice gives way to the new state, still pointing at the backup.
      if (had && had.reason !== 'kept') return false;
      conflicts.set(copy, { repo, file, copy, yours: had?.yours ?? copy, reason });
      return false;
    };
    if (!(await lstat(copy).catch(() => null))) {
      const content = await read();
      try {
        await writeFile(copy, content, { flag: 'wx' });
      } catch (e) {
        // The editor created it meanwhile: leave it, never overwrite. Any other failure is an error.
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') return warn('stale');
        throw e;
      }
      links.set(rel, { repo, file, base: sha(content) });
      conflicts.delete(copy);
      await saveManifest(dir);
      return true;
    }
    const old = links.get(rel);
    if (old) {
      clearTimeout(timers.get(copy));
      timers.delete(copy);
      await sync(copy);
    }
    const mine = await readSmall(copy);
    if (!mine) return warn('failed');
    const theirs = await read();
    const mineHash = sha(mine);
    if (mineHash === sha(theirs)) {
      // Up to date. The base only moves when the copy matches the repo, never on a skipped refresh.
      links.set(rel, { repo, file, base: mineHash });
      if (conflicts.get(copy)?.reason === 'stale') conflicts.delete(copy);
      await saveManifest(dir);
      return true;
    }
    return warn(old && mineHash === old.base ? 'stale' : 'changed');
  }

  /**
   * "Refresh copy": the user asked to replace the copy with the repo version. Whatever the copy holds
   * that is not the last synced version is kept under `kept/` first; if that fails, nothing changes.
   */
  async function refresh(copy: string, repo: string, file: string, read: () => Promise<Buffer>): Promise<boolean> {
    const at = findDir(copy);
    if (!at) return false;
    const link = dirs.get(at.dir)!.links.get(at.rel);
    clearTimeout(timers.get(copy));
    timers.delete(copy);
    if (link) await sync(copy);
    const st = await lstat(copy).catch(() => null);
    if (st && !st.isFile()) return false;
    const theirs = await read();
    let displaced: string | null = null;
    if (st) {
      // Move the copy aside in one step: whatever is on disk at that instant (even a save that just
      // landed) is what gets checked and kept. If the folder for it cannot be made, nothing changes.
      let folder: string;
      try {
        folder = await keptFolder(at.dir, at.rel);
      } catch {
        return false;
      }
      displaced = join(folder, `.displaced.${Date.now()}.${Math.random().toString(36).slice(2)}`);
      try {
        await rename(copy, displaced);
      } catch {
        return false;
      }
    }
    let ok = true;
    try {
      await opts.afterMoveAside?.();
      await writeFile(copy, theirs, { flag: 'wx' });
    } catch {
      ok = false; // the editor made a new copy meanwhile: leave it
    }
    // The displaced copy is never deleted: an editor may still be writing to it through an open handle.
    let keptAt: string | null = null;
    let backup: string | null = null;
    if (displaced) {
      const h = sha(await readFile(displaced));
      const edited = h !== sha(theirs) && !(link && h === link.base);
      // Published under its readable name, or a unique one, never over another backup: a hard link
      // fails if the name is taken, and keeps the same file (an open handle still writes into it).
      let named = displaced;
      const first = join(dirname(displaced), at.rel.split('/').pop()!);
      for (const candidate of [first, uniqueName(first), uniqueName(first)]) {
        try {
          await hardLink(displaced, candidate);
          await rm(displaced, { force: true }); // only the extra name; the file lives on as candidate
          named = candidate;
          break;
        } catch {
          /* taken, or links not supported here: try the next name, else keep the .displaced name */
        }
      }
      backup = named;
      keptAt = edited || named === displaced ? named : null; // held nothing new: kept, no need to say
    }
    if (!ok) {
      // No new copy could be made: say where the old one is (it may be the only copy of an edit).
      if (backup) conflicts.set(copy, { repo, file, copy, yours: backup, reason: 'unrefreshed' });
      return false;
    }
    dirs.get(at.dir)!.links.set(at.rel, { repo, file, base: sha(theirs) });
    conflicts.delete(copy);
    if (keptAt) conflicts.set(copy, { repo, file, copy, yours: keptAt, reason: 'kept' });
    await saveManifest(at.dir);
    return true;
  }

  /** `kept/<folders of rel>` next to the copies folder, made one real folder at a time. */
  function keptFolder(dir: string, rel: string): Promise<string> {
    return safeDirs(dirname(dir), [KEPT, ...rel.split('/').slice(0, -1)]);
  }

  /** Writes `data` to `kept/<rel>` next to the copies folder; throws if that is unsafe. */
  async function keep(dir: string, rel: string, data: Buffer): Promise<string> {
    const parts = rel.split('/');
    const folder = await keptFolder(dir, rel);
    const first = join(folder, parts[parts.length - 1]);
    // Already kept with this content: nothing to add.
    const same = await readSmall(first);
    if (same && sha(same) === sha(data)) return first;
    // Created exclusively (`wx`): never over another backup, even one made at the same moment.
    for (const target of [first, uniqueName(first), uniqueName(first), uniqueName(first)]) {
      try {
        await writeFile(target, data, { flag: 'wx' });
        return target;
      } catch {
        /* taken (or not a file there): try the next name */
      }
    }
    throw new Error('no free backup name');
  }

  /** `path.<time>-<random>`: a name no other backup takes. */
  const uniqueName = (path: string): string =>
    `${path}.${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`;

  /** One sync at a time per copy: the watcher and a reopen never race. */
  const running = new Map<string, Promise<SyncResult>>();

  /** The copy changed: write it to the repo file if that file is still as the copy started. */
  function sync(copy: string): Promise<SyncResult> {
    const next = (running.get(copy) ?? Promise.resolve<SyncResult>('same'))
      .catch(() => 'refused' as const)
      .then(() => syncOnce(copy))
      .catch(() => 'refused' as const);
    running.set(copy, next);
    void next.then(() => {
      if (running.get(copy) === next) running.delete(copy);
    });
    return next;
  }

  /** Creates `parts` under `base` one real folder at a time; throws on a link or a file. */
  async function safeDirs(base: string, parts: string[]): Promise<string> {
    const top = await lstat(base);
    if (top.isSymbolicLink() || !top.isDirectory()) throw new Error('unsafe folder');
    let cur = base;
    for (const p of parts) {
      cur = join(cur, p);
      const st = await lstat(cur).catch(() => null);
      if (!st) await mkdir(cur);
      else if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('unsafe folder');
    }
    return cur;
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
      let yours = copy; // if it cannot be kept elsewhere, the copy itself holds it (never replaced)
      try {
        yours = await keep(dir!, rel!, mine);
      } catch {
        reason = 'failed';
      }
      conflicts.set(copy, { repo: link.repo, file: link.file, copy, yours, reason });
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
    refresh,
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
