import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import {
  appendFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import type { OrcaWorkerApi } from 'orca/worker';
import type { DiffPayload } from '../shared/diff';
import { createLimiter, unquoteC } from '../shared/gitutil';
import { makeT, resolveLang, type Translate } from '../shared/i18n';
import { iconIds, normalizeIconTheme, type IconTheme } from '../shared/icons';
import { statusBarState, summarize } from '../shared/summary';
import { pickWorkspace, type WsPick } from '../shared/workspace';
import { createSaveBack } from './saveback';
import type {
  Branch,
  ChangedFile,
  FetchResult,
  FileCommit,
  FileEntry,
  FileGroup,
  GraphCommit,
  GraphRef,
  OpenFailure,
  RepoStatus,
  SearchHit,
} from './protocol';

const run = promisify(execFile);
const STATUS_BAR_POLL_MS = 120_000;

const GIT_ENV = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
};
const MAX_FILES = 2000;
const GRAPH_MAX = 2000;
/** Code separate: un fetch lento su ssh non deve far aspettare lo stato dei repo. */
const readSlot = createLimiter(12);
const fetchSlot = createLimiter(3);

/**
 * Esegue git su un repo che può non essere fidato: niente fsmonitor (comando arbitrario da
 * `.git/config`), niente lock opzionali dell'indice (il polling non deve bloccare l'utente).
 */
async function git(
  cwd: string,
  args: string[],
  timeout = 15_000,
  slot = readSlot,
): Promise<string> {
  try {
    const { stdout } = await slot(() =>
      // color.ui=never: con `always` nel config dell'utente i diff arriverebbero con codici ANSI.
      run('git', ['-c', 'core.fsmonitor=false', '-c', 'color.ui=never', ...args], {
        cwd,
        timeout,
        killSignal: 'SIGKILL' as const,
        maxBuffer: 8 << 20,
        env: GIT_ENV,
      }),
    );
    return stdout;
  } catch (e) {
    // ENOENT anche se manca la cartella (cwd): solo `path === 'git'` indica l'eseguibile assente.
    const err = e as { code?: unknown; path?: unknown };
    if (err.code === 'ENOENT' && err.path === 'git')
      throw new Error('git not found in PATH');
    throw e;
  }
}

const HASH_RE = /^[0-9a-f]{4,64}$/i;

export function assertHash(hash: string): string {
  if (typeof hash !== 'string' || !HASH_RE.test(hash))
    throw new Error('invalid commit hash');
  return hash;
}

/** Percorso relativo al repo: niente assoluti, NUL o segmenti `..`. */
export function assertRel(file: string): string {
  if (
    typeof file !== 'string' ||
    !file ||
    file.includes('\0') ||
    isAbsolute(file) ||
    file.split(/[\\/]/).includes('..')
  ) {
    throw new Error('invalid path');
  }
  return file;
}

export function clampLimit(limit: unknown, max = 5000): number {
  const n = Number(limit);
  return Number.isInteger(n) ? Math.min(Math.max(n, 1), max) : 300;
}

export function parseStatus(
  out: string,
): Omit<RepoStatus, 'name' | 'path' | 'lastCommitAt' | 'lastCommitSubject'> {
  const r = {
    branch: '',
    detached: false,
    upstream: null as string | null,
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicts: 0,
    stash: 0,
  };
  for (const line of out.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      const h = line.slice(14);
      r.detached = h === '(detached)';
      r.branch = h;
    } else if (line.startsWith('# branch.upstream ')) r.upstream = line.slice(18);
    else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) {
        r.ahead = Number(m[1]);
        r.behind = Number(m[2]);
      }
    } else if (line.startsWith('# stash ')) r.stash = Number(line.slice(8)) || 0;
    else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      if (line[2] !== '.') r.staged++;
      if (line[3] !== '.') r.unstaged++;
    } else if (line.startsWith('u ')) r.conflicts++;
    else if (line.startsWith('? ')) r.untracked++;
  }
  return r;
}

async function repoStatus(root: string, name: string): Promise<RepoStatus> {
  const path = join(root, name);
  try {
    // --show-stash (git 2.35+): the stash count comes with the status, one command less per repo.
    const [st, log] = await Promise.all([
      git(path, ['status', '--porcelain=v2', '--branch', '--show-stash']),
      git(path, ['log', '-1', '--format=%ct%x09%s']).catch(() => ''),
    ]);
    const [ct, ...subj] = log.trim().split('\t');
    return {
      name,
      path,
      ...parseStatus(st),
      lastCommitAt: ct ? Number(ct) * 1000 : null,
      lastCommitSubject: subj.join('\t'),
    };
  } catch (e) {
    return {
      name,
      path,
      branch: '',
      detached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicts: 0,
      stash: 0,
      lastCommitAt: null,
      lastCommitSubject: '',
      error: gitErrorLine(String((e as Error).message)),
    };
  }
}

async function isRepo(dir: string): Promise<boolean> {
  try {
    await stat(join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

/** A repo of its own: `.git` is a folder. A `.git` file marks a linked worktree, which is skipped. */
async function isMainRepo(dir: string): Promise<boolean> {
  try {
    return (await stat(join(dir, '.git'))).isDirectory();
  } catch {
    return false;
  }
}

/** How many folder levels below the scanned folder are searched (`area/group/repo`). */
export const SCAN_DEPTH = 3;
const SCAN_SKIP = new Set(['node_modules', 'vendor', 'dist', 'build']);

/**
 * Repos under `root`, as `/`-separated paths relative to it (`api`, `clients/web`), sorted.
 * Searches up to `depth` levels, never inside a repo, never into hidden or dependency folders,
 * and never through links (a junction or symlink could point anywhere).
 */
export async function findRepos(root: string, depth = SCAN_DEPTH): Promise<string[]> {
  if (!root) return [];
  const names: string[] = [];
  const walk = async (dir: string, prefix: string, level: number): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || SCAN_SKIP.has(e.name)) continue;
      const full = join(dir, e.name);
      const rel = prefix + e.name;
      if (await isMainRepo(full)) names.push(rel);
      else if (level < depth) await walk(full, rel + '/', level + 1);
    }
  };
  await walk(root, '', 1);
  return names.sort((a, b) => a.localeCompare(b));
}

const repoNames = (root: string): Promise<string[]> => findRepos(root);

type Ws = { id: string; kind: string; name: string; path: string; branch: string | null };
type WsMatch = { ws: Ws; rel: string };

/**
 * Cartelle dei terminali del workspace attivo, per distinguere workspace omonimi: gli id di
 * `readContext` sono gli stessi di `orca terminal list`, che li associa a un `worktreePath`.
 * Lista vuota se la CLI non c'è o fallisce (si ricade sull'ambiguità dichiarata).
 */
async function terminalPaths(terminals: { id: string }[]): Promise<string[]> {
  if (terminals.length === 0) return [];
  const bin = await orcaBin();
  if (!bin) return [];
  try {
    const { stdout } = await run(bin, ['terminal', 'list', '--json'], {
      timeout: 10_000,
    });
    const all = (JSON.parse(stdout).result?.terminals ?? []) as {
      handle?: string;
      worktreePath?: string;
    }[];
    const ids = new Set(terminals.map((t) => t.id));
    return all
      .filter((t) => t.handle && ids.has(t.handle) && t.worktreePath)
      .map((t) => t.worktreePath as string);
  } catch {
    return [];
  }
}

/** Riconosce il workspace attivo (nome + branch, poi terminali per gli omonimi). */
async function pickActive(orca: OrcaWorkerApi): Promise<WsPick<Ws>> {
  const ctx = (await orca.host.call('workspace.readContext', {})) as {
    workspaceId?: string;
    displayName: string;
    branch: string;
    terminals: { id: string }[];
  } | null;
  const { workspaces } = (await orca.host.call('workspace.list', {})) as {
    workspaces: Ws[];
  };
  if (!ctx) return { kind: 'none' };
  const pick = pickWorkspace(workspaces, ctx, []);
  return pick.kind === 'ambiguous'
    ? pickWorkspace(workspaces, ctx, await terminalPaths(ctx.terminals))
    : pick;
}

/** Cartella da scansionare: figli-repo del workspace attivo, altrimenti il setting rootDir. */
async function resolveRoot(
  orca: OrcaWorkerApi,
): Promise<{ root: string; source: string }> {
  const fallback = String((await orca.settings.get('rootDir')) ?? '');
  try {
    const pick = await pickActive(orca);
    if (pick.kind === 'ambiguous') return { root: fallback, source: 'ambiguous' };
    const ws = pick.kind === 'found' ? pick.ws : undefined;
    if (ws) {
      // A repo workspace (a home repo): show every repo in the folder that holds it.
      if (await isRepo(ws.path))
        return { root: join(ws.path, '..'), source: `parent:${ws.name}` };
      if ((await repoNames(ws.path)).length > 0)
        return { root: ws.path, source: `workspace:${ws.name}` };
    }
  } catch {
    // niente contesto: si usa il setting
  }
  return { root: fallback, source: 'setting' };
}

/** Riga utile di un errore di git: la prima `fatal:`/`error:` (senza prefisso), altrimenti l'ultima non vuota. */
export function gitErrorLine(message: string): string {
  const lines = message
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const hit = lines.find((l) => /^(fatal|error):/i.test(l));
  return (hit ? hit.replace(/^(fatal|error):\s*/i, '') : lines.at(-1)) ?? '';
}

export function parseFiles(out: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const line of out.split('\n')) {
    const t = line[0];
    if (t === '1' || t === '2') {
      const xy = line.slice(2, 4);
      const rest = line
        .split(' ')
        .slice(t === '1' ? 8 : 9)
        .join(' ');
      const [rawPath, rawOrig] = rest.split('\t');
      const path = unquoteC(rawPath);
      const orig = rawOrig ? unquoteC(rawOrig) : '';
      // Niente chiavi undefined: l'host rifiuta valori non JSON.
      const origPath = orig ? { origPath: orig } : {};
      if (xy[0] !== '.')
        files.push({
          path,
          ...origPath,
          code: xy[0],
          group: 'staged',
          added: null,
          deleted: null,
        });
      if (xy[1] !== '.')
        files.push({
          path,
          ...origPath,
          code: xy[1],
          group: 'unstaged',
          added: null,
          deleted: null,
        });
    } else if (t === 'u') {
      files.push({
        path: unquoteC(line.split(' ').slice(10).join(' ')),
        code: 'U',
        group: 'conflict',
        added: null,
        deleted: null,
      });
    } else if (t === '?') {
      files.push({
        path: unquoteC(line.slice(2)),
        code: '?',
        group: 'untracked',
        added: null,
        deleted: null,
      });
    }
  }
  return files;
}

const MAX_DIFF = 400_000;

/** Argomenti git per il diff di un file con contesto completo, secondo il gruppo. */
function diffArgs(file: string, group: FileGroup): string[] {
  assertRel(file);
  switch (group) {
    case 'staged':
      return [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--cached',
        '-U1000000',
        '--',
        file,
      ];
    case 'untracked':
    case 'conflict':
      return [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-index',
        '-U1000000',
        '--',
        '/dev/null',
        file,
      ];
    default:
      return ['diff', '--no-ext-diff', '--no-textconv', '-U1000000', '--', file];
  }
}

const ORCA_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/Applications/Orca.app/Contents/Resources/bin',
];

/** CLI `orca`: prima le cartelle del PATH, poi quelle di installazione note. Null se non si trova. */
async function orcaBin(): Promise<string | null> {
  const dirs = [
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
    ...ORCA_DIRS,
  ];
  for (const d of dirs) {
    const b = join(d, process.platform === 'win32' ? 'orca.exe' : 'orca');
    try {
      await stat(b);
      return b;
    } catch {
      /* prossimo */
    }
  }
  return null;
}

/** Diff nativo di Orca (tab del workspace del repo, portato in primo piano). Null se non disponibile. */
async function nativeDiff(
  repoPath: string,
  file: string,
  group: FileGroup,
): Promise<string | null> {
  if (group === 'untracked' || file.startsWith('-')) return null;
  const bin = await orcaBin();
  if (!bin) return null;
  const args = [
    'file',
    'diff',
    '--path',
    file,
    '--worktree',
    `path:${repoPath}`,
    '--focus',
    '--json',
  ];
  if (group === 'staged') args.push('--staged');
  try {
    const { stdout } = await run(bin, args, { timeout: 15_000 });
    return JSON.parse(stdout).result?.opened === true ? 'ok' : null;
  } catch {
    return null;
  }
}

/**
 * Come `git`, ma tollera i due casi in cui lo stdout è comunque valido: exit code 1
 * (`diff --no-index` esce 1 se differisce) e buffer pieno (il chiamante tronca a MAX_DIFF).
 */
async function gitDiff(cwd: string, args: string[]): Promise<string> {
  try {
    return await git(cwd, args);
  } catch (e) {
    const err = e as { stdout?: string; code?: unknown };
    const tolerated = err.code === 1 || err.code === 'ERR_CHILD_PROCESS_STDOUT_MAXBUFFER';
    if (tolerated && typeof err.stdout === 'string' && err.stdout.length > 0)
      return err.stdout;
    throw e;
  }
}

async function cappedDiff(
  cwd: string,
  args: string[],
): Promise<{ diff: string; truncated: boolean }> {
  return capDiff(await gitDiff(cwd, ['-c', 'core.quotepath=false', ...args]));
}

/** Tronca il diff a MAX_DIFF caratteri e segnala se è successo. */
export function capDiff(full: string): { diff: string; truncated: boolean } {
  const truncated = full.length > MAX_DIFF;
  return { diff: truncated ? full.slice(0, MAX_DIFF) : full, truncated };
}

/** Argomenti git per il diff di un file dentro un commit (merge: rispetto al primo genitore). */
function commitDiffArgs(hash: string, file: string, origFile?: string): string[] {
  const paths =
    origFile && origFile !== file
      ? [assertRel(origFile), assertRel(file)]
      : [assertRel(file)];
  return [
    'show',
    '--no-ext-diff',
    '--no-textconv',
    '-m',
    '--first-parent',
    '--format=',
    '-M',
    '-U1000000',
    assertHash(hash),
    '--',
    ...paths,
  ];
}

export function parseBranches(out: string): Branch[] {
  const res: Branch[] = [];
  for (const line of out.split('\n').filter(Boolean)) {
    const [ref, name, upstream, track, ct, head] = line.split('\t');
    if (ref.endsWith('/HEAD')) continue;
    res.push({
      name,
      remote: ref.startsWith('refs/remotes/'),
      current: head === '*',
      upstream: upstream || null,
      track: track || '',
      at: ct ? Number(ct) * 1000 : null,
    });
  }
  return res;
}

const LOG_LIMIT = 200;

/** Output di `git log --follow --name-only` con record separati da \x01. */
export function parseFileLog(out: string): FileCommit[] {
  const res: FileCommit[] = [];
  for (const rec of out.split('\x01').filter((r) => r.trim())) {
    const [head, ...files] = rec.split('\n');
    const [hash, author, ct, ...subj] = head.split('\t');
    const path = files.find((f) => f.trim());
    if (!hash || !path) continue;
    res.push({ hash, author, at: Number(ct) * 1000, subject: subj.join('\t'), path });
  }
  return res;
}

/** Decorazioni di `%D` ("HEAD -> develop, origin/develop, tag: v1") in riferimenti tipizzati. */
export function parseRefs(decor: string, remotes: string[]): GraphRef[] {
  const refs: GraphRef[] = [];
  for (const raw of decor.split(', ').filter(Boolean)) {
    let name = raw;
    let current = false;
    if (name === 'HEAD') continue;
    if (name.startsWith('HEAD -> ')) {
      name = name.slice(8);
      current = true;
    }
    if (name.startsWith('tag: ')) refs.push({ name: name.slice(5), kind: 'tag' });
    else if (name.endsWith('/HEAD')) continue;
    else if (remotes.some((r) => name.startsWith(`${r}/`)))
      refs.push({ name, kind: 'remote' });
    else refs.push({ name, kind: 'head', ...(current ? { current } : {}) });
  }
  return refs;
}

export function parseGraphLog(out: string, remotes: string[]): GraphCommit[] {
  const res: GraphCommit[] = [];
  for (const rec of out.split('\x01').filter((r) => r.trim())) {
    const [hash, parents, author, ct, decor, ...subj] = rec
      .replace(/\n$/, '')
      .split('\t');
    if (!hash) continue;
    res.push({
      hash,
      author,
      at: Number(ct) * 1000,
      subject: subj.join('\t'),
      parents: parents ? parents.split(' ') : [],
      refs: parseRefs(decor ?? '', remotes),
    });
  }
  return res;
}

/** Output di `git show --name-status` (R/C con due percorsi) in file di un commit. */
export function parseNameStatus(out: string): FileEntry[] {
  const files: FileEntry[] = [];
  for (const line of out.split('\n').filter(Boolean)) {
    const [st, ra, rb] = line.split('\t');
    if (!st || !ra) continue;
    const a = unquoteC(ra);
    const b = rb ? unquoteC(rb) : '';
    const base = { code: st[0], added: null, deleted: null };
    files.push(b ? { path: b, origPath: a, ...base } : { path: a, ...base });
  }
  return files;
}

/** Output di `git show --numstat -z`: righe aggiunte/tolte per percorso (nuovo, se rinominato). */
export function parseNumstatZ(out: string): Map<string, [number | null, number | null]> {
  const stats = new Map<string, [number | null, number | null]>();
  const tok = out.split('\0');
  for (let i = 0; i < tok.length; i++) {
    const [a, d, p] = tok[i].replace(/^\n/, '').split('\t');
    if (a === undefined || d === undefined || p === undefined) continue;
    // Rinomina: "a\td\t" seguito dai due percorsi (vecchio, nuovo).
    const path = p === '' ? tok[(i += 2)] : p;
    stats.set(path, [a === '-' ? null : Number(a), d === '-' ? null : Number(d)]);
  }
  return stats;
}

export const PREVIEW_DIR = '.orca-overview';

/**
 * Path segments, under `.orca-overview/`, of a file copy or diff preview of a repo outside the
 * active workspace: keyed by repo and full relative path, so two repos never share one.
 */
export function outsidePath(
  kind: 'files' | 'diffs',
  repo: string,
  file: string,
  ext = '',
): string[] {
  const parts = [kind, ...repo.split('/'), ...file.split('/')];
  parts[parts.length - 1] += ext;
  return parts;
}

/** Creates `parts` under `dir`, one real folder at a time: never follows a link. Null if one is a link or a file. */
export async function safeDirs(dir: string, parts: string[]): Promise<string | null> {
  let cur = dir;
  for (const p of parts) {
    cur = join(cur, p);
    const s = await lstat(cur).catch(() => null);
    if (!s) await mkdir(cur);
    else if (s.isSymbolicLink() || !s.isDirectory()) return null;
  }
  return cur;
}

/** Aggiunge `pattern` al file di exclude (solo locale, mai versionato) se manca. */
async function appendExclude(file: string, pattern: string): Promise<void> {
  const current = await readFile(file, 'utf8').catch(() => '');
  if (current.split(/\r?\n/).includes(pattern)) return;
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}${pattern}\n`);
}

/**
 * Makes git ignore `<base>/.orca-overview/` in the repo that holds `base`, whether `base` is a
 * repo root, a folder inside one or a linked worktree (its `info/exclude` lives in the main
 * repo's git folder), then checks that git ignores it and tracks nothing in it. True when so, or when `base`
 * is in no repo at all (nothing could be committed by mistake). False otherwise: the caller
 * must not write there.
 */
export async function ensureIgnored(base: string): Promise<boolean> {
  let prefix: string;
  try {
    prefix = (await git(base, ['rev-parse', '--show-prefix'])).trim();
  } catch (e) {
    return /not a git repository/i.test(String((e as Error).message));
  }
  try {
    let exclude = (await git(base, ['rev-parse', '--git-path', 'info/exclude'])).trim();
    if (!isAbsolute(exclude)) exclude = join(base, exclude);
    await appendExclude(exclude, `/${prefix}${PREVIEW_DIR}/`);
    // Exit 0 = ignored. --no-index: the answer must not depend on what is in the index.
    await git(base, ['check-ignore', '-q', '--no-index', '--', `${PREVIEW_DIR}/probe`]);
    // Ignore rules do not apply to tracked files: if anything under the folder is tracked, a
    // write or a prune there could change what gets committed, so nothing is written at all.
    const tracked = await git(base, ['ls-files', '-z', '--', PREVIEW_DIR]);
    return tracked === '';
  } catch {
    return false;
  }
}


/** Orca's plugin folder on this machine (installed plugins live in `<key>/<content hash>/`). */
export function orcaPluginsDir(
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  if (platform === 'win32')
    return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'orca', 'plugins');
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'orca', 'plugins');
  return join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'orca', 'plugins');
}

export interface FoundIconThemes {
  dir: string;
  dark: IconTheme;
  light: IconTheme;
}

/**
 * The installed icon theme to draw file icons with: Material Icons when installed, otherwise the
 * first icon theme found. Its `-light` variant, when there is one, is used on light themes.
 */
export async function findIconThemes(root = orcaPluginsDir()): Promise<FoundIconThemes | null> {
  const lock = JSON.parse(await readFile(join(root, 'plugins.lock.json'), 'utf8').catch(() => '{}'));
  const entries = Object.entries((lock?.plugins ?? {}) as Record<string, { contentHash?: unknown }>);
  type Candidate = { dir: string; themes: { id: string; path: string }[] };
  const found: Candidate[] = [];
  for (const [key, entry] of entries) {
    if (typeof entry?.contentHash !== 'string' || !/^[0-9a-f]{16,128}$/i.test(entry.contentHash))
      continue;
    if (key.includes('/') || key.includes('\\') || key.startsWith('.')) continue;
    const dir = join(root, key, entry.contentHash);
    const manifest = JSON.parse(
      await readFile(join(dir, 'orca-plugin.json'), 'utf8').catch(() => '{}'),
    );
    const themes = (manifest?.contributes?.iconThemes ?? []) as { id?: unknown; path?: unknown }[];
    const ok = themes.filter(
      (t): t is { id: string; path: string } =>
        typeof t?.id === 'string' && typeof t?.path === 'string',
    );
    if (ok.length) found.push({ dir, themes: ok });
  }
  const pick =
    found.find((c) => c.themes.some((t) => t.id === 'material')) ?? found[0] ?? null;
  if (!pick) return null;
  const darkDef = pick.themes.find((t) => t.id === 'material') ?? pick.themes.find((t) => !t.id.endsWith('-light')) ?? pick.themes[0];
  const lightDef = pick.themes.find((t) => t.id === `${darkDef.id}-light`) ?? darkDef;
  const load = async (path: string): Promise<IconTheme | null> => {
    const file = await realInside(pick.dir, path);
    if (!file) return null;
    return normalizeIconTheme(JSON.parse(await readFile(file, 'utf8').catch(() => 'null')));
  };
  const dark = await load(darkDef.path);
  if (!dark) return null;
  const light = (await load(lightDef.path)) ?? dark;
  return { dir: pick.dir, dark, light };
}

/** `rel` joined to `dir`, or null when it would leave `dir` (absolute, `..`, NUL). */
export function insideDir(dir: string, rel: string): string | null {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || isAbsolute(rel)) return null;
  if (rel.split(/[\\/]/).includes('..')) return null;
  return join(dir, rel);
}

/**
 * Like `insideDir`, but on disk: the real path (links in any parent folder resolved) must stay
 * inside the real `dir`, and must be a file. Null otherwise.
 */
export async function realInside(dir: string, rel: string): Promise<string | null> {
  const file = insideDir(dir, rel);
  if (!file) return null;
  try {
    const [base, target] = await Promise.all([realpath(dir), realpath(file)]);
    const st = await stat(target);
    return st.isFile() && target.startsWith(base + sep) ? target : null;
  } catch {
    return null;
  }
}

const MAX_ICON_BYTES = 256 << 10;

/**
 * Whether a change reported by the folder watcher matters to the panel. `name` is relative to the
 * repo (either slash). Inside `.git` only what changes status, branches or history counts (index,
 * HEAD, refs, a fetch); git's object store and logs do not. The plugin's own previews and dependency
 * folders never count. Null (the platform did not say which file): counts.
 */
/** Splits `git ls-files --ignored --directory -z` output into folders (`dir/`) and files. */
export function splitIgnored(out: string): { files: string[]; dirs: string[] } {
  const files: string[] = [];
  const dirs: string[] = [];
  for (const p of new Set(out.split('\0').filter(Boolean))) {
    if (p === '.git/' || p.startsWith('.git/')) continue;
    if (p.endsWith('/')) dirs.push(p.slice(0, -1));
    else files.push(p);
  }
  return { files: files.sort(), dirs: dirs.sort() };
}

export const MAX_IGNORED_DIR = 5000;

/**
 * Every file under `abs`, as `rel/...` paths with `/`, at most `max`. Links (and junctions) are
 * listed as entries but never entered; `.git` folders are skipped.
 */
export async function listDir(
  abs: string,
  rel: string,
  max: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  let truncated = false;
  const walk = async (dirAbs: string, dirRel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (files.length >= max) {
        truncated = true;
        return;
      }
      const r = `${dirRel}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name !== '.git') await walk(join(dirAbs, e.name), r);
      } else files.push(r);
    }
  };
  await walk(abs, rel);
  return { files, truncated };
}

export function isRelevantChange(name: string | null | undefined): boolean {
  if (!name) return true;
  const p = String(name).replace(/\\/g, '/');
  const top = p.split('/')[0];
  if (top === PREVIEW_DIR || top === 'node_modules') return false;
  if (top !== '.git') return true;
  const rest = p.slice(5);
  return (
    rest === 'index' ||
    rest === 'HEAD' ||
    rest === 'FETCH_HEAD' ||
    rest === 'packed-refs' ||
    rest.startsWith('refs/')
  );
}

/** Search limits: the panel stays responsive on big repos. */
const MAX_QUERY = 500;
const MAX_HITS = 2000;
const MAX_HITS_PER_FILE = 100;
const MAX_LINE = 400;

/** Match markers of `git grep --color=always` with `color.grep.match` = `bold red` (see `GREP_COLORS`). */
const MARK_ON = '\x1b[1;31m';
const MARK_OFF = '\x1b[m';
/** Every other colour slot plain, so the user's git config cannot add other codes. */
export const GREP_COLORS = [
  'color.grep.match=bold red',
  'color.grep.context=normal',
  'color.grep.selected=normal',
  'color.grep.filename=normal',
  'color.grep.lineNumber=normal',
  'color.grep.column=normal',
  'color.grep.function=normal',
  'color.grep.separator=normal',
].flatMap((c) => ['-c', c]);

/**
 * Output of `git grep -z -n --color=always` with `GREP_COLORS`: `path\0line\0text\n` per matching
 * line, every match inside `text` wrapped in `MARK_ON` ... `MARK_OFF`. Read field by field (a path
 * may contain a line feed; a line of text cannot). `spans` are the matches as [start, end) in the
 * shown text, so the panel never runs the regex itself. Long lines are cut around the first match
 * (`cut` = characters removed before `text`). A record cut short (output limit) is dropped.
 */
export function parseGrep(out: string): SearchHit[] {
  const hits: SearchHit[] = [];
  let pos = 0;
  while (pos < out.length) {
    const a = out.indexOf('\0', pos);
    const b = a < 0 ? -1 : out.indexOf('\0', a + 1);
    const end = b < 0 ? -1 : out.indexOf('\n', b + 1);
    if (end < 0) break;
    const path = out.slice(pos, a);
    const line = Number(out.slice(a + 1, b));
    const raw = out.slice(b + 1, end).replace(/\r$/, ''); // file con fine riga CRLF
    pos = end + 1;
    if (!path || !Number.isInteger(line)) continue;
    let text = '';
    const spans: [number, number][] = [];
    for (let k = 0; k < raw.length; ) {
      if (raw.startsWith(MARK_ON, k)) {
        const close = raw.indexOf(MARK_OFF, k + MARK_ON.length);
        const m = raw.slice(k + MARK_ON.length, close < 0 ? raw.length : close);
        if (m) spans.push([text.length, text.length + m.length]);
        text += m;
        k = close < 0 ? raw.length : close + MARK_OFF.length;
      } else if (raw.startsWith(MARK_OFF, k)) k += MARK_OFF.length;
      else text += raw[k++];
    }
    let cut = 0;
    if (text.length > MAX_LINE) {
      cut = Math.max(0, (spans[0]?.[0] ?? 0) - 80);
      text = text.slice(cut, cut + MAX_LINE);
    }
    const shown = spans
      .map(([x, y]): [number, number] => [x - cut, Math.min(y - cut, text.length)])
      .filter(([x, y]) => x >= 0 && y > x);
    hits.push({ path, line, text, spans: shown, ...(cut ? { cut } : {}) });
  }
  return hits;
}

/** What `deactivate` must stop: timers and folder watchers started by `activate`. */
const cleanups: (() => void)[] = [];

/** Orca stops the plugin (or a test ends): stop timers and close every folder watcher. */
export function deactivate(): void {
  for (const stop of cleanups.splice(0)) stop();
}

export default function activate(orca: OrcaWorkerApi): void {
  /** Traduttore nella lingua scelta nel setting `language` (auto = lingua del sistema). */
  const translator = async (): Promise<Translate> =>
    makeT(
      resolveLang(
        await orca.settings.get('language'),
        Intl.DateTimeFormat().resolvedOptions().locale,
      ),
    );

  // Repo noti (figli della cartella scansionata): ogni handler rifiuta path che non ne fanno parte.
  /** Path of each known repo -> its name (path relative to the scanned folder, `/`-separated). */
  const known = new Map<string, string>();
  const repoName = (path: string): string => known.get(path) ?? basename(path);
  async function assertRepo(path: string): Promise<string> {
    if (typeof path !== 'string' || !isAbsolute(path))
      throw new Error('invalid repository');
    if (!known.has(path)) {
      const { root } = await resolveRoot(orca);
      known.clear();
      for (const n of await repoNames(root)) known.set(join(root, n), n);
    }
    if (!known.has(path)) throw new Error('invalid repository');
    return path;
  }

  // Copies of outside files: saving one writes it to the real repo file (see saveback.ts).
  const saveBack = createSaveBack({
    watch: true,
    verify: async (repo, file) => {
      await assertRepo(repo);
      assertRel(file);
      const st = await lstat(join(repo, file)).catch(() => null);
      if (st?.isSymbolicLink()) throw new Error('link');
      // Throws for a file gone from the repo too: the edit is then kept under `kept/`, never written.
      await assertInside(repo, file);
    },
  });
  cleanups.push(() => saveBack.close());
  // After a restart, copies opened before still save back: load the active workspace's links,
  // now and whenever the panel lists repos (it does so on every workspace switch).
  const loadActiveLinks = (): Promise<void> =>
    pickActive(orca)
      .then(async (p) => {
        if (p.kind !== 'found') return;
        const dir = join(p.ws.path, PREVIEW_DIR, 'files');
        if ((await lstat(dir).catch(() => null))?.isDirectory()) await saveBack.load(dir);
      })
      .catch(() => undefined);
  void loadActiveLinks();

  /** Un file non tracciato non deve uscire dal repo tramite symlink di cartella. */
  async function assertInside(repo: string, file: string): Promise<void> {
    const [base, target] = await Promise.all([
      realpath(repo),
      realpath(join(repo, file)),
    ]);
    if (target !== base && !target.startsWith(base + sep))
      throw new Error('path outside the repository');
  }

  orca.panels.handle('repo.fetch', async ({ path }) => {
    await assertRepo(path);
    try {
      await git(path, ['fetch', '--quiet', '--no-tags'], 120_000, fetchSlot);
    } catch (e) {
      return { error: gitErrorLine(String((e as Error).message)) };
    }
    void updateStatusBar();
    return {};
  });

  async function scanRepos(): Promise<{
    root: string;
    source: string;
    repos: RepoStatus[];
  }> {
    const { root, source } = await resolveRoot(orca);
    const names = await repoNames(root);
    known.clear();
    for (const n of names) known.set(join(root, n), n);
    return {
      root,
      source,
      repos: await Promise.all(names.map((n) => repoStatus(root, n))),
    };
  }

  /** Voce della status bar: contatori del gruppo di repo. Mai fatale: il pannello funziona anche senza. */
  async function updateStatusBar(repos?: RepoStatus[]): Promise<void> {
    try {
      const list = repos ?? (await scanRepos()).repos;
      const { text, tone } = statusBarState(summarize(list), await translator());
      await orca.host.call('statusBar.update', {
        id: 'summary',
        text,
        tone,
        tooltip: (await translator())('sbTip'),
      });
    } catch {
      // status bar non disponibile (Orca più vecchio, plugin disabilitato): si ignora
    }
  }

  // Icone dei file dal tema di icone installato (letto una volta: Orca riavvia il worker al cambio plugin).
  let themes: Promise<FoundIconThemes | null> | null = null;
  const iconThemes = (): Promise<FoundIconThemes | null> =>
    (themes ??= findIconThemes().catch(() => null));

  orca.panels.handle('icons.theme', async () => {
    const t = await iconThemes();
    return t ? { dark: t.dark, light: t.light } : { dark: null, light: null };
  });

  orca.panels.handle('icons.get', async ({ ids }) => {
    const t = await iconThemes();
    const icons: Record<string, string> = {};
    if (!t || !Array.isArray(ids)) return { icons };
    // Solo gli id nominati dal tema, solo .svg dentro la cartella del plugin: mai altri file.
    const allowed = new Set([...iconIds(t.dark), ...iconIds(t.light)]);
    for (const id of ids.slice(0, 200)) {
      if (typeof id !== 'string' || !allowed.has(id) || !id.toLowerCase().endsWith('.svg')) continue;
      const file = await realInside(t.dir, id);
      if (!file) continue;
      const st = await stat(file).catch(() => null);
      if (!st?.isFile() || st.size > MAX_ICON_BYTES) continue;
      const svg = await readFile(file).catch(() => null);
      // Mostrate come <img>: un SVG così non esegue script.
      if (svg) icons[id] = `data:image/svg+xml;base64,${svg.toString('base64')}`;
    }
    return { icons };
  });

  // ---- live refresh: a folder watcher per repo the panel is looking at. The panel long-polls
  // `repo.wait`; the answer comes as soon as something in the repo changes, or after WAIT_MS.
  const WAIT_MS = 25_000;
  const SETTLE_MS = 250; // a save or a git command touches many files: answer once, after a pause
  const IDLE_MS = 90_000; // nobody waited this long: stop watching
  interface RepoWatch {
    watcher: FSWatcher | null;
    /** New for every watcher: a version from an older watcher (worker restart, idle sweep) never matches. */
    gen: string;
    version: number;
    waiters: Set<() => void>;
    timer: ReturnType<typeof setTimeout> | undefined;
    lastWait: number;
  }
  const watches = new Map<string, RepoWatch>();

  function watchRepo(path: string): RepoWatch {
    let w = watches.get(path);
    if (w) return w;
    const entry: RepoWatch = { watcher: null, gen: randomUUID(), version: 0, waiters: new Set(), timer: undefined, lastWait: Date.now() };
    w = entry;
    const wake = () => {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        entry.version++;
        for (const resolve of entry.waiters) resolve();
        entry.waiters.clear();
      }, SETTLE_MS);
    };
    try {
      entry.watcher = watch(path, { recursive: true }, (_event, name) => {
        if (isRelevantChange(name as string | null)) wake();
      });
      entry.watcher.on('error', () => {
        entry.watcher?.close();
        entry.watcher = null; // the panel falls back to its timed waits
      });
    } catch {
      entry.watcher = null; // recursive watching not available here
    }
    watches.set(path, entry);
    return entry;
  }

  // Close watchers nobody has waited on for a while (the panel moved to another repo or closed).
  const sweep = setInterval(() => {
    for (const [path, w] of watches)
      if (Date.now() - w.lastWait > IDLE_MS && w.waiters.size === 0) {
        w.watcher?.close();
        clearTimeout(w.timer);
        watches.delete(path);
      }
  }, 30_000);

  cleanups.push(() => {
    clearInterval(sweep);
    for (const w of watches.values()) {
      w.watcher?.close();
      clearTimeout(w.timer);
      for (const resolve of w.waiters) resolve();
    }
    watches.clear();
  });

  orca.panels.handle('repo.wait', async ({ path, version, gen }) => {
    await assertRepo(path);
    const w = watchRepo(path);
    w.lastWait = Date.now();
    const cursor = typeof version === 'number';
    if (!cursor || gen !== w.gen || version !== w.version)
      return { version: w.version, gen: w.gen, changed: cursor, watching: !!w.watcher };
    if (!w.watcher) return { version: w.version, gen: w.gen, changed: false, watching: false };
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timeout);
        w.waiters.delete(done);
        resolve();
      };
      const timeout = setTimeout(done, WAIT_MS);
      w.waiters.add(done);
    });
    w.lastWait = Date.now();
    return { version: w.version, gen: w.gen, changed: w.version !== version, watching: true };
  });

  // Fast first answer when the workspace changes: the repos of the new folder, no git at all.
  orca.panels.handle('repos.names', async () => {
    const { root, source } = await resolveRoot(orca);
    const names = await repoNames(root);
    known.clear();
    const repos = names.map((name) => ({ name, path: join(root, name) }));
    for (const r of repos) known.set(r.path, r.name);
    return { root, source, repos };
  });

  orca.panels.handle('repos.list', async () => {
    const t0 = Date.now();
    const { root, source, repos } = await scanRepos();
    void updateStatusBar(repos);
    void loadActiveLinks();
    return { root, source, repos, tookMs: Date.now() - t0 };
  });

  // Aggiornamento periodico (solo lettura: `git status`, nessun fetch) anche a pannello chiuso.
  void updateStatusBar();
  const statusTimer = setInterval(() => void updateStatusBar(), STATUS_BAR_POLL_MS);
  cleanups.push(() => clearInterval(statusTimer));

  orca.panels.handle('repo.files', async ({ path }) => {
    await assertRepo(path);
    const q = ['-c', 'core.quotepath=false'];
    // Statistiche separate: un file può essere sia staged che modificato, con numeri diversi.
    const [st, numStaged, numUnstaged] = await Promise.all([
      git(path, [...q, 'status', '--porcelain=v2', '--untracked-files=all']),
      git(path, [
        ...q,
        'diff',
        '--no-ext-diff',
        '--cached',
        '--numstat',
        '-z',
        '-M',
      ]).catch(() => ''),
      git(path, [...q, 'diff', '--no-ext-diff', '--numstat', '-z']).catch(() => ''),
    ]);
    const stats = {
      staged: parseNumstatZ(numStaged),
      unstaged: parseNumstatZ(numUnstaged),
    };
    const files = parseFiles(st).map((f) => {
      const s =
        f.group === 'staged' || f.group === 'unstaged'
          ? stats[f.group].get(f.path)
          : undefined;
      return s ? { ...f, added: s[0], deleted: s[1] } : f;
    });
    // Tetto: decine di migliaia di righe bloccherebbero il pannello (es. node_modules non ignorata).
    const order: Record<FileGroup, number> = {
      conflict: 0,
      staged: 1,
      unstaged: 2,
      untracked: 3,
    };
    files.sort((x, y) => order[x.group] - order[y.group]);
    return { files: files.slice(0, MAX_FILES), total: files.length };
  });

  /** Workspace Orca del repo, portato in primo piano (editor.open da solo apre il tab in background). */
  async function showWorkspace(path: string): Promise<WsMatch | null> {
    const m = await findWorkspace(path);
    if (m) await orca.host.call('workspace.open', { workspaceId: m.ws.id });
    return m;
  }

  /**
   * Workspace in cui aprire il file del repo: prima quello attivo se contiene il repo (nessun
   * cambio di workspace: l'utente resta dov'è), altrimenti quello con lo stesso path o il più
   * profondo che lo contiene.
   */
  async function findWorkspace(path: string): Promise<WsMatch | null> {
    const active = await pickActive(orca).catch(() => null);
    if (active?.kind === 'found') {
      const r = relative(active.ws.path, path);
      if (!r.startsWith('..') && !isAbsolute(r)) return { ws: active.ws, rel: r };
    }
    const { workspaces } = (await orca.host.call('workspace.list', {})) as {
      workspaces: Ws[];
    };
    let best: WsMatch | null = null;
    for (const ws of workspaces) {
      const r = relative(ws.path, path);
      if (r.startsWith('..') || isAbsolute(r)) continue;
      if (!best || r.length < best.rel.length) best = { ws, rel: r };
    }
    return best;
  }

  /** `editor.open` vuole percorsi relativi al workspace: antepone la sottocartella del repo. */
  const inWorkspace = (m: { rel: string }, file: string): string =>
    m.rel ? `${m.rel.split(sep).join('/')}/${file}` : file;

  /**
   * Where a repo's diff previews and file copies are written, and which workspace opens them.
   * - The active workspace holds the repo: inside the repo, as before.
   * - The active workspace does not (a home repo next to it): inside the active workspace, so the
   *   user never leaves it and the repo needs no Orca workspace of its own (`outside`).
   * - No active workspace: the workspace that holds the repo, as before.
   */
  interface Spot {
    ws: Ws;
    /** Folder that gets `.orca-overview/`. */
    base: string;
    /** `editor.open` path of `base`, relative to `ws`. */
    rel: string;
    outside: boolean;
  }

  async function spotFor(repoPath: string): Promise<Spot | null> {
    const active = await pickActive(orca).catch(() => null);
    if (active?.kind === 'found') {
      const r = relative(active.ws.path, repoPath);
      if (!r.startsWith('..') && !isAbsolute(r))
        return { ws: active.ws, base: repoPath, rel: r, outside: false };
      return { ws: active.ws, base: active.ws.path, rel: '', outside: true };
    }
    const m = await findWorkspace(repoPath);
    return m ? { ws: m.ws, base: repoPath, rel: m.rel, outside: false } : null;
  }

  const MAX_VIEW_BYTES = 5 << 20;

  /**
   * Opens a repo file in the central editor. Inside the active workspace: the file itself.
   * Outside it: a copy in the active workspace; saving the copy writes it to the repo file (saveback.ts).
   */
  async function openRepoFile(
    repoPath: string,
    file: string,
    line?: number,
  ): Promise<{ opened: boolean; reason?: OpenFailure }> {
    assertRel(file);
    const spot = await spotFor(repoPath);
    if (!spot) return { opened: false, reason: 'no-workspace' };
    if (!spot.outside) {
      await openInEditor(spot.ws, inWorkspace(spot, file), line);
      return { opened: true };
    }
    // Repo non fidato: il file (o una sua cartella) può essere un link che esce dal repo.
    await assertInside(repoPath, file);
    const src = join(repoPath, file);
    const st = await stat(src).catch(() => null);
    if (!st?.isFile()) return { opened: false, reason: 'not-file' };
    if (st.size > MAX_VIEW_BYTES) return { opened: false, reason: 'too-large' };
    const dir = await previewDir(spot);
    if (typeof dir !== 'string') return { opened: false, reason: dir.reason };
    const parts = outsidePath('files', repoName(repoPath), file);
    const folder = await safeDirs(dir, parts.slice(0, -1));
    if (!folder) return { opened: false, reason: 'preview-dir-unsafe' };
    const target = join(folder, parts[parts.length - 1]);
    const old = await lstat(target).catch(() => null);
    if (old && !old.isFile()) return { opened: false, reason: 'preview-dir-unsafe' };
    // Saves an edit still waiting in the copy, then refreshes the copy from the repo, unless that
    // could lose an edit: then the copy opens as it is and the panel says why (saveback.ts).
    await saveBack.track(join(dir, 'files'), target, repoPath, file, () => readFile(src));
    await openInEditor(spot.ws, inWorkspace(spot, `${PREVIEW_DIR}/${parts.join('/')}`), line);
    return { opened: true };
  }

  /**
   * Opens `rel` (relative to the workspace) in the central editor. With `line`, through the `orca`
   * CLI, which can place the cursor (the plugin API's `editor.open` cannot); else, or if the CLI
   * is missing or fails, through `editor.open` at the top of the file.
   */
  async function openInEditor(ws: Ws, rel: string, line?: number): Promise<void> {
    await orca.host.call('workspace.open', { workspaceId: ws.id });
    const at = Number.isInteger(line) && (line as number) > 0 ? (line as number) : 0;
    if (at) {
      const bin = await orcaBin();
      if (bin) {
        try {
          const { stdout } = await run(
            bin,
            ['file', 'open', '--path', join(ws.path, rel), '--line', String(at), '--worktree', `path:${ws.path}`, '--focus', '--json'],
            { timeout: 15_000 },
          );
          if (JSON.parse(stdout).ok !== false) return;
        } catch {
          /* CLI assente o vecchio: si apre senza riga */
        }
      }
    }
    await orca.host.call('editor.open', { workspaceId: ws.id, path: rel });
  }

  /** File temporaneo + rename: sostituisce la voce invece di seguire un eventuale symlink. */
  async function writeAtomic(file: string, data: string | Buffer): Promise<void> {
    const tmp = `${file}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      await writeFile(tmp, data, { flag: 'wx' });
      await rename(tmp, file);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  orca.panels.handle('file.open', async ({ repoPath, file, line }) => {
    await assertRepo(repoPath);
    return openRepoFile(repoPath, file, line);
  });

  orca.panels.handle('file.saveState', async () => ({ conflicts: saveBack.conflicts() }));
  orca.panels.handle('file.dismissConflicts', async () => {
    saveBack.dismiss();
    return { ok: true };
  });
  orca.panels.handle('file.refreshCopy', async ({ copy }) => {
    // Only a copy the panel was warned about: its repo and file come from save-back, not the panel.
    const c = saveBack.conflicts().find((x) => x.copy === copy);
    if (!c) return { ok: false };
    await assertRepo(c.repo);
    assertRel(c.file);
    await assertInside(c.repo, c.file);
    const src = join(c.repo, c.file);
    const st = await stat(src).catch(() => null);
    if (!st?.isFile() || st.size > MAX_VIEW_BYTES) return { ok: false };
    return { ok: await saveBack.refresh(c.copy, c.repo, c.file, () => readFile(src)) };
  });

  orca.panels.handle('repo.search', async ({ path, query, matchCase, regex, word }) => {
    await assertRepo(path);
    if (typeof query !== 'string' || !query || query.length > MAX_QUERY || query.includes('\0'))
      return { hits: [], truncated: false, error: 'invalid query' };
    const args = [
      '-c',
      'core.quotepath=false',
      ...GREP_COLORS,
      'grep',
      '--color=always', // segna ogni corrispondenza: il pannello non riesegue la regex
      '--no-column', // grep.column=true nel config aggiungerebbe un campo che il parser non si aspetta
      '-z',
      '-n',
      '-I', // niente file binari
      '--untracked', // anche i file nuovi non ignorati, come l'albero Files
      `--max-count=${MAX_HITS_PER_FILE}`,
      ...(matchCase ? [] : ['-i']),
      ...(word ? ['-w'] : []),
      regex ? '-E' : '-F',
      '-e',
      query,
      '--',
    ];
    let out = '';
    let truncated = false;
    try {
      out = await git(path, args, 20_000);
    } catch (e) {
      const err = e as { code?: unknown; stdout?: string; stderr?: string; killed?: boolean; message?: string };
      if (err.code === 1 && !err.stdout) return { hits: [], truncated: false }; // nessun risultato
      if (err.code === 'ERR_CHILD_PROCESS_STDOUT_MAXBUFFER' || err.killed) {
        out = err.stdout ?? '';
        truncated = true;
      } else return { hits: [], truncated: false, error: gitErrorLine(err.stderr || err.message || '') };
    }
    const all = parseGrep(out);
    const hits = all.slice(0, MAX_HITS);
    // Files that reached the per-file limit: git stopped there, so their count is not complete.
    const perFile = new Map<string, number>();
    for (const h of all) perFile.set(h.path, (perFile.get(h.path) ?? 0) + 1);
    const cappedFiles = [...perFile].filter(([, n]) => n >= MAX_HITS_PER_FILE).map(([p]) => p);
    return {
      hits,
      truncated: truncated || all.length > MAX_HITS,
      cappedFiles,
      perFileLimit: MAX_HITS_PER_FILE,
    };
  });

  const MAX_TREE = 20_000;

  orca.panels.handle('repo.tree', async ({ path }) => {
    await assertRepo(path);
    // -z: percorsi mai quotati. Tracciati più i nuovi non ignorati, come l'albero dell'editor.
    const out = await git(
      path,
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      30_000,
    );
    const all = [...new Set(out.split('\0').filter(Boolean))].sort();
    // Ignored files too, shown greyed like in VS Code. --directory: a wholly ignored folder
    // (node_modules, dist) comes as one `dir/` entry, listed only when opened (`repo.ignoredDir`).
    const ign = await git(
      path,
      ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
      30_000,
    ).catch(() => '');
    const ignored = splitIgnored(ign);
    return {
      files: all.slice(0, MAX_TREE),
      total: all.length,
      ignoredFiles: ignored.files.slice(0, MAX_TREE),
      ignoredDirs: ignored.dirs.slice(0, MAX_TREE),
    };
  });

  /** The files of an ignored folder (opened in the Files tab). Links are listed, never followed. */
  // One call for any number of folders: one git scan, and MAX_IGNORED_DIR files in all.
  orca.panels.handle('repo.ignoredDir', async ({ path, dirs }) => {
    await assertRepo(path);
    if (!Array.isArray(dirs) || dirs.length === 0 || dirs.length > MAX_TREE) throw new Error('invalid path');
    const rels = [...new Set(dirs.map((d) => assertRel(d).replace(/\\/g, '/').replace(/\/+$/, '')))];
    if (rels.some((r) => r.split('/').includes('.git'))) throw new Error('invalid path');
    // Only folders git itself reports as ignored as a whole: never any folder of the repo.
    const ign = await git(
      path,
      ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
      30_000,
    );
    const ignored = new Set(splitIgnored(ign).dirs);
    const files: Record<string, string[]> = {};
    const truncated: string[] = [];
    const skipped: string[] = [];
    const failed: string[] = [];
    let budget = MAX_IGNORED_DIR;
    for (const rel of rels) {
      // Gone, no longer ignored, or a link out of the repo: that folder only fails.
      if (!ignored.has(rel)) {
        failed.push(rel);
        continue;
      }
      if (budget <= 0) {
        skipped.push(rel); // the shared cap is used up: the panel asks for it again on its own
        continue;
      }
      try {
        await assertInside(path, rel);
      } catch {
        failed.push(rel);
        continue;
      }
      const r = await listDir(join(path, rel), rel, budget);
      files[rel] = r.files;
      budget -= r.files.length;
      if (r.truncated) truncated.push(rel);
    }
    return { files, truncated, skipped, failed };
  });

  orca.panels.handle('file.diff', async ({ path, file, group }) => {
    await assertRepo(path);
    if (group === 'untracked') await assertInside(path, file);
    return cappedDiff(path, diffArgs(file, group));
  });

  /**
   * Orca titola il tab col nome del file: `<nome-file>.gitdiff`, così il tab dice quale file si
   * guarda. Lo stesso nome file nel repo riusa (e aggiorna) il tab; file diversi aprono tab diversi.
   */
  const previewName = (file: string): string => `${basename(file)}.gitdiff`;
  const MAX_PREVIEWS = 20;

  /** Tiene gli ultimi `MAX_PREVIEWS` file `.gitdiff` (per data di modifica, sotto `dir`) e rimuove gli altri. */
  async function pruneOldPreviews(dir: string, deep: boolean): Promise<void> {
    const found: { path: string; mtime: number }[] = [];
    const walk = async (d: string): Promise<void> => {
      for (const e of await readdir(d, { withFileTypes: true })) {
        const full = join(d, e.name);
        if (e.isDirectory() && deep) await walk(full);
        else if (e.isFile() && e.name.endsWith('.gitdiff')) {
          const st = await lstat(full).catch(() => null);
          if (st?.isFile()) found.push({ path: full, mtime: st.mtimeMs });
        }
      }
    };
    await walk(dir);
    found.sort((a, b) => b.mtime - a.mtime);
    for (const old of found.slice(MAX_PREVIEWS)) await rm(old.path, { force: true });
  }

  /**
   * `.orca-overview/` of the spot, created if missing, after making sure git ignores it (see
   * `ensureIgnored`). A failure reason if it is a link, not a folder, or cannot be ignored.
   */
  async function previewDir(spot: Spot): Promise<string | { reason: OpenFailure }> {
    // Fuori da `.git`: il watcher di Orca ignora quella cartella, quindi un tab già aperto
    // non vedrebbe le riscritture.
    if (!(await ensureIgnored(spot.base))) return { reason: 'not-ignored' };
    const dir = join(spot.base, PREVIEW_DIR);
    // Repo non fidato: `.orca-overview` versionata come symlink punterebbe fuori dal repo.
    const dirStat = await lstat(dir).catch(() => null);
    if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory()))
      return { reason: 'preview-dir-unsafe' };
    if (!dirStat) await mkdir(dir, { recursive: true });
    return dir;
  }

  /**
   * Scrive il diff nel file di anteprima e lo apre nel tab centrale (vedi `spotFor`). For a repo
   * outside the active workspace the preview is keyed by repo and full path (`outsidePath`), so
   * the same file name in two repos never shares a preview.
   */
  async function showPreview(
    spot: Spot,
    repoPath: string,
    payload: Omit<DiffPayload, 'lang'>,
  ): Promise<{ opened: boolean; reason?: OpenFailure }> {
    // Nel repo stesso serve una `.git` vera.
    if (!spot.outside && !(await isMainRepo(spot.base)))
      return { opened: false, reason: 'git-not-dir' };
    const base = await previewDir(spot);
    if (typeof base !== 'string') return { opened: false, reason: base.reason };
    const parts = spot.outside
      ? outsidePath('diffs', repoName(repoPath), payload.file, '.gitdiff')
      : [previewName(payload.file)];
    const dir = await safeDirs(base, parts.slice(0, -1));
    if (!dir) return { opened: false, reason: 'preview-dir-unsafe' };
    // Temporanei lasciati da un rename fallito (antivirus su Windows, disco pieno): oltre 1 h si tolgono.
    for (const f of await readdir(dir)) {
      if (!f.includes('.gitdiff.') || !f.endsWith('.tmp')) continue;
      const st = await lstat(join(dir, f)).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 3_600_000)
        await rm(join(dir, f), { force: true });
    }
    const file = join(dir, parts[parts.length - 1]);
    const fileStat = await lstat(file).catch(() => null);
    if (fileStat && !fileStat.isFile())
      return { opened: false, reason: 'preview-dir-unsafe' };
    // L'editor isolato non legge i setting: la lingua viaggia nel file.
    const lang = resolveLang(
      await orca.settings.get('language'),
      Intl.DateTimeFormat().resolvedOptions().locale,
    );
    await writeAtomic(file, JSON.stringify({ ...payload, lang }));
    // mai fatale: il diff è già scritto
    await pruneOldPreviews(spot.outside ? join(base, 'diffs') : base, spot.outside).catch(
      () => undefined,
    );
    await orca.host.call('workspace.open', { workspaceId: spot.ws.id });
    await orca.host.call('editor.open', {
      workspaceId: spot.ws.id,
      path: inWorkspace(spot, `${PREVIEW_DIR}/${parts.join('/')}`),
    });
    return { opened: true };
  }

  orca.panels.handle(
    'file.diff.open',
    async ({ path, file, group, engine, hash, origFile }) => {
      await assertRepo(path);
      assertRel(file);
      const spot = await spotFor(path);
      if (!spot) return { opened: false, reason: 'no-workspace' as const };
      if (hash) {
        const { diff, truncated } = await cappedDiff(
          path,
          commitDiffArgs(hash, file, origFile),
        );
        return showPreview(spot, path, { title: hash.slice(0, 10), file, diff, truncated });
      }
      // Il diff nativo vive nel workspace del repo: fuori dal workspace attivo lo farebbe cambiare.
      if (
        engine === 'native' &&
        !spot.outside &&
        (await nativeDiff(path, file, group)) === 'ok'
      )
        return { opened: true };
      if (group === 'untracked') await assertInside(path, file);
      const { diff, truncated } = await cappedDiff(path, diffArgs(file, group));
      return showPreview(spot, path, { title: group, file, diff, truncated });
    },
  );

  orca.panels.handle('repo.branches', async ({ path }) => {
    await assertRepo(path);
    const fmt =
      '%(refname)%09%(refname:short)%09%(upstream:short)%09%(upstream:track)%09%(committerdate:unix)%09%(HEAD)';
    const out = await git(path, [
      'for-each-ref',
      `--format=${fmt}`,
      '--sort=-committerdate',
      'refs/heads',
      'refs/remotes',
    ]);
    return { branches: parseBranches(out) };
  });

  orca.panels.handle('repo.switch', async ({ path, branch, remote }) => {
    // Mai --force/--discard-changes: se l'albero di lavoro confligge, git rifiuta e lo riportiamo.
    await assertRepo(path);
    const args = remote ? ['switch', '--track', '--', branch] : ['switch', '--', branch];
    try {
      await git(path, args);
      return {
        ok: true,
        message: (await translator())('switchedTo', {
          name: remote ? branch.replace(/^[^/]+\//, '') : branch,
        }),
      };
    } catch (e) {
      const err = e as { stderr?: string; message?: string };
      return {
        ok: false,
        message: (
          err.stderr ||
          err.message ||
          (await translator())('switchFailed')
        ).trim(),
      };
    }
  });

  orca.panels.handle('file.log', async ({ path, file }) => {
    await assertRepo(path);
    assertRel(file);
    const out = await git(
      path,
      [
        '-c',
        'core.quotepath=false',
        'log',
        '--follow',
        '--name-only',
        `-n${LOG_LIMIT + 1}`,
        '--format=%x01%h%x09%an%x09%ct%x09%s',
        '--',
        file,
      ],
      60_000,
    );
    const all = parseFileLog(out);
    return { commits: all.slice(0, LOG_LIMIT), truncated: all.length > LOG_LIMIT };
  });

  orca.panels.handle('repo.graph', async ({ path, limit: rawLimit, remotes, branch }) => {
    await assertRepo(path);
    const limit = clampLimit(rawLimit, GRAPH_MAX);
    const names = (await git(path, ['remote']).catch(() => ''))
      .split('\n')
      .filter(Boolean);
    // `HEAD` dopo le ref per includere anche un HEAD staccato; senza filtro: tutti i branch e i tag.
    // `--end-of-options`: un nome di branch che inizia con `-` non diventa mai un'opzione.
    const scope = branch
      ? ['--end-of-options', branch]
      : ['--branches', '--tags', ...(remotes ? ['--remotes'] : []), 'HEAD'];
    const head = await git(path, ['rev-parse', 'HEAD']).catch(() => '');
    // Repo senza storia: `log HEAD` darebbe un errore grezzo.
    if (!head.trim()) return { commits: [], head: null, hasMore: false };
    const out = await git(
      path,
      [
        'log',
        '--topo-order',
        `-n${limit + 1}`,
        '--format=%x01%H%x09%P%x09%an%x09%ct%x09%D%x09%s',
        ...scope,
        '--',
      ],
      60_000,
    );
    const all = parseGraphLog(out, names);
    return {
      commits: all.slice(0, limit),
      head: head.trim() || null,
      hasMore: all.length > limit && limit < GRAPH_MAX,
    };
  });

  orca.panels.handle('commit.detail', async ({ path, hash }) => {
    await assertRepo(path);
    assertHash(hash);
    // -m --first-parent: per un merge mostra le differenze rispetto al primo genitore.
    const show = [
      '-c',
      'core.quotepath=false',
      'show',
      '--no-ext-diff',
      '--no-textconv',
      '-m',
      '--first-parent',
      '-M',
    ];
    const [out, num] = await Promise.all([
      git(path, [...show, '--name-status', '--format=%x01%B%x01', hash, '--']),
      git(path, [...show, '--numstat', '-z', '--format=', hash, '--']).catch(() => ''),
    ]);
    const [, body = '', files = ''] = out.split('\x01');
    const stats = parseNumstatZ(num);
    return {
      body: body.trim(),
      files: parseNameStatus(files).map((f) => {
        const s = stats.get(f.path);
        return s ? { ...f, added: s[0], deleted: s[1] } : f;
      }),
    };
  });

  orca.panels.handle('commit.diff', async ({ path, hash, file, origFile }) => {
    await assertRepo(path);
    return cappedDiff(path, commitDiffArgs(hash, file, origFile));
  });

  orca.panels.handle('repo.open', async ({ path }) => {
    await assertRepo(path);
    return { opened: (await showWorkspace(path)) !== null };
  });
}
