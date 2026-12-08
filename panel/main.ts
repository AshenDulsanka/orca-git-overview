// Pannello HTML (DOM) di Git Overview: repo, modifiche con diff affiancato, branch, storico.
import { decorations } from '../shared/decorate';
import { layoutGraph, renderGraphSvg, type GraphLayout } from '../shared/graph';
import {
  dateLocale,
  makeT,
  resolveLang,
  type Key,
  type Lang,
  type Translate,
} from '../shared/i18n';
import { fileIconId, folderIconId, type IconTheme } from '../shared/icons';
import { branchGroups, dirtyCount, fetchReport, summarize } from '../shared/summary';
import type {
  Branch,
  ChangedFile,
  FileCommit,
  FileEntry,
  FetchResult,
  FileGroup,
  GraphCommit,
  RepoStatus,
  SearchHit,
} from '../src/protocol';

declare const orca: {
  plugin: {
    request(name: string, input?: unknown, opts?: { timeoutMs?: number }): Promise<any>;
  };
  on(event: string, handler: (payload: unknown) => unknown): unknown;
  settings: { get(key: string): Promise<unknown> };
  storage: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
  };
};

type Requests = import('orca').PluginRequests;
type ReqInput<K extends keyof Requests> = Requests[K] extends { input: infer I }
  ? I
  : void;
type ReqOutput<K extends keyof Requests> = Requests[K] extends { output: infer O }
  ? O
  : never;

const req = <K extends keyof Requests>(
  name: K,
  input?: ReqInput<K>,
  timeoutMs?: number,
): Promise<ReqOutput<K>> =>
  orca.plugin.request(name, input, timeoutMs ? { timeoutMs } : undefined);

// Lingua e traduttore: si impostano all'avvio dal setting `language`.
let lang: Lang = 'en';
let t: Translate = makeT(lang);

type Tab = 'changes' | 'files' | 'search' | 'branches' | 'graph';

interface GraphState {
  commits: GraphCommit[];
  head: string | null;
  hasMore: boolean;
  loading: boolean;
  limit: number;
  branch: string;
  layout: GraphLayout | null;
  layoutKey: string;
  /** SVG già costruito per `layout`: si riusa finché il layout non cambia. */
  svg: Node | null;
  sel: string | null;
  detail: { body: string; files: FileEntry[] } | null;
  fileSel: FileEntry | null;
  note: string;
  /** Incrementato a ogni caricamento: scarta le risposte di caricamenti superati. */
  seq: number;
}

const GRAPH_PAGE = 300;
const MIN_PANE = 80;
const UNCOMMITTED = 'UNCOMMITTED';
const GRAPH_MAX_WIDTH = 120;
const GRAPH_ROW = 24;

// ---- stato
const S = {
  repos: [] as RepoStatus[],
  root: '',
  source: '',
  tookMs: 0,
  failure: null as string | null,
  note: '',
  /** Percorsi dei repo con un fetch in corso (spinner sulla riga). */
  fetching: new Set<string>(),
  onlyDirty: false,
  repoFilter: '',
  tab: 'files' as Tab,
  /** Saved copies of outside files that could not be written to their repo (changed there meanwhile). */
  saveConflicts: [] as { repo: string; file: string; copy: string; yours: string; reason: 'changed' | 'failed' | 'stale' | 'kept' | 'unrefreshed' }[],
  selected: null as string | null,
  files: [] as ChangedFile[],
  filesTotal: 0,
  filesLoading: false,
  selFile: null as { path: string; group: FileGroup } | null,
  branches: [] as Branch[],
  target: null as Branch | null,
  switchNote: null as { ok: boolean; message: string } | null,
  graph: null as null | GraphState,
  graphRemotes: true,
  /** Files tab: every file of the selected repo (`git ls-files`). */
  tree: null as null | {
    path: string;
    files: FileEntry[];
    total: number;
    /** Folders .gitignore hides as a whole (node_modules, dist): listed when opened. */
    ignoredDirs: string[];
    /** Files of the ignored folders opened so far, per folder. */
    dirFiles: Map<string, FileEntry[]>;
    dirLoading: Set<string>;
    /** Ignored folders that could not be listed: tried again when opened again. */
    dirFailed: Set<string>;
    loading: boolean;
    note: string;
    sel: string | null;
  },
  treeFilter: '',
  /** Search tab: results of the last search in the selected repo. */
  search: null as null | {
    path: string;
    key: string;
    hits: SearchHit[];
    truncated: boolean;
    capped: Set<string>;
    perFileLimit: number;
    error: string;
    loading: boolean;
    sel: string | null;
  },
  searchQuery: '',
  searchOpts: { matchCase: false, regex: false, word: false },
  fileView: 'tree' as 'flat' | 'tree',
  hist: null as null | {
    file: string;
    commits: FileCommit[];
    truncated: boolean;
    sel: string | null;
    note: string;
  },
  /** Altezze (px) della lista del grafo e del dettaglio commit, regolabili dal divisore e salvate. */
  /** Quota di altezza della lista commit nel grafo (il dettaglio prende il resto). */
  paneR: 0.55,
  closed: new Set<string>(), // sezioni <details> cambiate dall'utente
};

const msg = (e: unknown): string => String((e as Error)?.message ?? e);

/** Motivo (codice del worker) per cui un'apertura non è riuscita, nella lingua corrente. */
const openFailure = (reason: string | undefined, path: string): string =>
  reason === 'git-not-dir'
    ? t('reasonGitNotDir')
    : reason === 'preview-dir-unsafe'
      ? t('reasonPreviewUnsafe')
      : reason === 'no-workspace'
        ? t('reasonNoWorkspace', { path })
        : reason === 'not-file'
          ? t('reasonNotFile')
          : reason === 'too-large'
            ? t('reasonTooLarge')
            : reason === 'not-ignored'
              ? t('reasonNotIgnored')
              : t('diffNotOpened');

/** `source` di repos.list: `workspace:NOME`, `parent:NOME` (workspace = singolo repo) oppure `setting`. */
const sourceLabel = (s: string): string =>
  s.startsWith('workspace:')
    ? t('sourceWorkspace', { name: s.slice(10) })
    : s.startsWith('parent:')
      ? t('sourceParent', { name: s.slice(7) })
      : s === 'ambiguous'
        ? t('sourceAmbiguous')
        : t('sourceSetting');

/** Nome della cartella-gruppo mostrata (ultimo segmento di `root`). */
const groupName = (): string => S.root.split(/[\\/]/).filter(Boolean).pop() ?? S.root;
const selectedRepo = (): RepoStatus | null =>
  S.repos.find((r) => r.path === S.selected) ?? null;

// ---- DOM helper
type Child = Node | string | null | false | undefined;
const NATIVE_INTERACTIVE = new Set([
  'button',
  'a',
  'input',
  'select',
  'textarea',
  'summary',
]);
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = String(v);
    else if (k.startsWith('on') && typeof v === 'function')
      el.addEventListener(k.slice(2), v as EventListener);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, String(v));
  }
  // Righe e voci cliccabili (div/span): focus da tastiera e attivazione con Invio/Spazio.
  if (typeof props.onclick === 'function' && !NATIVE_INTERACTIVE.has(tag)) {
    if (!el.hasAttribute('role')) el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.addEventListener('keydown', (e) => {
      const ev = e as KeyboardEvent;
      // Solo se il focus è sull'elemento stesso: un pulsante interno gestisce i propri tasti.
      if (ev.target !== el || (ev.key !== 'Enter' && ev.key !== ' ')) return;
      ev.preventDefault();
      el.click();
    });
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

const btn = (label: string, onclick: () => void, cls = '', title?: string) =>
  h('button', { class: 'btn ' + cls, onclick, title }, label);

// Icone (tratti stile Lucide, ISC): un solo <path> per icona, costanti fidate.
const ICONS = {
  refresh: 'M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5',
  download: 'M12 3v12M7 10l5 5 5-5M5 21h14',
  external:
    'M15 3h6v6M10 14L21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  tree: 'M3 3h6v5H3zM6 8v10M6 12h7M6 18h7M15 10h6v4h-6zM15 16h6v4h-6z',
  close: 'M18 6L6 18M6 6l12 12',
  split: 'M3 5h7v14H3zM14 5h7v14h-7z',
  expand:
    'M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3',
  file: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5',
  history: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2',
  back: 'M19 12H5M12 19l-7-7 7-7',
  chevron: 'M9 6l6 6-6 6',
  chevronDown: 'M6 9l6 6 6-6',
  check: 'M20 6L9 17l-5-5',
  branch: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9',
  filter: 'M22 3H2l8 9.46V19l4 2v-8.54z',
  folder: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
} as const;

/** Pulsante solo icona: il testo vive nel tooltip (`title`) e in `aria-label`. */
function iconBtn(
  name: keyof typeof ICONS,
  title: string,
  onclick: () => void,
  active = false,
): HTMLElement {
  const b = h('button', {
    class: 'btn ico-btn' + (active ? ' primary' : ''),
    title,
    'aria-label': title,
    onclick,
  });
  b.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${ICONS[name]}"/></svg>`;
  return b;
}

// ---- azioni
let refreshing = false;
let refreshAgain = false;

/**
 * Un solo giro alla volta: i trigger arrivati nel frattempo si fondono in una riesecuzione.
 * Attenzione: se un giro è già in corso ritorna subito, senza aspettarne i dati.
 */
async function refresh(): Promise<void> {
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = true;
  try {
    await refreshOnce();
  } finally {
    refreshing = false;
  }
  if (refreshAgain) {
    refreshAgain = false;
    await refresh();
  }
}

let emptyRetries = 0;

/** Last repo statuses seen per scanned folder: switching back shows them at once. */
const listCache = new Map<string, RepoStatus[]>();
let switchSeq = 0;

const placeholder = (name: string, path: string): RepoStatus => ({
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
  pending: true,
});

/** The focused workspace changed: the repo names come back in milliseconds, statuses follow. */
async function switchRoot(): Promise<void> {
  const seq = ++switchSeq;
  try {
    const n = await req('repos.names');
    if (seq !== switchSeq) return;
    if (n.root && n.root !== S.root) {
      const seen = new Map((listCache.get(n.root) ?? []).map((r) => [r.name, r]));
      S.note = '';
      S.root = n.root;
      S.source = n.source;
      S.failure = null;
      S.repos = n.repos.map((r) => seen.get(r.name) ?? placeholder(r.name, r.path));
      if (S.selected && !S.repos.some((r) => r.path === S.selected)) resetDetail(null);
      render();
    }
  } catch {
    /* il refresh completo qui sotto mostrerà l'errore */
  }
  void refresh();
}

async function refreshOnce(): Promise<void> {
  try {
    const seq = switchSeq;
    const a = await req('repos.list');
    // The workspace changed meanwhile: this answer is for the old one, and a fresh refresh follows.
    if (seq !== switchSeq) return;
    // Right after a reload Orca may not know the active workspace yet: try again a few times.
    if (!a.root && emptyRetries < 5) {
      emptyRetries++;
      setTimeout(() => void refresh(), 800);
    } else if (a.root) emptyRetries = 0;
    // Gruppo diverso (cambio workspace): note e fetch del gruppo precedente non valgono più.
    if (S.root && S.root !== a.root) S.note = '';
    S.repos = a.repos;
    S.root = a.root;
    if (a.root) listCache.set(a.root, a.repos);
    S.source = a.source;
    S.tookMs = a.tookMs;
    S.failure = null;
    if (S.selected && !S.repos.some((r) => r.path === S.selected)) resetDetail(null);
    else if (S.selected) {
      void loadFiles(S.selected);
      if (S.tab === 'graph' && S.graph) void loadGraph(S.selected, S.graph.limit);
      // Files: reload while shown; otherwise drop it so the next visit loads it fresh.
      if (S.tab === 'files') void loadTree(S.selected);
      else S.tree = null;
    }
  } catch (e) {
    S.failure = msg(e);
  }
  render();
}

function resetDetail(path: string | null): void {
  S.selected = path;
  S.files = [];
  S.filesTotal = 0;
  S.selFile = null;
  S.branches = [];
  S.target = null;
  S.switchNote = null;
  S.graph = null;
  S.hist = null;
  S.tree = null;
  S.search = null;
}

let filesSeq = 0;

async function loadFiles(path: string): Promise<void> {
  const seq = ++filesSeq;
  S.filesLoading = true;
  render();
  try {
    const a = await req('repo.files', { path });
    if (S.selected === path && seq === filesSeq) {
      S.files = a.files;
      S.filesTotal = a.total;
      // il file selezionato non c'è più
      if (
        S.selFile &&
        !a.files.some(
          (f: ChangedFile) => f.path === S.selFile!.path && f.group === S.selFile!.group,
        )
      )
        S.selFile = null;
    }
  } catch (e) {
    S.failure = msg(e);
  }
  if (seq === filesSeq) S.filesLoading = false;
  render();
}

/** Salva repo selezionato, scroll e sezioni chiuse: il pannello viene ricreato al cambio tab di Orca. */
let saveTimer: number | undefined;
function saveView(): void {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    void orca.storage.set('view', {
      selected: S.selected,
      scroll: scrollMemo.get('list') ?? 0,
      closed: [...S.closed],
    });
  }, 250);
}

let watchToken = 0;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Without a folder watcher (unsupported here), how often the open repo is checked instead. */
const POLL_FALLBACK_MS = 10_000;
const SAVE_POLL_MS = 3_000;

/** What is on screen for the open repo, loaded again: status, Changes, Files, Graph, Search. */
function reloadOpenRepo(path: string): void {
  if (S.selected !== path) return;
  void refresh(); // stato dei repo, Changes, e Files/Graph se aperti (vedi refreshOnce)
  // What is not on screen is dropped, so opening that tab later loads it fresh.
  if (S.tab === 'search') {
    if (S.searchQuery.trim()) void runSearch(path, true);
  } else S.search = null;
  if (S.tab !== 'graph') S.graph = null;
  void loadBranches(path);
}

/** Branch list of the open repo (Branches tab, Graph's branch menu). */
async function loadBranches(path: string): Promise<void> {
  try {
    const b = await req('repo.branches', { path });
    if (S.selected !== path) return;
    S.branches = b.branches;
    render();
  } catch {
    /* repo non più valido: il prossimo refresh lo toglie */
  }
}

/**
 * Keeps the open repo's view in step with its files: long-polls `repo.wait`, which answers as soon
 * as something in the repo changes. Ends when another repo is opened or the list is shown.
 */
async function watchLoop(path: string): Promise<void> {
  const token = ++watchToken;
  const live = () => token === watchToken && S.selected === path;
  let cursor: { version: number; gen: string } | undefined;
  let lost = false;
  while (live()) {
    try {
      const r = await req('repo.wait', cursor ? { path, ...cursor } : { path }, 40_000);
      if (!live()) return;
      // A failed call (worker restarted) may have hidden changes: reload once it answers again.
      if (r.changed || lost) reloadOpenRepo(path);
      lost = false;
      cursor = { version: r.version, gen: r.gen };
      if (!r.watching) {
        await sleep(POLL_FALLBACK_MS);
        if (live()) reloadOpenRepo(path);
      }
    } catch {
      lost = true;
      cursor = undefined;
      await sleep(3_000); // worker restarting: try again shortly
    }
  }
}

async function select(path: string): Promise<void> {
  resetDetail(path);
  saveView();
  render();
  void watchLoop(path);
  void loadFiles(path);
  if (S.tab === 'graph') void loadGraph(path);
  if (S.tab === 'files') void loadTree(path);
  if (S.tab === 'search' && S.searchQuery.trim()) void runSearch(path, true);
  try {
    const b = await req('repo.branches', { path });
    if (S.selected === path) S.branches = b.branches;
  } catch (e) {
    S.failure = msg(e);
  }
  render();
}

let treeSeq = 0;

/** Loads the Files tab: every file of the repo. Keeps the selected file when reloading the same repo. */
async function loadTree(path: string): Promise<void> {
  const seq = ++treeSeq;
  // Same repo: keep showing the old list until the new one arrives (no flash of "Loading").
  const prev = S.tree?.path === path ? S.tree : null;
  const T = {
    path,
    files: prev?.files ?? ([] as FileEntry[]),
    total: prev?.total ?? 0,
    ignoredDirs: prev?.ignoredDirs ?? ([] as string[]),
    dirFiles: prev?.dirFiles ?? new Map<string, FileEntry[]>(),
    dirLoading: new Set<string>(),
    dirFailed: new Set<string>(),
    loading: true,
    note: '',
    sel: prev?.sel ?? null,
  };
  S.tree = T;
  render();
  try {
    const a = await req('repo.tree', { path }, 60_000);
    if (S.tree !== T || seq !== treeSeq) return;
    T.files = [
      ...a.files.map((p: string) => ({ path: p, code: '', added: null, deleted: null })),
      ...a.ignoredFiles.map((p: string) => ({ path: p, code: '', added: null, deleted: null, ignored: true })),
    ];
    T.total = a.total;
    T.ignoredDirs = a.ignoredDirs;
    // Ignored folders opened before: reload their files too (they may have changed).
    const opened = [...T.dirFiles.keys()];
    T.dirFiles = new Map();
    const still = opened.filter((d) => a.ignoredDirs.includes(d));
    if (still.length) void loadIgnoredDirs(T, still);
  } catch (e) {
    if (S.tree === T) T.note = msg(e);
  }
  T.loading = false;
  if (S.tree === T) render();
}

/** Lists an ignored folder the first time it is opened in the Files tab. */
async function loadIgnoredDirs(T: NonNullable<typeof S.tree>, dirs: string[]): Promise<void> {
  const todo = dirs.filter((d) => !T.dirLoading.has(d));
  if (!todo.length) return;
  for (const d of todo) T.dirLoading.add(d);
  try {
    // One request for all of them: one git scan in the worker, one shared file cap.
    const a = await req('repo.ignoredDir', { path: T.path, dirs: todo }, 60_000);
    // Only folders actually listed are cached; skipped ones stay pending, failed ones retry on open.
    for (const [d, list] of Object.entries(a.files)) {
      T.dirFailed.delete(d);
      T.dirFiles.set(
        d,
        list.map((p: string) => ({ path: p, code: '', added: null, deleted: null, ignored: true })),
      );
    }
    for (const d of a.failed) T.dirFailed.add(d);
    if (a.truncated.length) T.note = t('ignoredCapped', { dir: a.truncated.join(', ') });
  } catch (e) {
    for (const d of todo) T.dirFailed.add(d);
    T.note = msg(e);
  }
  for (const d of todo) T.dirLoading.delete(d);
  if (S.tree === T) render();
}

/** Opens a file in the central editor (a copy when the repo is outside the active workspace). */
let searchSeq = 0;
let searchTimer: number | undefined;

/** Search while typing: waits for a short pause so every keystroke does not start a `git grep`. */
function scheduleSearch(path: string): void {
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => void runSearch(path), 300);
}

/** Runs the search in `path` (skipped when the same search already has results, unless `force`). */
async function runSearch(path: string, force = false): Promise<void> {
  clearTimeout(searchTimer);
  const query = S.searchQuery;
  if (!query.trim()) {
    searchSeq++;
    S.search = null;
    render();
    return;
  }
  const key = JSON.stringify([path, query, S.searchOpts]);
  if (!force && S.search?.key === key && !S.search.loading && !S.search.error) return;
  const seq = ++searchSeq;
  const prev = S.search?.path === path ? S.search : null;
  S.search = {
    path,
    key,
    hits: prev?.hits ?? [],
    truncated: prev?.truncated ?? false,
    capped: prev?.capped ?? new Set(),
    perFileLimit: prev?.perFileLimit ?? 0,
    error: '',
    loading: true,
    sel: prev?.sel ?? null,
  };
  render();
  try {
    const r = await req('repo.search', { path, query, ...S.searchOpts }, 30_000);
    if (seq !== searchSeq || !S.search) return;
    S.search = {
      ...S.search,
      hits: r.hits,
      truncated: r.truncated,
      capped: new Set(r.cappedFiles ?? []),
      perFileLimit: r.perFileLimit ?? 0,
      error: r.error ?? '',
      loading: false,
    };
  } catch (e) {
    if (seq !== searchSeq || !S.search) return;
    S.search = { ...S.search, error: msg(e), loading: false };
  }
  render();
}

/** Opens a search result at its line (a copy when the repo is outside the active workspace). */
async function openHit(repo: RepoStatus, hit: SearchHit): Promise<void> {
  if (S.search) S.search.sel = `${hit.path}:${hit.line}`;
  render();
  const r = await call(t('lblOpenFile'), 'file.open', { repoPath: repo.path, file: hit.path, line: hit.line });
  if (r && !r.opened) {
    S.note = openFailure(r.reason, repo.path);
    render();
  }
}

async function viewFile(repo: RepoStatus, file: string): Promise<void> {
  if (S.tree) S.tree.sel = file;
  render();
  const r = await call(t('lblOpenFile'), 'file.open', { repoPath: repo.path, file });
  if (r) {
    S.note = r.opened ? '' : openFailure(r.reason, repo.path);
    render();
  }
}

/** Carica (o ricarica) il grafo; `limit` commit dalla cima. Mantiene la selezione se il commit c'è ancora. */
async function loadGraph(
  path: string,
  limit = GRAPH_PAGE,
  branch = S.graph?.branch ?? '',
): Promise<void> {
  // Un solo oggetto per repo: le risposte in volo di selectCommit confrontano l'identità di S.graph.
  const G: GraphState = S.graph ?? {
    commits: [],
    head: null,
    hasMore: false,
    loading: true,
    limit,
    branch,
    layout: null,
    layoutKey: '',
    svg: null,
    sel: null,
    detail: null,
    fileSel: null,
    note: '',
    seq: 0,
  };
  G.loading = true;
  G.limit = limit;
  G.branch = branch;
  if (!G.sel) G.note = '';
  const seq = ++G.seq;
  S.graph = G;
  render();
  try {
    const a = await req('repo.graph', {
      path,
      limit,
      remotes: S.graphRemotes,
      ...(branch ? { branch } : {}),
    });
    if (S.graph !== G || G.seq !== seq) return;
    G.commits = a.commits;
    G.head = a.head;
    G.hasMore = a.hasMore;
    if (G.sel && !a.commits.some((c: GraphCommit) => c.hash === G.sel)) {
      G.sel = null;
      G.detail = null;
      G.fileSel = null;
    }
  } catch (e) {
    if (S.graph === G && G.seq === seq) G.note = t('graphErr', { msg: msg(e) });
  }
  if (G.seq === seq) G.loading = false;
  render();
}

async function selectCommit(repoPath: string, c: GraphCommit): Promise<void> {
  const G = S.graph;
  if (!G) return;
  G.sel = c.hash;
  G.detail = null;
  G.fileSel = null;
  G.note = t('loadingCommit');
  render();
  try {
    const a = await req('commit.detail', { path: repoPath, hash: c.hash });
    if (S.graph === G && G.sel === c.hash) {
      G.detail = a;
      G.note = '';
    }
  } catch (e) {
    if (S.graph === G && G.sel === c.hash) G.note = t('commitErr', { msg: msg(e) });
  }
  render();
}

/** Apre il diff nel tab centrale del workspace, titolato `<nome-file>.gitdiff` (riusato per lo stesso nome). */
async function previewDiff(
  repo: RepoStatus,
  input: { file: string; group: FileGroup; hash?: string; origFile?: string },
): Promise<void> {
  S.note = t('openingDiff');
  render();
  const r = await call(t('lblDiff'), 'file.diff.open', {
    path: repo.path,
    engine: 'plugin',
    ...input,
  });
  if (r) {
    S.note = r.opened ? '' : openFailure(r.reason, repo.path);
    render();
  }
}

function showGraphFile(repo: RepoStatus, f: FileEntry): void {
  const G = S.graph;
  if (!G?.sel) return;
  G.fileSel = f;
  void previewDiff(repo, {
    file: f.path,
    group: 'unstaged',
    hash: G.sel,
    ...(f.origPath ? { origFile: f.origPath } : {}),
  });
}

function showDiff(repo: RepoStatus, f: ChangedFile): void {
  S.selFile = { path: f.path, group: f.group };
  if (S.hist?.file !== f.path) S.hist = null;
  void previewDiff(repo, { file: f.path, group: f.group });
}

async function loadHistory(repoPath: string, file: string): Promise<void> {
  S.hist = { file, commits: [], truncated: false, sel: null, note: t('loadingHistory') };
  render();
  try {
    const a = await req('file.log', { path: repoPath, file });
    if (S.hist?.file !== file) return;
    S.hist.commits = a.commits;
    S.hist.truncated = a.truncated;
    S.hist.note = a.commits.length ? '' : t('noFileCommits');
  } catch (e) {
    if (S.hist?.file === file) S.hist.note = t('historyErr', { msg: msg(e) });
  }
  render();
}

function showCommitDiff(repo: RepoStatus, c: FileCommit): void {
  if (S.hist) S.hist.sel = c.hash;
  void previewDiff(repo, { file: c.path, group: 'unstaged', hash: c.hash });
}

async function call<K extends keyof Requests>(
  label: string,
  name: K,
  input: ReqInput<K>,
  timeoutMs?: number,
): Promise<ReqOutput<K> | null> {
  try {
    return await req(name, input, timeoutMs);
  } catch (e) {
    S.note = `${label}: ${msg(e)}`;
    render();
    return null;
  }
}

async function openDiff(
  repo: RepoStatus,
  f: ChangedFile,
  engine: 'native' | 'plugin',
): Promise<void> {
  const r = await call(t('lblDiff'), 'file.diff.open', {
    path: repo.path,
    file: f.path,
    group: f.group,
    engine,
  });
  if (r) {
    S.note = r.opened ? '' : openFailure(r.reason, repo.path);
    render();
  }
}

async function openFile(repo: RepoStatus, f: ChangedFile): Promise<void> {
  const r = await call(t('lblOpenFile'), 'file.open', {
    repoPath: repo.path,
    file: f.path,
  });
  if (r) {
    S.note = r.opened ? '' : openFailure(r.reason, repo.path);
    render();
  }
}

async function openRepo(repo: RepoStatus): Promise<void> {
  const r = await call(t('lblOpenWorkspace'), 'repo.open', { path: repo.path });
  if (r) {
    S.note = r.opened ? '' : t('reasonNoWorkspace', { path: repo.path });
    render();
  }
}

/** Fetch contemporanei (come la coda del worker) e tetto per singolo repo: il timer parte solo a fetch avviato. */
const FETCH_PARALLEL = 3;
const NOTE_OK_MS = 8_000;
const FETCH_TIMEOUT_MS = 130_000;

async function fetchAll(): Promise<void> {
  if (S.fetching.size) return;
  const repos = [...S.repos];
  const t0 = Date.now();
  const results: FetchResult[] = [];
  const queue = [...repos];
  S.note = t('fetchRunning');
  S.fetching = new Set();
  render();
  const worker = async (): Promise<void> => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      S.fetching.add(r.path);
      render();
      try {
        const o = await req('repo.fetch', { path: r.path }, FETCH_TIMEOUT_MS);
        results.push({ name: r.name, error: o.error });
      } catch (e) {
        results.push({ name: r.name, error: msg(e) });
      } finally {
        S.fetching.delete(r.path);
        render();
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: FETCH_PARALLEL }, worker));
    const report = fetchReport(results, Date.now() - t0, t);
    S.note = report;
    // Esito tutto ok: sparisce da solo; con errori resta finché non si clicca.
    if (!results.some((x) => x.error)) {
      setTimeout(() => {
        if (S.note === report) {
          S.note = '';
          render();
        }
      }, NOTE_OK_MS);
    }
  } catch (e) {
    S.note = `Fetch: ${msg(e)}`;
  } finally {
    S.fetching = new Set();
  }
  await refresh();
}

async function doSwitch(repo: RepoStatus, b: Branch): Promise<void> {
  S.switchNote = { ok: true, message: t('switchRunning') };
  render();
  const r = await call('Switch', 'repo.switch', {
    path: repo.path,
    branch: b.name,
    remote: b.remote,
  });
  if (!r) return;
  S.switchNote = r;
  if (r.ok) {
    S.target = null;
    await refresh();
    await select(repo.path);
    S.switchNote = r; // select() riparte da zero e azzera la nota
  }
  render();
}

// ---- viste
type RepoState = 'err' | 'danger' | 'warn' | 'info' | 'ok';
const repoState = (r: RepoStatus): RepoState =>
  r.error
    ? 'err'
    : r.conflicts
      ? 'danger'
      : dirtyCount(r)
        ? 'warn'
        : r.behind
          ? 'info'
          : 'ok';

const STATE_RANK: Record<RepoState, number> = { ok: 0, info: 1, warn: 2, danger: 3, err: 4 };

const pill = (label: string, cls: string, title: string): HTMLElement =>
  h('span', { class: `pill ${cls}`, title }, label);

/** Contatori delle modifiche del repo come pillole (S = staged, M = modificati, ? = non tracciati, ! = conflitti). */
function repoPills(r: RepoStatus): HTMLElement[] {
  const out: HTMLElement[] = [];
  if (r.conflicts) out.push(pill(`${r.conflicts} !`, 'p-danger', t('groupConflicts')));
  if (r.staged) out.push(pill(`${r.staged} S`, 'p-ok', t('groupStaged')));
  if (r.unstaged) out.push(pill(`${r.unstaged} M`, 'p-warn', t('groupChanges')));
  if (r.untracked) out.push(pill(`${r.untracked} ?`, 'p-dim', t('groupUntracked')));
  return out;
}

const GROUPS: { group: FileGroup; title: Key }[] = [
  { group: 'conflict', title: 'groupConflicts' },
  { group: 'staged', title: 'groupStaged' },
  { group: 'unstaged', title: 'groupChanges' },
  { group: 'untracked', title: 'groupUntracked' },
];

/** Sezione richiudibile; `S.closed` ricorda le scelte dell'utente tra un render e l'altro. */
function section(
  key: string,
  title: string,
  content: Node,
  openByDefault = true,
  count?: number,
  icon?: Node,
): HTMLElement {
  const toggled = S.closed.has(key);
  const d = h(
    'details',
    { open: openByDefault !== toggled },
    h(
      'summary',
      {},
      icon,
      h('span', { class: 'stitle' }, title),
      count !== undefined && h('span', { class: 'cnt' }, String(count)),
    ),
    content,
  );
  d.addEventListener('toggle', () => {
    if (d.open !== openByDefault) S.closed.add(key);
    else S.closed.delete(key);
    saveView();
  });
  return d;
}

// ---- icone dei file: dal tema di icone installato in Orca (Material), via worker
let iconThemes: { dark: IconTheme | null; light: IconTheme | null } | null = null;
const iconData = new Map<string, string>();
const iconWanted = new Set<string>();
let iconTimer: number | undefined;

const themeNow = (): IconTheme | null =>
  !iconThemes
    ? null
    : document.documentElement.dataset.theme === 'light'
      ? (iconThemes.light ?? iconThemes.dark)
      : (iconThemes.dark ?? iconThemes.light);

/** Chiede in un colpo solo le immagini mancanti e le assegna a ogni <img> che le aspetta. */
/** Plain file outline, for icon ids the worker did not return (missing or refused). */
const ICON_MISSING =
  'data:image/svg+xml;base64,' +
  btoa(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#8b8b8b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5"/></svg>',
  );
const ICON_BATCH = 200;

function applyIcon(id: string, url: string): void {
  iconData.set(id, url);
  for (const img of document.querySelectorAll<HTMLImageElement>('img[data-icon]'))
    if (img.dataset.icon === id) img.src = url;
}

/** Chiede le immagini mancanti a lotti (il worker ne accetta 200 per volta) finché la coda è vuota. */
function requestIcons(): void {
  if (iconTimer !== undefined) return;
  iconTimer = window.setTimeout(async () => {
    while (iconWanted.size) {
      const ids = [...iconWanted].filter((id) => !iconData.has(id)).slice(0, ICON_BATCH);
      for (const id of ids) iconWanted.delete(id);
      for (const id of [...iconWanted]) if (iconData.has(id)) iconWanted.delete(id);
      if (!ids.length) break;
      let got: Record<string, string> = {};
      try {
        got = (await req('icons.get', { ids })).icons;
      } catch {
        /* worker non raggiungibile: segnaposto per questo lotto */
      }
      for (const id of ids) applyIcon(id, got[id] ?? ICON_MISSING);
    }
    iconTimer = undefined;
  }, 0);
}

function svgIcon(name: keyof typeof ICONS, cls = 'ico'): HTMLElement {
  const s = h('span', { class: cls, 'aria-hidden': 'true' });
  s.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${ICONS[name]}"/></svg>`;
  return s;
}

/** Icona del tema (Material) se c'è, altrimenti l'icona a tratto `fallback`. */
function themedIcon(id: string | null, fallback: keyof typeof ICONS): HTMLElement {
  if (!id) return svgIcon(fallback, 'ticon');
  const img = h('img', { class: 'ticon', alt: '', draggable: 'false', 'data-icon': id });
  const src = iconData.get(id);
  if (src) img.src = src;
  else {
    iconWanted.add(id);
    requestIcons();
  }
  return img;
}

const fileIcon = (path: string): HTMLElement => {
  const T = themeNow();
  return themedIcon(T ? fileIconId(T, path) : null, 'file');
};
const folderIcon = (name: string, open: boolean): HTMLElement => {
  const T = themeNow();
  return themedIcon(T ? folderIconId(T, name.split('/').pop() ?? name, open) : null, 'folder');
};

// ---- menu a tendina proprio: i colori seguono il tema di Orca (il <select> nativo no)
interface DdOption {
  value: string;
  label: string;
  hint?: string;
}

let popover: { el: HTMLElement; anchor: HTMLElement } | null = null;

function closePopover(focusAnchor = false): void {
  if (!popover) return;
  const { el, anchor } = popover;
  popover = null;
  el.remove();
  document.removeEventListener('pointerdown', onOutside, true);
  window.removeEventListener('resize', onWinChange);
  if (focusAnchor) anchor.focus();
}
function onOutside(e: Event): void {
  if (popover && !popover.el.contains(e.target as Node) && !popover.anchor.contains(e.target as Node))
    closePopover();
}
const onWinChange = (): void => closePopover();

function dropdown(o: {
  label: string;
  value: string;
  options: DdOption[];
  onChange: (value: string) => void;
  search?: boolean;
  icon?: Node;
  cls?: string;
}): HTMLElement {
  const cur = o.options.find((x) => x.value === o.value);
  const b = h(
    'button',
    {
      type: 'button',
      class: 'dd ' + (o.cls ?? ''),
      title: o.label,
      'aria-label': o.label,
      'aria-haspopup': 'listbox',
      'data-dd': o.label,
    },
    o.icon,
    h('span', { class: 'dd-label' }, cur?.label ?? o.value),
    svgIcon('chevronDown', 'ico dd-chev'),
  );
  const open = () => (popover?.anchor === b ? closePopover() : openDropdown(b, o));
  b.addEventListener('click', open);
  b.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (popover?.anchor !== b) openDropdown(b, o);
    }
  });
  return b;
}

function openDropdown(
  anchor: HTMLElement,
  o: { label: string; value: string; options: DdOption[]; onChange: (v: string) => void; search?: boolean },
): void {
  closePopover();
  let shown = o.options;
  let active = Math.max(0, shown.findIndex((x) => x.value === o.value));
  const list = h('div', { class: 'pop-list', role: 'listbox', 'aria-label': o.label });
  const choose = (x: DdOption) => {
    closePopover(true);
    if (x.value !== o.value) o.onChange(x.value);
  };
  const draw = () => {
    list.replaceChildren(
      ...(shown.length
        ? shown.map((x, i) => {
            const item = h(
              'div',
              {
                class: 'pop-item' + (x.value === o.value ? ' sel' : '') + (i === active ? ' act' : ''),
                role: 'option',
                'aria-selected': x.value === o.value ? 'true' : 'false',
              },
              svgIcon('check', 'ico pop-check'),
              h('span', { class: 'pop-label' }, x.label),
              x.hint && h('span', { class: 'pop-hint' }, x.hint),
            );
            item.addEventListener('pointerdown', (e) => e.preventDefault());
            item.addEventListener('click', () => choose(x));
            item.addEventListener('pointermove', () => {
              if (active !== i) {
                active = i;
                for (const [j, el] of [...list.children].entries())
                  el.classList.toggle('act', j === i);
              }
            });
            return item;
          })
        : [h('div', { class: 'pop-empty' }, t('noMatch'))]),
    );
    (list.children[active] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
  };
  const input = o.search
    ? h('input', {
        type: 'search',
        class: 'pop-search',
        placeholder: t('filterList'),
        'aria-label': t('filterList'),
      })
    : null;
  input?.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    shown = q ? o.options.filter((x) => x.label.toLowerCase().includes(q)) : o.options;
    active = 0;
    draw();
  });
  const pop = h('div', { class: 'pop', tabindex: -1 }, input, list);
  pop.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!shown.length) return;
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length;
      draw();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (shown[active]) choose(shown[active]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePopover(true);
    } else if (e.key === 'Tab') closePopover();
  });
  document.body.append(pop);
  const r = anchor.getBoundingClientRect();
  const below = window.innerHeight - r.bottom - 8;
  const above = r.top - 8;
  const up = below < 180 && above > below;
  pop.style.minWidth = `${Math.max(r.width, 180)}px`;
  pop.style.maxHeight = `${Math.max(120, Math.min(360, up ? above : below))}px`;
  pop.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - pop.offsetWidth - 4))}px`;
  if (up) pop.style.bottom = `${window.innerHeight - r.top + 4}px`;
  else pop.style.top = `${r.bottom + 4}px`;
  popover = { el: pop, anchor };
  draw();
  document.addEventListener('pointerdown', onOutside, true);
  window.addEventListener('resize', onWinChange);
  (input ?? pop).focus();
}

// ---- elenco dei repo, raggruppati per cartella (`area/repo`)
interface RepoGroup {
  name: string;
  path: string;
  groups: Map<string, RepoGroup>;
  repos: RepoStatus[];
}

function groupRepos(repos: RepoStatus[]): RepoGroup {
  const root: RepoGroup = { name: '', path: '', groups: new Map(), repos: [] };
  for (const r of repos) {
    let g = root;
    for (const part of r.name.split('/').slice(0, -1)) {
      if (!g.groups.has(part))
        g.groups.set(part, {
          name: part,
          path: g.path ? `${g.path}/${part}` : part,
          groups: new Map(),
          repos: [],
        });
      g = g.groups.get(part)!;
    }
    g.repos.push(r);
  }
  return root;
}

const groupAll = (g: RepoGroup): RepoStatus[] => [
  ...g.repos,
  ...[...g.groups.values()].flatMap(groupAll),
];

const leaf = (name: string): string => name.slice(name.lastIndexOf('/') + 1);
const indent = (depth: number): string => `padding-left:${10 + depth * 14}px`;

function repoRow(r: RepoStatus, depth: number): HTMLElement {
  const state = repoState(r);
  return h(
    'div',
    {
      class: 'row-item repo-row',
      style: indent(depth),
      title: r.name,
      onclick: () => void select(r.path),
    },
    S.fetching.has(r.path)
      ? h('span', { class: 'spin', title: t('fetchRunning') })
      : h('span', { class: r.pending ? 'dot d-pending' : `dot d-${state}` }),
    h('span', { class: 'rname' }, leaf(r.name)),
    r.error
      ? h('span', { class: 'err-text trunc' }, t('errorPrefix', { msg: r.error.split('\n')[0] }))
      : h('span', { class: 'rbranch', title: r.detached ? t('detached') : r.branch }, r.detached ? t('detached') : r.branch),
    h('span', { class: 'rmeta' }, ...repoPills(r), !r.error && r.ahead + r.behind > 0 && h('span', { class: 'arrows', title: r.upstream ?? '' }, `↑${r.ahead} ↓${r.behind}`)),
  );
}

function groupRow(g: RepoGroup, depth: number, forceOpen: boolean): Node[] {
  const key = 'rg:' + g.path;
  const open = forceOpen || S.closed.has(key);
  const all = groupAll(g);
  const changed = all.filter((r) => dirtyCount(r) > 0 || r.conflicts > 0).length;
  const behind = all.filter((r) => r.behind > 0).length;
  const worst = all.reduce<RepoState>(
    (w, r) => (STATE_RANK[repoState(r)] > STATE_RANK[w] ? repoState(r) : w),
    'ok',
  );
  const row = h(
    'div',
    {
      class: 'row-item group-row' + (open ? ' open' : ''),
      style: indent(depth),
      'aria-expanded': open ? 'true' : 'false',
      onclick: () => {
        if (S.closed.has(key)) S.closed.delete(key);
        else S.closed.add(key);
        saveView();
        render();
      },
    },
    svgIcon('chevron', 'ico chev'),
    folderIcon(g.name, open),
    h('span', { class: 'rname' }, g.name),
    h(
      'span',
      { class: 'rmeta' },
      !open && worst !== 'ok' && h('span', { class: `dot d-${worst}` }),
      changed > 0 && pill(t('nChanged', { n: changed }), 'p-warn', t('groupChanges')),
      behind > 0 && pill(`↓${behind}`, 'p-info', t('sumBehind', { n: behind })),
      h('span', { class: 'cnt' }, String(all.length)),
    ),
  );
  return open ? [row, ...groupChildren(g, depth + 1, forceOpen)] : [row];
}

function groupChildren(g: RepoGroup, depth: number, forceOpen: boolean): Node[] {
  const groups = [...g.groups.values()].sort((a, b) => a.name.localeCompare(b.name));
  const repos = g.repos.slice().sort((a, b) => leaf(a.name).localeCompare(leaf(b.name)));
  return [
    ...groups.flatMap((x) => groupRow(x, depth, forceOpen)),
    ...repos.map((r) => repoRow(r, depth)),
  ];
}

function repoListing(): HTMLElement {
  const q = S.repoFilter.trim().toLowerCase();
  const shown = S.repos.filter(
    (r) => (!S.onlyDirty || dirtyCount(r) > 0 || r.conflicts > 0) && (!q || r.name.toLowerCase().includes(q)),
  );
  if (S.repos.length === 0) return h('div', { class: 'empty' }, t('noRepos'));
  if (shown.length === 0) return h('div', { class: 'empty' }, t('noRepoMatch'));
  // Con un filtro attivo le cartelle si aprono tutte: i risultati non restano nascosti.
  return h('div', { class: 'rows' }, ...groupChildren(groupRepos(shown), 0, !!q || S.onlyDirty));
}

/** Barra di riepilogo del gruppo: quanti repo, quanti da guardare. */
function viewSummary(): HTMLElement {
  const s = summarize(S.repos);
  const chips: HTMLElement[] = [];
  if (s.errors) chips.push(h('span', { class: 'chip c-danger' }, t('sumErrors', { n: s.errors })));
  if (s.conflicts) chips.push(h('span', { class: 'chip c-danger' }, t('sumConflicts', { n: s.conflicts })));
  if (s.dirty) chips.push(h('span', { class: 'chip c-warn' }, t('sumDirty', { n: s.dirty })));
  if (s.behind) chips.push(h('span', { class: 'chip c-info' }, t('sumBehind', { n: s.behind })));
  if (s.ahead) chips.push(h('span', { class: 'chip' }, t('sumAhead', { n: s.ahead })));
  if (s.branches > 1)
    chips.push(
      h(
        'span',
        {
          class: 'chip c-info',
          title: branchGroups(S.repos)
            .map((g) => `${g.detached ? t('detached') : g.branch}: ${g.repos.join(', ')}`)
            .join('\n'),
        },
        t('sumBranches', { n: s.branches }),
      ),
    );
  if (s.total > 0 && !s.errors && !s.conflicts && !s.dirty && !s.behind)
    chips.push(h('span', { class: 'chip c-ok' }, t('sumClean')));
  return h('div', { class: 'chips' }, ...chips);
}

function notes(): Child[] {
  return [
    S.failure && h('div', { class: 'note err' }, S.failure),
    ...S.saveConflicts.map((c) =>
      h(
        'div',
        {
          class: 'note warn',
          title: t('tipDismiss'),
          onclick: () => {
            S.saveConflicts = [];
            void req('file.dismissConflicts', {}).catch(() => undefined);
            render();
          },
        },
        t(c.reason === 'failed' ? 'saveFailed' : c.reason === 'stale' ? 'saveStale' : c.reason === 'kept' ? 'refreshKept' : c.reason === 'unrefreshed' ? 'refreshUnmade' : 'saveConflict', {
          file: `${c.repo.split(/[\\/]/).pop()}/${c.file}`,
          yours: c.yours,
        }),
        c.reason === 'stale' && c.yours !== c.copy && ` ${t('keptAt', { yours: c.yours })}`,
        ' ',
        c.reason !== 'kept' &&
        h(
          'button',
          {
            class: 'btn',
            title: t('tipRefreshCopy'),
            onclick: (e: Event) => {
              e.stopPropagation();
              void req('file.refreshCopy', { copy: c.copy })
                .then((r) => {
                  if (!r.ok) S.note = t('refreshCopyFailed');
                  render();
                })
                .catch(() => undefined);
            },
          },
          t('refreshCopy'),
        ),
      ),
    ),
    S.note &&
      h(
        'div',
        {
          class: 'note warn',
          title: t('tipDismiss'),
          onclick: () => {
            S.note = '';
            render();
          },
        },
        S.note,
      ),
  ];
}

function viewList(): HTMLElement {
  const listBox = h('div', { class: 'scroll', 'data-scroll': 'list' }, repoListing());
  const search = h('input', {
    type: 'search',
    class: 'filter',
    placeholder: t('filterRepos'),
    'aria-label': t('filterRepos'),
    oninput: (e: Event) => {
      S.repoFilter = (e.target as HTMLInputElement).value;
      listBox.replaceChildren(repoListing()); // solo la lista: il campo resta a fuoco
    },
  });
  search.value = S.repoFilter;
  const s = summarize(S.repos);
  return h(
    'div',
    { class: 'view' },
    h(
      'div',
      { class: 'bar' },
      h(
        'div',
        {
          class: 'bar-title',
          title: t('tipRootDir', { root: S.root, source: sourceLabel(S.source) }),
        },
        h('span', { class: 'title-main' }, groupName() || t('appName')),
        h('span', { class: 'title-sub' }, s.total === 1 ? t('sumRepos1') : t('sumRepos', { n: s.total })),
      ),
      iconBtn('filter', t('onlyDirty'), () => {
        S.onlyDirty = !S.onlyDirty;
        void orca.storage.set('onlyDirty', S.onlyDirty);
        render();
      }, S.onlyDirty),
      iconBtn('refresh', t('tipRefresh'), () => void refresh()),
      iconBtn('download', t('tipFetch', { group: groupName(), n: S.repos.length }), () => void fetchAll()),
    ),
    h('div', { class: 'pad' }, viewSummary(), search, ...notes()),
    listBox,
  );
}

// ---- vista di un repo
function viewFileActions(repo: RepoStatus, f: ChangedFile): HTMLElement {
  const box = h('div', { class: 'card' });
  box.append(
    h(
      'div',
      { class: 'card-head' },
      fileIcon(f.path),
      h('span', { class: 'trunc grow' }, f.path),
      iconBtn('expand', t('tipPreview'), () => showDiff(repo, f)),
      iconBtn('split', t('tipNativeDiff'), () => void openDiff(repo, f, 'native')),
      iconBtn('file', t('tipOpenFile'), () => void openFile(repo, f)),
    ),
  );
  if (f.group !== 'untracked') box.append(viewHistory(repo, f));
  return box;
}

function viewHistory(repo: RepoStatus, f: ChangedFile): HTMLElement {
  const H = S.hist;
  if (!H || H.file !== f.path)
    return h(
      'div',
      { class: 'card-row' },
      btn(t('tipHistory'), () => void loadHistory(repo.path, f.path), 'ghost'),
    );
  const box = h('div', { class: 'stack' });
  box.append(
    h(
      'div',
      { class: 'card-row' },
      h('span', { class: 'muted grow' }, t('historyOf', { file: leaf(f.path) })),
      iconBtn('close', t('tipCloseHistory'), () => {
        S.hist = null;
        render();
      }),
    ),
  );
  if (H.note) box.append(h('div', { class: 'muted' }, H.note));
  if (H.commits.length) {
    box.append(
      h(
        'div',
        { class: 'rows histlist' },
        ...H.commits.map((c) =>
          h(
            'div',
            {
              class: 'row-item commit-row' + (c.hash === H.sel ? ' cur' : ''),
              onclick: () => showCommitDiff(repo, c),
            },
            h('span', { class: 'rname' }, c.subject),
            h(
              'span',
              { class: 'rmeta' },
              `${c.hash} · ${c.author} · ${fmtDate(c.at)}` + (c.path !== f.path ? ` · ${c.path}` : ''),
            ),
          ),
        ),
      ),
    );
    if (H.truncated) box.append(h('div', { class: 'muted' }, t('first200')));
  }
  return box;
}

function viewChanges(repo: RepoStatus): HTMLElement {
  const root = h('div', { class: 'stack' });
  if (S.filesLoading && S.files.length === 0) root.append(h('div', { class: 'empty' }, t('loading')));
  else if (S.files.length === 0) root.append(h('div', { class: 'empty' }, t('noChanges')));
  else
    root.append(
      h('div', { class: 'toolbar' }, h('span', { class: 'muted grow' }, t('nFiles', { n: S.files.length })), fileViewToggle()),
    );
  for (const { group, title } of GROUPS) {
    const items = S.files.filter((f) => f.group === group);
    if (items.length === 0) continue;
    root.append(
      section(
        'g:' + group,
        t(title),
        fileList(
          items,
          `${repo.path}:${group}`,
          (f) => !!S.selFile && S.selFile.path === f.path && S.selFile.group === f.group,
          (f) => showDiff(repo, f),
        ),
        true,
        items.length,
      ),
    );
  }
  if (S.filesTotal > S.files.length)
    root.append(h('div', { class: 'muted' }, t('filesCapped', { n: S.files.length, total: S.filesTotal })));
  if (S.selFile) {
    const f = S.files.find((x) => x.path === S.selFile!.path && x.group === S.selFile!.group);
    if (f) root.append(viewFileActions(repo, f));
  }
  return root;
}

function branchItem(b: Branch): HTMLElement {
  const tg = S.target;
  const picked = !!tg && tg.name === b.name && tg.remote === b.remote;
  return h(
    'div',
    {
      class: 'row-item branch-row' + (b.current ? ' current' : '') + (picked ? ' cur' : ''),
      onclick: () => {
        S.target = b.current ? null : b;
        render();
      },
    },
    svgIcon(b.current ? 'check' : 'branch', 'ico ' + (b.current ? 'ok' : 'dim')),
    h('span', { class: 'rname' }, b.name),
    h('span', { class: 'rmeta' }, [b.track, b.at ? fmtDate(b.at) : ''].filter(Boolean).join(' · ')),
  );
}

function viewBranches(repo: RepoStatus): HTMLElement {
  const local = S.branches.filter((b) => !b.remote);
  const remote = S.branches.filter((b) => b.remote);
  const tg = S.target;
  return h(
    'div',
    { class: 'stack' },
    S.switchNote && h('div', { class: 'note ' + (S.switchNote.ok ? 'ok' : 'err') }, S.switchNote.message),
    tg &&
      h(
        'div',
        { class: 'card card-row' },
        h('span', { class: 'grow' }, t('switchTo', { name: tg.name })),
        btn('Switch', () => void doSwitch(repo, tg), 'primary'),
        btn(t('cancel'), () => {
          S.target = null;
          render();
        }),
      ),
    section('b:local', t('localBranches'), h('div', { class: 'rows' }, ...local.map(branchItem)), true, local.length),
    section('b:remote', t('remoteBranches'), h('div', { class: 'rows' }, ...remote.map(branchItem)), false, remote.length),
    h('div', { class: 'muted' }, t('remotesHint')),
  );
}

let dateFmt: { lang: string; f: Intl.DateTimeFormat } | null = null;
const fmtDate = (ms: number): string => {
  // Un solo formatter per lingua: costruirlo a ogni riga costa centinaia di ms su 5000 commit.
  if (!dateFmt || dateFmt.lang !== lang)
    dateFmt = {
      lang,
      f: new Intl.DateTimeFormat(dateLocale(lang), {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
    };
  return dateFmt.f.format(new Date(ms));
};

function refChip(r: GraphCommit['refs'][number]): HTMLElement {
  return h('span', { class: `ref ${r.kind}` + (r.current ? ' cur' : ''), title: r.name }, r.name);
}

function viewGraph(repo: RepoStatus): HTMLElement {
  const G = S.graph;
  const root = h('div', { class: 'gview' });
  if (!G) {
    root.append(h('div', { class: 'empty' }, t('loading')));
    return root;
  }
  const locals = S.branches.filter((b) => !b.remote);
  root.append(
    h(
      'div',
      { class: 'toolbar' },
      dropdown({
        label: t('tipBranchSel'),
        value: G.branch,
        options: [
          { value: '', label: t('allBranches') },
          ...locals.map((b) => ({ value: b.name, label: b.name, hint: b.current ? t('current') : undefined })),
        ],
        onChange: (v) => void loadGraph(repo.path, G.limit, v),
        search: locals.length > 8,
        icon: svgIcon('branch', 'ico dim'),
      }),
      h(
        'button',
        {
          type: 'button',
          class: 'toggle' + (S.graphRemotes ? ' on' : ''),
          'aria-pressed': S.graphRemotes ? 'true' : 'false',
          onclick: () => {
            S.graphRemotes = !S.graphRemotes;
            void orca.storage.set('graphRemotes', S.graphRemotes);
            void loadGraph(repo.path, G.limit);
          },
        },
        t('remotesLabel'),
      ),
      h('span', { class: 'grow' }),
      G.loading && h('span', { class: 'spin', title: t('loading') }),
    ),
  );
  if (G.note && !G.sel) root.append(h('div', { class: 'note warn' }, G.note));

  // Righe: opzionale "modifiche non committate" in testa, poi i commit.
  const dirty = dirtyCount(repo) > 0 && !G.branch && G.head !== null;
  const rows: { hash: string; parents: string[]; uncommitted?: boolean }[] = G.commits.map((c) => ({
    hash: c.hash,
    parents: c.parents,
  }));
  if (dirty) rows.unshift({ hash: UNCOMMITTED, parents: [G.head!], uncommitted: true });
  // Tutti gli hash: lo stesso numero di commit con la stessa cima può avere una storia diversa (rebase, amend).
  const key = `${G.commits.map((c) => c.hash).join(',')}|${G.head}|${dirty}`;
  if (G.layoutKey !== key || !G.layout) {
    G.layout = layoutGraph(rows, G.head);
    G.layoutKey = key;
    G.svg = renderGraphSvg(G.layout) as unknown as Node;
  }
  const gw = Math.min(G.layout.width, GRAPH_MAX_WIDTH);
  const svgBox = h(
    'div',
    { class: 'gsvg', style: `width:${gw}px;height:${G.layout.height}px` },
    G.svg ?? (renderGraphSvg(G.layout) as unknown as Node),
  );
  const line = (children: Child[], cls: string, onclick: () => void, title: string) =>
    h(
      'div',
      { class: 'grow-line ' + cls, style: `height:${GRAPH_ROW}px;padding-left:${gw + 8}px`, title, onclick },
      ...children,
    );
  const items: HTMLElement[] = [];
  if (dirty)
    items.push(
      line(
        [h('span', { class: 'gsub' }, t('uncommitted')), h('span', { class: 'gmeta' }, t('nFiles', { n: dirtyCount(repo) }))],
        'unc',
        () => {
          S.tab = 'changes';
          void orca.storage.set('tab', 'changes');
          render();
        },
        t('tipOpenChanges'),
      ),
    );
  for (const c of G.commits)
    items.push(
      line(
        [
          h('span', { class: 'gsub' }, c.subject),
          ...c.refs.map(refChip),
          h('span', { class: 'gmeta' }, c.author),
          h('span', { class: 'gmeta' }, fmtDate(c.at)),
          h('span', { class: 'gmeta mono' }, c.hash.slice(0, 7)),
        ],
        G.sel === c.hash ? 'cur' : '',
        () => void selectCommit(repo.path, c),
        `${c.hash.slice(0, 7)} · ${c.author} · ${fmtDate(c.at)}`,
      ),
    );
  const list = h(
    'div',
    {
      class: 'gscroll',
      'data-scroll': `graph:${repo.path}`,
      // Senza dettaglio la lista prende tutta l'altezza.
      style: `flex:${G.sel ? S.paneR : 1} 1 0`,
    },
    h('div', { class: 'ginner' }, svgBox, ...items),
    G.hasMore &&
      h(
        'div',
        { class: 'more' },
        btn(t('loadMore', { n: GRAPH_PAGE }), () => void loadGraph(repo.path, G.limit + GRAPH_PAGE), 'ghost'),
      ),
  );
  root.append(list);
  if (G.sel) {
    const detail = h(
      'div',
      { class: 'gdetail', 'data-scroll': `gdetail:${repo.path}`, style: `flex:${1 - S.paneR} 1 0` },
      viewCommitDetail(repo, G),
    );
    root.append(splitter(list, detail), detail);
  }
  return root;
}

function setFileView(v: 'flat' | 'tree'): void {
  S.fileView = v;
  void orca.storage.set('fileView', v);
  render();
}

interface TreeNode<T> {
  name: string;
  dirs: Map<string, TreeNode<T>>;
  files: T[];
  /** Hidden by .gitignore: shown greyed. */
  ignored?: boolean;
  /** An ignored folder whose files are not listed yet: its path, loaded when opened. */
  pending?: string;
  /** A folder git reports as ignored as a whole: path compaction stops here (stable open state). */
  ignoredRoot?: boolean;
}

/** `ignoredDirs`: folders ignored as a whole; `dirFiles`: the files of those already opened. */
function buildTree<T extends FileEntry>(
  files: T[],
  ignoredDirs: string[] = [],
  dirFiles?: Map<string, T[]>,
): TreeNode<T> {
  const root: TreeNode<T> = { name: '', dirs: new Map(), files: [] };
  const nodeAt = (parts: string[]): TreeNode<T> => {
    let node = root;
    for (const part of parts) {
      if (!node.dirs.has(part)) node.dirs.set(part, { name: part, dirs: new Map(), files: [] });
      node = node.dirs.get(part)!;
    }
    return node;
  };
  const add = (f: T) => nodeAt(f.path.split('/').slice(0, -1)).files.push(f);
  files.forEach(add);
  for (const dir of ignoredDirs) {
    const node = nodeAt(dir.split('/'));
    node.ignored = true;
    node.ignoredRoot = true;
    const loaded = dirFiles?.get(dir);
    if (loaded) loaded.forEach(add);
    else node.pending = dir;
  }
  // Everything below an ignored folder is ignored too.
  const mark = (n: TreeNode<T>, ign: boolean) => {
    if (ign) n.ignored = true;
    for (const d of n.dirs.values()) mark(d, !!n.ignored);
  };
  mark(root, false);
  return root;
}

const countFiles = <T>(n: TreeNode<T>): number =>
  n.files.length + [...n.dirs.values()].reduce((s, d) => s + countFiles(d), 0);

/** Cartella di un albero: catene di cartelle con un solo figlio fuse (`src/a/b`). */
function mergedDir<T>(d: TreeNode<T>): { node: TreeNode<T>; name: string } {
  let node = d;
  let name = d.name;
  while (!node.ignoredRoot && node.files.length === 0 && node.dirs.size === 1) {
    node = [...node.dirs.values()][0];
    name += '/' + node.name;
  }
  return { node, name };
}

/**
 * Albero di file: cartelle con l'icona del tema, poi i file. `lazy`: le cartelle partono chiuse e
 * si riempiono solo quando si aprono (Files, migliaia di file); altrimenti partono aperte.
 */
function treeNodes<T extends FileEntry>(
  node: TreeNode<T>,
  scope: string,
  row: (f: T, depth: number) => HTMLElement,
  lazy: boolean,
  depth = 0,
  prefix = '',
  /** An unlisted ignored folder is shown open: load it (`retry`: opened by the user). Returns the text to show. */
  onPending?: (dir: string, retry: boolean) => string,
  /** Status letter of a folder (`src/a/`) with changes inside: coloured with a dot, like VS Code. */
  dirCode?: (path: string) => string | undefined,
): Node[] {
  const out: Node[] = [];
  for (const d of [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const { node: cur, name } = mergedDir(d);
    const path = `${prefix}${name}/`;
    const key = `${lazy ? 'f' : 't'}:${scope}:${path}`;
    // In `S.closed` = invertito rispetto al default (chiuso se lazy, aperto altrimenti).
    const open = lazy ? S.closed.has(key) : !S.closed.has(key);
    const body = h('div', { class: 'tree-body' });
    const fill = (retry = false) => {
      if (cur.pending) {
        const text = onPending?.(cur.pending, retry) ?? t('loading');
        body.replaceChildren(h('div', { class: 'muted', style: indent(depth + 1) }, text));
        return;
      }
      if (!body.hasChildNodes())
        body.append(...treeNodes(cur, scope, row, lazy, depth + 1, path, onPending, dirCode));
    };
    if (open) fill();
    let icon = folderIcon(name, open);
    const code = cur.ignored ? undefined : dirCode?.(path);
    const cls = code ? stClass(code) : '';
    const summary = h(
      'summary',
      { class: 'row-item dir-row' + (cur.ignored ? ' ign' : ''), style: indent(depth) },
      svgIcon('chevron', 'ico chev'),
      icon,
      h('span', { class: `rname ${cls}` }, name),
      h('span', { class: 'cnt' }, cur.pending ? '' : String(countFiles(cur))),
      code && h('span', { class: `code dot ${cls}`, title: t('dirChanged') }, '●'),
    );
    const det = h('details', { open }, summary, body);
    // A <details> created open also fires `toggle`: only a real closed-to-open change is a reopen.
    let wasOpen = open;
    det.addEventListener('toggle', () => {
      const reopened = det.open && !wasOpen;
      wasOpen = det.open;
      if (det.open) fill(reopened);
      if (det.open === lazy) S.closed.add(key);
      else S.closed.delete(key);
      const next = folderIcon(name, det.open);
      icon.replaceWith(next);
      icon = next;
      saveView();
    });
    out.push(det);
  }
  out.push(...node.files.map((f) => row(f, depth)));
  return out;
}

const statNum = (n: number | null, cls: string, sign: string): Child =>
  n !== null && n > 0 && h('span', { class: cls }, `${sign}${n}`);

/** Riga di un file: icona del tema, nome (colorato per stato), cartella (solo in lista piatta), righe +/-, lettera di stato. */
function fileRow(f: FileEntry, depth: number, flat: boolean, selected: boolean, onclick: () => void): HTMLElement {
  const i = f.path.lastIndexOf('/');
  const dir = flat && i >= 0 ? f.path.slice(0, i) : '';
  const cls = f.code ? stClass(f.code) : '';
  return h(
    'div',
    {
      class: 'row-item file-row' + (selected ? ' cur' : '') + (f.ignored ? ' ign' : ''),
      style: `padding-left:${(flat ? 10 : 30) + depth * 14}px`,
      title: f.path + (f.origPath ? ` ← ${f.origPath}` : ''),
      onclick,
    },
    fileIcon(f.path),
    h('span', { class: `rname ${cls}` }, f.path.slice(i + 1)),
    (dir || f.origPath) && h('span', { class: 'rdir' }, dir + (f.origPath ? ` ← ${f.origPath}` : '')),
    h(
      'span',
      { class: 'rmeta' },
      statNum(f.added, 'add', '+'),
      statNum(f.deleted, 'del', '-'),
      f.code && h('span', { class: `code ${cls}`, title: STATUS_KEY[f.code] ? t(STATUS_KEY[f.code]) : f.code }, f.code),
    ),
  );
}

const stClass = (code: string): string => `st-${code === '?' ? 'q' : code}`;

const STATUS_KEY: Record<string, Key> = {
  M: 'stM',
  A: 'stA',
  D: 'stD',
  R: 'stR',
  C: 'stC',
  T: 'stT',
  U: 'stU',
  '?': 'stQ',
};

/** Elenco di file in lista piatta o ad albero, secondo `S.fileView`. */
function fileList<T extends FileEntry>(
  files: T[],
  scope: string,
  isSelected: (f: T) => boolean,
  onSelect: (f: T) => void,
): HTMLElement {
  const flat = S.fileView === 'flat';
  const row = (f: T, depth: number) => fileRow(f, depth, flat, isSelected(f), () => onSelect(f));
  return h(
    'div',
    { class: 'rows' },
    ...(flat ? files.map((f) => row(f, 0)) : treeNodes(buildTree(files), scope, row, false)),
  );
}

function fileViewToggle(): HTMLElement {
  return h(
    'span',
    { class: 'seg' },
    iconBtn('list', t('tipFlat'), () => setFileView('flat'), S.fileView === 'flat'),
    iconBtn('tree', t('tipTree'), () => setFileView('tree'), S.fileView === 'tree'),
  );
}

function viewCommitDetail(repo: RepoStatus, G: GraphState): HTMLElement {
  const c = G.commits.find((x) => x.hash === G.sel);
  const box = h('div', { class: 'stack' });
  if (!c) return box;
  box.append(
    h(
      'div',
      { class: 'card-row' },
      h('span', { class: 'mono strong' }, c.hash.slice(0, 10)),
      h('span', { class: 'muted grow trunc' }, `${c.author} · ${fmtDate(c.at)}`),
      iconBtn('close', t('tipCloseDetail'), () => {
        G.sel = null;
        G.detail = null;
        G.fileSel = null;
        render();
      }),
    ),
  );
  if (c.refs.length) box.append(h('div', { class: 'row wrap' }, ...c.refs.map(refChip)));
  if (G.note) box.append(h('div', { class: 'muted' }, G.note));
  if (G.detail) {
    // Messaggio compresso: la prima riga è l'intestazione, il resto si apre a richiesta.
    const [first, ...rest] = G.detail.body.split('\n');
    box.append(
      rest.some((l) => l.trim())
        ? section('cmsg', first, h('pre', { class: 'cmsg' }, rest.join('\n').trim()), false)
        : h('div', { class: 'cmsg-one' }, first),
    );
    const files = G.detail.files;
    box.append(
      h('div', { class: 'toolbar' }, h('span', { class: 'muted grow' }, t('nFiles', { n: files.length })), fileViewToggle()),
      fileList(files, `c:${G.sel}`, (f) => G.fileSel === f, (f) => showGraphFile(repo, f)),
    );
  }
  return box;
}

/** Divisore trascinabile: sposta la quota di altezza tra lista e dettaglio (somma costante); salva al rilascio. */
function splitter(list: HTMLElement, detail: HTMLElement): HTMLElement {
  const bar = h('div', {
    class: 'vsplit',
    title: t('tipSplitter'),
    role: 'separator',
    'aria-orientation': 'horizontal',
    tabindex: 0,
  });
  bar.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
    ev.preventDefault();
    const step = ev.key === 'ArrowUp' ? -0.05 : 0.05;
    S.paneR = Math.min(0.9, Math.max(0.1, S.paneR + step));
    list.style.flex = `${S.paneR} 1 0`;
    detail.style.flex = `${1 - S.paneR} 1 0`;
    void orca.storage.set('paneR', S.paneR);
  });
  bar.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    bar.setPointerCapture(ev.pointerId);
    const y0 = ev.clientY;
    const l0 = list.offsetHeight;
    const total = l0 + detail.offsetHeight;
    if (total <= 2 * MIN_PANE) return;
    const move = (e: PointerEvent) => {
      const l = Math.max(MIN_PANE, Math.min(l0 + e.clientY - y0, total - MIN_PANE));
      S.paneR = l / total;
      list.style.flex = `${S.paneR} 1 0`;
      detail.style.flex = `${1 - S.paneR} 1 0`;
    };
    const end = () => {
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', end);
      bar.removeEventListener('pointercancel', end);
      void orca.storage.set('paneR', S.paneR);
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', end);
    bar.addEventListener('pointercancel', end);
  });
  return bar;
}

/** Rows shown at most in a flat list or a filter result: the panel stays fast on big repos. */
const MAX_FLAT = 500;

function filesListing(repo: RepoStatus, T: NonNullable<typeof S.tree>): HTMLElement {
  // Changed files and their folders are coloured with a status letter, like VS Code's explorer.
  const deco = decorations(S.selected === repo.path ? S.files : []);
  const row = (f: FileEntry, depth: number, flat: boolean) =>
    fileRow(
      f.ignored ? f : { ...f, code: deco.files.get(f.path) ?? '' },
      depth,
      flat,
      f.path === T.sel,
      () => void viewFile(repo, f.path),
    );
  const q = S.treeFilter.trim().toLowerCase();
  const all = [...T.files, ...[...T.dirFiles.values()].flat()];
  const flat = q ? all.filter((f) => f.path.toLowerCase().includes(q)) : all;
  if (q || S.fileView === 'flat') {
    // Ignored folders not opened yet are not listed: say so, and offer to open them here.
    const unlisted = T.ignoredDirs.filter((d) => !T.dirFiles.has(d));
    const unlistedNote =
      unlisted.length > 0 &&
      h(
        'div',
        { class: 'muted ign-note' },
        t('ignoredUnlisted', { n: unlisted.length }),
        ' ',
        h(
          'button',
          {
            class: 'btn',
            onclick: () => void loadIgnoredDirs(T, unlisted),
          },
          t('ignoredList'),
        ),
      );
    if (flat.length === 0)
      return h('div', { class: 'stack' }, h('div', { class: 'empty' }, t(q ? 'noFileMatch' : 'noFiles')), unlistedNote);
    const shown = flat.slice(0, MAX_FLAT);
    return h(
      'div',
      { class: 'stack' },
      unlistedNote,
      shown.length < flat.length &&
        h('div', { class: 'muted' }, t('flatCapped', { n: shown.length, total: flat.length })),
      h('div', { class: 'rows' }, ...shown.map((f) => row(f, 0, true))),
    );
  }
  if (T.files.length === 0 && T.ignoredDirs.length === 0) return h('div', { class: 'empty' }, t('noFiles'));
  return h(
    'div',
    { class: 'rows' },
    ...treeNodes(
      buildTree(T.files, T.ignoredDirs, T.dirFiles),
      repo.path,
      (f, d) => row(f, d, false),
      true,
      0,
      '',
      (dir, retry) => {
        // A failed folder is tried again only when the user opens it, never on each render.
        if (T.dirFailed.has(dir) && !retry) return t('ignoredFailed');
        void loadIgnoredDirs(T, [dir]);
        return t('loading');
      },
      (path) => deco.dirs.get(path),
    ),
  );
}

function viewFiles(repo: RepoStatus): HTMLElement {
  const T = S.tree;
  const root = h('div', { class: 'stack' });
  if (!T || T.path !== repo.path) {
    root.append(h('div', { class: 'empty' }, t('loading')));
    return root;
  }
  const listBox = h('div', {});
  const fill = () =>
    listBox.replaceChildren(
      T.loading && !T.files.length ? h('div', { class: 'empty' }, t('loading')) : filesListing(repo, T),
    );
  const box = h('input', {
    type: 'search',
    class: 'filter grow',
    placeholder: t('filterFiles'),
    'aria-label': t('filterFiles'),
    oninput: (e: Event) => {
      S.treeFilter = (e.target as HTMLInputElement).value;
      fill(); // solo la lista: un render completo toglierebbe il cursore
    },
  });
  box.value = S.treeFilter;
  root.append(h('div', { class: 'toolbar' }, box, fileViewToggle()));
  if (T.note) root.append(h('div', { class: 'note warn' }, T.note));
  fill();
  root.append(listBox);
  const tracked = T.files.filter((f) => !f.ignored).length;
  if (T.total > tracked) root.append(h('div', { class: 'muted' }, t('treeCapped', { n: tracked, total: T.total })));
  root.append(h('div', { class: 'muted hint' }, t('filesNote')));
  return root;
}

function hitRow(repo: RepoStatus, hit: SearchHit): HTMLElement {
  // Leading spaces dropped from the view; spans (from git) shift with them.
  const lead = hit.text.length - hit.text.trimStart().length;
  const shown = hit.text.slice(lead);
  const parts: Child[] = [hit.cut || lead > 40 ? '… ' : ''];
  let k = 0;
  for (const [a0, b0] of hit.spans) {
    const a = Math.max(k, a0 - lead);
    const b = Math.min(shown.length, b0 - lead);
    if (b <= a) continue;
    parts.push(shown.slice(k, a), h('mark', {}, shown.slice(a, b)));
    k = b;
  }
  parts.push(shown.slice(k));
  const id = `${hit.path}:${hit.line}`;
  return h(
    'div',
    {
      class: 'row-item hit-row' + (S.search?.sel === id ? ' cur' : ''),
      title: `${hit.path}:${hit.line}`,
      onclick: () => void openHit(repo, hit),
    },
    h('span', { class: 'hit-ln' }, String(hit.line)),
    h('span', { class: 'hit-text' }, ...parts),
  );
}

function viewSearch(repo: RepoStatus): HTMLElement {
  const R = S.search?.path === repo.path ? S.search : null;
  const input = h('input', {
    type: 'search',
    class: 'filter grow',
    placeholder: t('searchRepo'),
    'aria-label': t('searchRepo'),
    oninput: (e: Event) => {
      S.searchQuery = (e.target as HTMLInputElement).value;
      scheduleSearch(repo.path);
    },
    onkeydown: (e: KeyboardEvent) => {
      if (e.key === 'Enter') void runSearch(repo.path, true);
    },
  });
  input.value = S.searchQuery;
  const opt = (k: keyof typeof S.searchOpts, label: string, tip: string, cls: string) =>
    h(
      'button',
      {
        type: 'button',
        class: `opt ${cls}` + (S.searchOpts[k] ? ' on' : ''),
        title: tip,
        'aria-label': tip,
        'aria-pressed': S.searchOpts[k] ? 'true' : 'false',
        onclick: () => {
          S.searchOpts = { ...S.searchOpts, [k]: !S.searchOpts[k] };
          void orca.storage.set('searchOpts', S.searchOpts);
          void runSearch(repo.path, true);
        },
      },
      label,
    );
  const root = h(
    'div',
    { class: 'stack' },
    h(
      'div',
      { class: 'toolbar' },
      input,
      opt('matchCase', 'Aa', t('optCase'), ''),
      opt('word', 'ab', t('optWord'), 'opt-word'),
      opt('regex', '.*', t('optRegex'), ''),
    ),
  );
  if (!S.searchQuery.trim()) {
    root.append(h('div', { class: 'empty' }, t('searchHint')));
    return root;
  }
  if (!R) {
    root.append(h('div', { class: 'empty' }, t('loading')));
    return root;
  }
  if (R.error) root.append(h('div', { class: 'note err' }, R.error));
  const byFile = new Map<string, SearchHit[]>();
  for (const hit of R.hits) {
    const list = byFile.get(hit.path);
    if (list) list.push(hit);
    else byFile.set(hit.path, [hit]);
  }
  root.append(
    h(
      'div',
      { class: 'toolbar' },
      h(
        'span',
        { class: 'muted grow' },
        R.loading && !R.hits.length
          ? t('searching')
          : R.hits.length
            ? t('searchResults', { n: R.hits.length, f: byFile.size })
            : R.error
              ? ''
              : t('searchNone'),
      ),
      R.loading && h('span', { class: 'spin', title: t('searching') }),
    ),
  );
  if (R.truncated) root.append(h('div', { class: 'muted' }, t('searchTruncated', { n: R.hits.length })));
  if (R.capped.size)
    root.append(h('div', { class: 'muted' }, t('searchCapped', { n: R.capped.size, max: R.perFileLimit })));
  const rows = h('div', { class: 'rows' });
  for (const [path, hits] of byFile) {
    const key = `s:${repo.path}:${path}`;
    const i = path.lastIndexOf('/');
    const det = h(
      'details',
      { open: !S.closed.has(key) },
      h(
        'summary',
        { class: 'row-item dir-row', title: path },
        svgIcon('chevron', 'ico chev'),
        fileIcon(path),
        h('span', { class: 'rname' }, path.slice(i + 1)),
        i >= 0 && h('span', { class: 'rdir' }, path.slice(0, i)),
        h(
          'span',
          { class: 'cnt', title: R.capped.has(path) ? t('searchCappedFile', { max: R.perFileLimit }) : '' },
          R.capped.has(path) ? `${hits.length}+` : String(hits.length),
        ),
      ),
      h('div', { class: 'tree-body' }, ...hits.map((hit) => hitRow(repo, hit))),
    );
    det.addEventListener('toggle', () => {
      if (det.open) S.closed.delete(key);
      else S.closed.add(key);
    });
    rows.append(det);
  }
  root.append(rows);
  return root;
}

function viewRepo(repo: RepoStatus): HTMLElement {
  const tabs: [Tab, string, number | null][] = [
    ['files', t('tabFiles'), null],
    ['changes', t('tabChanges'), S.files.length || null],
    ['search', t('tabSearch'), null],
    ['branches', t('tabBranches'), null],
    ['graph', t('tabGraph'), null],
  ];
  const state = repoState(repo);
  const body =
    S.tab === 'graph'
      ? h('div', { class: 'tabbody fixed' }, viewGraph(repo))
      : h(
          'div',
          { class: 'tabbody', 'data-scroll': `tab:${S.tab}:${repo.path}` },
          S.tab === 'changes'
            ? viewChanges(repo)
            : S.tab === 'files'
              ? viewFiles(repo)
              : S.tab === 'search'
                ? viewSearch(repo)
                : viewBranches(repo),
        );
  return h(
    'div',
    { class: 'view' },
    h(
      'div',
      { class: 'bar' },
      iconBtn('back', t('tipBack'), () => {
        resetDetail(null);
        saveView();
        render();
      }),
      dropdown({
        label: t('switchRepo'),
        value: repo.path,
        options: S.repos
          .slice()
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((r) => ({ value: r.path, label: r.name, hint: dirtyCount(r) ? `${dirtyCount(r)} M` : undefined })),
        onChange: (p) => void select(p),
        search: true,
        icon: h('span', { class: `dot d-${state}` }),
        cls: 'dd-repo grow',
      }),
      iconBtn('external', t('tipOpenWorkspace'), () => void openRepo(repo)),
    ),
    h(
      'div',
      { class: 'meta' },
      svgIcon('branch', 'ico dim'),
      h('span', { class: 'mono trunc', title: repo.branch }, repo.detached ? t('detached') : repo.branch),
      repo.ahead + repo.behind > 0 && h('span', { class: 'arrows', title: repo.upstream ?? '' }, `↑${repo.ahead} ↓${repo.behind}`),
      !repo.upstream && !repo.detached && h('span', { class: 'muted' }, t('noUpstream')),
      ...repoPills(repo),
      repo.stash > 0 && h('span', { class: 'muted' }, `stash ${repo.stash}`),
      h('span', { class: 'grow' }),
      repo.lastCommitAt !== null &&
        h('span', { class: 'muted trunc last', title: repo.lastCommitSubject }, fmtDate(repo.lastCommitAt)),
    ),
    h(
      'div',
      { class: 'tabs', role: 'tablist' },
      ...tabs.map(([id, label, n]) =>
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': S.tab === id ? 'true' : 'false',
            class: 'tab' + (S.tab === id ? ' on' : ''),
            onclick: () => {
              S.tab = id;
              void orca.storage.set('tab', id);
              if (id === 'graph' && !S.graph) void loadGraph(repo.path);
              if (id === 'branches' || id === 'graph') void loadBranches(repo.path);
              if (id === 'files') void loadTree(repo.path); // never reuse a stale tree
              if (id === 'search' && S.search?.path !== repo.path) void runSearch(repo.path);
              render();
            },
          },
          label,
          n !== null && h('span', { class: 'tab-n' }, String(n)),
        ),
      ),
    ),
    ...notes().map((n) => n && h('div', { class: 'pad' }, n)),
    body,
  );
}

const app = h('div', { id: 'app' });
document.body.append(app);

const probe = h('div', { style: 'display:none' });
document.body.append(probe);

/** Dice al frame se il tema è scuro o chiaro (scrollbar, select e checkbox di sistema): dedotto dalla luminanza dello sfondo. */
function applyColorScheme(): void {
  const cls = document.documentElement.classList;
  let theme: 'dark' | 'light' | null = cls.contains('light') ? 'light' : cls.contains('dark') ? 'dark' : null;
  if (!theme) {
    probe.style.background = 'var(--orca-background)'; // il body usa color-mix: il valore calcolato non è un semplice rgb()
    const m = /rgba?\((\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(getComputedStyle(probe).backgroundColor);
    if (!m) return;
    const lum = (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
    theme = lum < 0.5 ? 'dark' : 'light';
  }
  const root = document.documentElement;
  if (root.dataset.theme === theme) return; // evita di riattivare l'osservatore sotto
  root.style.colorScheme = theme;
  root.dataset.theme = theme;
  // Le icone hanno varianti chiare: al cambio di tema si ridisegna con quelle giuste.
  if (iconThemes) queueMicrotask(render);
}
// Orca cambia le variabili del tema sul frame già aperto: si rilegge senza aspettare un render.
new MutationObserver(applyColorScheme).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['style', 'class'],
});

/** Scroll di ogni area scorrevole (`data-scroll`), conservato tra un render e l'altro e tra riaperture. */
const scrollMemo = new Map<string, number>();
app.addEventListener(
  'scroll',
  (e) => {
    const el = e.target as HTMLElement;
    const key = el?.dataset?.scroll;
    if (key) {
      scrollMemo.set(key, el.scrollTop);
      if (key === 'list') saveView();
    }
  },
  true,
);

function render(): void {
  hideTip();
  // Il campo di filtro viene ricreato: se aveva il fuoco glielo si ridà (la digitazione non si ferma).
  const focused = document.activeElement as HTMLElement | null;
  const refocus = focused?.matches?.('input.filter') ? (focused.getAttribute('aria-label') ?? '') : null;
  applyColorScheme();
  const repo = selectedRepo();
  app.replaceChildren(repo ? viewRepo(repo) : viewList());
  // Un menu aperto resta aperto (un refresh in background non deve chiuderlo mentre si scrive):
  // si aggancia al pulsante ricreato con la stessa chiave, oppure si chiude se non c'è più.
  if (popover) {
    const key = popover.anchor.dataset.dd;
    const next = key
      ? [...app.querySelectorAll<HTMLElement>('[data-dd]')].find((b) => b.dataset.dd === key)
      : undefined;
    if (next) popover.anchor = next;
    else closePopover();
  }
  for (const el of app.querySelectorAll<HTMLElement>('[data-scroll]')) {
    const v = scrollMemo.get(el.dataset.scroll!);
    if (v) el.scrollTop = v;
  }
  if (refocus !== null) {
    const box = [...app.querySelectorAll<HTMLInputElement>('input.filter')].find(
      (b) => (b.getAttribute('aria-label') ?? '') === refocus,
    );
    if (box) {
      box.focus({ preventScroll: true });
      box.setSelectionRange(box.value.length, box.value.length);
    }
  }
}

// Tooltip proprio: il `title` nativo non compare nel pannello di Orca. Delega su qualunque [title].
const tip = h('div', { class: 'tip' });
document.body.append(tip);
let tipTimer: number | undefined;
function hideTip(): void {
  clearTimeout(tipTimer);
  tip.style.display = 'none';
}
document.addEventListener('mouseover', (e) => {
  const el = (e.target as Element).closest?.('[title],[data-tip]') as HTMLElement | null;
  hideTip();
  if (!el) return;
  const text = el.getAttribute('title');
  if (text) {
    el.dataset.tip = text;
    el.removeAttribute('title');
  } // evita il doppio tooltip nativo
  if (!el.dataset.tip) return;
  tipTimer = window.setTimeout(() => {
    tip.textContent = el.dataset.tip ?? '';
    tip.style.display = 'block';
    const r = el.getBoundingClientRect();
    const w = tip.offsetWidth;
    tip.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - w - 4))}px`;
    tip.style.top = `${r.bottom + 6 + tip.offsetHeight > window.innerHeight ? Math.max(4, r.top - 6 - tip.offsetHeight) : r.bottom + 6}px`;
  }, 350);
});
document.addEventListener('mouseout', hideTip);
document.addEventListener('pointerdown', hideTip);

const STYLE = `
:root { --c-warn:#e2c08d; --c-danger:#f0705f; --c-info:#6cb6ff; --c-ok:#73c991; --c-purple:#b392f0; --c-conflict:#ff9f43;
  --fg: var(--orca-foreground, #ccc); --bg: var(--orca-background, #1e1e1e);
  --line: var(--orca-border, color-mix(in srgb, var(--fg) 16%, transparent));
  --hover: color-mix(in srgb, var(--fg) 7%, transparent);
  --sel: var(--orca-accent, color-mix(in srgb, var(--fg) 14%, transparent));
  --sel-fg: var(--orca-accent-foreground, var(--fg));
  --dim: var(--orca-muted-foreground, color-mix(in srgb, var(--fg) 62%, transparent));
  --pop: var(--orca-popover, var(--bg)); --pop-fg: var(--orca-popover-foreground, var(--fg));
  --primary: var(--orca-primary, #2f6feb); --primary-fg: var(--orca-primary-foreground, #fff);
  --ring: var(--orca-ring, var(--c-info)); --radius: var(--orca-radius, 6px); --input: var(--orca-input, var(--line)) }
:root[data-theme='light'] { --c-conflict:#b45309; --c-warn:#8a5a00; --c-danger:#b42318; --c-info:#0b5cad; --c-ok:#1a7f37; --c-purple:#6f42c1 }
* { box-sizing:border-box }
html, body { height:100% }
body { margin:0; height:100vh; display:flex; flex-direction:column; overflow:hidden;
  font:13px/1.4 var(--orca-font-sans, system-ui, sans-serif); color:var(--fg); background:var(--bg) }
.mono, .code, .arrows, .pill, .rbranch { font-family:var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace) }
#app { flex:1; min-height:0; display:flex; flex-direction:column }
.view { flex:1; min-height:0; display:flex; flex-direction:column }
.scroll, .tabbody { flex:1; min-height:0; overflow:auto; scrollbar-gutter:stable }
.tabbody { padding:8px 10px 12px } .tabbody.fixed { overflow:hidden; display:flex; flex-direction:column; padding:8px 10px }
.pad { display:flex; flex-direction:column; gap:8px; padding:0 10px 8px }
.stack { display:flex; flex-direction:column; gap:8px }
.row { display:flex; gap:6px; align-items:center } .row.wrap { flex-wrap:wrap }
.grow { flex:1 1 auto; min-width:0 }
.muted { color:var(--dim); font-size:12px } .dim { color:var(--dim) } .ok { color:var(--c-ok) } .strong { font-weight:600 }
.hint { font-size:11.5px; opacity:.8 }
.trunc { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0 }
.empty { color:var(--dim); font-size:12px; padding:18px 4px; text-align:center }
[role='button']:focus-visible, button:focus-visible, .vsplit:focus-visible, summary:focus-visible { outline:1px solid var(--ring); outline-offset:-1px }
/* barre */
.bar { display:flex; align-items:center; gap:4px; padding:8px 8px 8px 10px; min-height:44px; border-bottom:1px solid var(--line) }
.bar-title { flex:1; min-width:0; display:flex; align-items:baseline; gap:8px }
.title-main { font-weight:600; font-size:13.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.title-sub { color:var(--dim); font-size:12px; white-space:nowrap }
.list-tools { padding-top:8px }
.bar + .pad { padding-top:8px }
.meta { display:flex; align-items:center; gap:6px; padding:6px 10px; font-size:12px; border-bottom:1px solid var(--line); min-width:0 }
.meta .last { max-width:45% }
.toolbar { display:flex; align-items:center; gap:6px; min-height:26px }
/* pulsanti */
.btn { font:inherit; font-size:12px; padding:3px 10px; border-radius:var(--radius); cursor:pointer; color:inherit; background:transparent; border:1px solid var(--line); white-space:nowrap }
.btn:hover { background:var(--hover) } .btn.primary { background:var(--primary); border-color:var(--primary); color:var(--primary-fg) }
.btn.ghost { border-color:transparent; color:var(--dim) } .btn.ghost:hover { color:var(--fg) }
.ico-btn { display:inline-flex; align-items:center; justify-content:center; width:26px; height:26px; padding:0; border-color:transparent; color:var(--dim); flex:none }
.ico-btn:hover { color:var(--fg) } .ico-btn svg { display:block }
.ico-btn.primary { background:var(--sel); border-color:transparent; color:var(--sel-fg) }
.seg { display:inline-flex; gap:2px }
.toggle { font:inherit; font-size:12px; padding:2px 10px; border-radius:999px; border:1px solid var(--line); background:transparent; color:var(--dim); cursor:pointer }
.toggle.on { background:var(--sel); color:var(--sel-fg); border-color:transparent }
.ico { display:inline-flex; flex:none } .ico svg { display:block }
.ticon { width:16px; height:16px; flex:none; display:inline-flex; align-items:center; justify-content:center; color:var(--dim) }
img.ticon { object-fit:contain }
/* campi */
.filter, .pop-search { font:inherit; font-size:12px; padding:5px 9px; border-radius:var(--radius); color:inherit; background:color-mix(in srgb, var(--fg) 4%, transparent); border:1px solid var(--input); min-width:0; width:100% }
.toolbar .filter { width:auto }
.filter:focus, .pop-search:focus { outline:1px solid var(--ring); outline-offset:-1px }
/* menu a tendina */
.dd { font:inherit; font-size:12px; display:inline-flex; align-items:center; gap:6px; min-width:0; max-width:100%; padding:4px 8px; border-radius:var(--radius); cursor:pointer;
  color:inherit; background:transparent; border:1px solid var(--line) }
.dd:hover { background:var(--hover) } .dd-label { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; text-align:left }
.dd-chev { color:var(--dim) } .dd-repo { border-color:transparent; font-size:13px; font-weight:600; padding:4px 6px }
.pop { position:fixed; z-index:1001; display:flex; flex-direction:column; max-width:min(420px, calc(100vw - 8px)); overflow:hidden;
  background:var(--pop); color:var(--pop-fg); border:1px solid var(--line); border-radius:var(--radius); box-shadow:0 8px 24px rgba(0,0,0,.35); padding:4px }
.pop:focus { outline:none } .pop-search { margin-bottom:4px; flex:none }
.pop-list { overflow:auto; min-height:0 }
.pop-item { display:flex; align-items:center; gap:6px; padding:4px 8px; border-radius:calc(var(--radius) - 2px); cursor:pointer; white-space:nowrap }
.pop-item.act { background:var(--sel); color:var(--sel-fg) }
.pop-check { visibility:hidden; color:var(--dim) } .pop-item.sel .pop-check { visibility:visible }
.pop-label { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis } .pop-hint { color:var(--dim); font-size:11px }
.pop-empty { color:var(--dim); padding:6px 8px; font-size:12px }
/* righe */
.rows { display:flex; flex-direction:column }
.row-item { display:flex; align-items:center; gap:6px; min-height:26px; padding:3px 10px; cursor:pointer; border-radius:calc(var(--radius) - 2px); min-width:0 }
.row-item:hover { background:var(--hover) } .row-item.cur { background:var(--sel); color:var(--sel-fg) }
.scroll .rows { padding:4px }
.rname { flex:0 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.rbranch, .rdir { flex:1 1 0; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--dim); font-size:11.5px }
.rmeta { margin-left:auto; display:inline-flex; align-items:center; gap:5px; flex:none; color:var(--dim); font-size:11.5px }
.group-row .rname { font-weight:600 } .group-row .chev, .dir-row .chev { color:var(--dim); transition:transform .12s }
.group-row.open .chev, details[open] > .dir-row .chev { transform:rotate(90deg) }
.row-item { min-height:28px }
.commit-row { flex-wrap:wrap } .commit-row .rmeta { margin-left:0; width:100% }
.histlist { max-height:30vh; overflow:auto }
.dot { flex:none; width:8px; height:8px; border-radius:50% }
.d-ok { background:var(--c-ok) } .d-warn { background:var(--c-warn) } .d-info { background:var(--c-info) } .d-danger { background:var(--c-danger) }
.d-err { background:transparent; border:1.5px solid var(--c-danger) }
.d-pending { background:transparent; border:1.5px solid var(--dim); opacity:.6 }
.spin { flex:none; width:10px; height:10px; border-radius:50%; border:1.5px solid color-mix(in srgb, var(--fg) 25%, transparent); border-top-color:var(--fg); animation:spin .8s linear infinite }
@keyframes spin { to { transform:rotate(360deg) } }
.arrows { flex:none; font-size:11px; color:var(--dim) }
.err-text { color:var(--c-danger); font-size:11.5px }
.pill { flex:none; font-size:10.5px; padding:0 6px; border-radius:8px; background:var(--hover); line-height:16px }
.p-ok { color:var(--c-ok) } .p-warn { color:var(--c-warn) } .p-danger { color:var(--c-danger) } .p-dim { color:var(--dim) } .p-info { color:var(--c-info) }
.cnt { font-size:11px; color:var(--dim); min-width:16px; text-align:right }
.code { flex:none; width:12px; text-align:center; font-weight:700; font-size:11px }
.st-M { color:var(--c-warn) } .st-A, .st-q { color:var(--c-ok) } .st-D { color:var(--c-danger); text-decoration:line-through } .st-R, .st-C { color:var(--c-info) } .st-U { color:var(--c-conflict) } .st-T { color:var(--c-purple) }
.code.st-D, .dir-row .rname.st-D { text-decoration:none }
.code.dot { font-size:9px }
.add, .del { font-size:11px } .add { color:var(--c-ok) } .del { color:var(--c-danger) }
/* sezioni e alberi */
details > summary { list-style:none } summary::-webkit-details-marker { display:none }
.stack > details > summary { cursor:pointer; display:flex; align-items:center; gap:6px; padding:4px 2px; user-select:none }
.stack > details > summary::before { content:''; width:6px; height:6px; border-right:1.5px solid var(--dim); border-bottom:1.5px solid var(--dim); transform:rotate(-45deg); transition:transform .12s; margin:0 4px 0 2px }
.stack > details[open] > summary::before { transform:rotate(45deg) }
.stitle { font-size:11px; font-weight:600; letter-spacing:.04em; text-transform:uppercase; color:var(--dim); overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
summary .cnt { margin-left:auto }
.dir-row { user-select:none } .dir-row .cnt { margin-left:auto }
.ign { opacity:.5 } .ign .rname { font-style:normal }
/* schede */
.tabs { display:flex; gap:2px; padding:0 8px; border-bottom:1px solid var(--line); flex:none }
.tab { font:inherit; font-size:12.5px; background:none; border:0; color:var(--dim); padding:7px 8px 6px; cursor:pointer; border-bottom:2px solid transparent; display:inline-flex; gap:6px; align-items:center }
.tab:hover { color:var(--fg) } .tab.on { color:var(--fg); border-bottom-color:var(--primary) }
.tab-n { font-size:10.5px; padding:0 6px; border-radius:8px; background:var(--hover); line-height:16px }
/* riepilogo, note, schede contenuto */
.chips { display:flex; flex-wrap:wrap; gap:4px } .chips:empty { display:none }
.chip { font-size:11px; padding:1px 8px; border-radius:10px; border:1px solid var(--line); color:var(--dim) }
.chip.c-warn { color:var(--c-warn); border-color:color-mix(in srgb, var(--c-warn) 45%, transparent) } .chip.c-danger { color:var(--c-danger); border-color:color-mix(in srgb, var(--c-danger) 50%, transparent) }
.chip.c-info { color:var(--c-info); border-color:color-mix(in srgb, var(--c-info) 45%, transparent) } .chip.c-ok { color:var(--c-ok); border-color:color-mix(in srgb, var(--c-ok) 45%, transparent) }
.note { padding:6px 8px; border-radius:var(--radius); font-size:12px; white-space:pre-wrap; cursor:default }
.note.err { background:color-mix(in srgb, var(--c-danger) 18%, transparent) } .note.warn { background:color-mix(in srgb, var(--c-warn) 18%, transparent); cursor:pointer } .note.ok { background:color-mix(in srgb, var(--c-ok) 18%, transparent) }
.card { display:flex; flex-direction:column; gap:6px; padding:8px; border:1px solid var(--line); border-radius:var(--radius); background:color-mix(in srgb, var(--fg) 3%, transparent) }
.card-head, .card-row { display:flex; align-items:center; gap:6px; min-width:0 }
.card.card-row { flex-direction:row }
/* grafo */
.gview { flex:1; min-height:0; display:flex; flex-direction:column; gap:6px }
.gscroll { overflow:auto; scrollbar-gutter:stable; min-height:80px; container-type:inline-size; border:1px solid var(--line); border-radius:var(--radius) }
.ginner { position:relative }
.gsvg { position:absolute; left:0; top:0; overflow:hidden; pointer-events:none }
.grow-line { display:flex; align-items:center; gap:6px; padding-right:8px; cursor:pointer; white-space:nowrap }
.grow-line:hover { background:var(--hover) } .grow-line.cur { background:var(--sel); color:var(--sel-fg) }
.gsub { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis } .grow-line.unc .gsub { font-style:italic; opacity:.8 }
.gmeta { display:none; font-size:11.5px; color:var(--dim) }
@container (min-width: 520px) { .gmeta { display:inline } }
.more { display:flex; justify-content:center; padding:6px }
.ref { font-size:10.5px; padding:0 7px; border-radius:9px; border:1px solid var(--line); color:var(--dim); max-width:150px; overflow:hidden; text-overflow:ellipsis; flex:none; line-height:16px }
.ref.head { color:var(--c-info); border-color:color-mix(in srgb, var(--c-info) 60%, transparent) } .ref.remote { color:var(--c-purple); border-color:color-mix(in srgb, var(--c-purple) 55%, transparent) }
.ref.tag { color:var(--c-warn); border-color:color-mix(in srgb, var(--c-warn) 55%, transparent) } .ref.cur { font-weight:700 }
.gdetail { overflow:auto; min-height:80px; padding:2px 4px 8px 0; scrollbar-gutter:stable }
.vsplit { height:5px; cursor:row-resize; border-radius:3px; background:var(--line); flex:none; touch-action:none }
.vsplit:hover { background:var(--primary) }
.cmsg { margin:0; white-space:pre-wrap; font:12px var(--orca-font-mono, ui-monospace, monospace); opacity:.9 }
.cmsg-one { font-size:12.5px }
/* ricerca */
.opt { font:600 11.5px var(--orca-font-mono, ui-monospace, monospace); min-width:26px; height:26px; padding:0 6px; border-radius:var(--radius); border:1px solid transparent; background:transparent; color:var(--dim); cursor:pointer; flex:none }
.opt:hover { color:var(--fg); background:var(--hover) } .opt.on { background:var(--sel); color:var(--sel-fg); border-color:var(--ring) }
.opt-word { text-decoration:underline; text-underline-offset:3px }
.hit-row { padding-left:30px; gap:8px; font-family:var(--orca-font-mono, ui-monospace, monospace); font-size:12px }
.hit-ln { flex:none; min-width:28px; text-align:right; color:var(--dim); font-size:11px }
.hit-text { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:pre }
.hit-text mark { background:color-mix(in srgb, var(--c-warn) 38%, transparent); color:inherit; border-radius:2px; padding:0 1px }
.tip { display:none; position:fixed; z-index:1002; max-width:280px; padding:4px 8px; border-radius:5px; font-size:12px; line-height:1.35; white-space:pre-line;
  pointer-events:none; color:var(--pop-fg); background:var(--pop); border:1px solid var(--line); box-shadow:0 2px 8px rgba(0,0,0,.4) }
`;
document.head.append(h('style', {}, STYLE));

// avvio: preferenze salvate, icone, primo caricamento, eventi, auto-refresh
void (async () => {
  S.onlyDirty = (await orca.storage.get('onlyDirty')) === true;
  const savedTab = await orca.storage.get('tab');
  if (
    savedTab === 'changes' ||
    savedTab === 'files' ||
    savedTab === 'search' ||
    savedTab === 'branches' ||
    savedTab === 'graph'
  )
    S.tab = savedTab;
  S.graphRemotes = (await orca.storage.get('graphRemotes')) !== false;
  const so = (await orca.storage.get('searchOpts')) as Partial<typeof S.searchOpts> | null;
  if (so && typeof so === 'object')
    S.searchOpts = { matchCase: so.matchCase === true, regex: so.regex === true, word: so.word === true };
  S.fileView = (await orca.storage.get('fileView')) === 'flat' ? 'flat' : 'tree';
  lang = resolveLang(await orca.settings.get('language'), navigator.language);
  t = makeT(lang);
  const pr = await orca.storage.get('paneR');
  if (typeof pr === 'number' && pr >= 0.1 && pr <= 0.9) S.paneR = pr;
  const view = (await orca.storage.get('view')) as {
    selected?: string | null;
    scroll?: number;
    closed?: string[];
  } | null;
  if (Array.isArray(view?.closed)) S.closed = new Set(view.closed);
  if (typeof view?.scroll === 'number') scrollMemo.set('list', view.scroll);
  render();
  // Icone dal tema installato (Material): senza, restano le icone a tratto.
  void req('icons.theme')
    .then((r) => {
      iconThemes = r;
      render();
    })
    .catch(() => undefined);
  await refresh();
  // Saving a copy of an outside file writes it to its repo; a refused save is shown here.
  const pollSaves = (): void => {
    void req('file.saveState', {})
      .then((r) => {
        if (JSON.stringify(r.conflicts) === JSON.stringify(S.saveConflicts)) return;
        S.saveConflicts = r.conflicts;
        render();
      })
      .catch(() => undefined)
      .finally(() => setTimeout(pollSaves, SAVE_POLL_MS));
  };
  pollSaves();
  if (view?.selected && S.repos.some((r) => r.path === view.selected)) await select(view.selected);
  // Switching workspace: show the new folder's repos at once (names, plus the last statuses seen
  // there), then load fresh statuses.
  orca.on('workspace.changed', () => void switchRoot());
  const sec = await orca.settings.get('refreshSeconds');
  if (typeof sec === 'number' && sec > 0) {
    // setTimeout riarmato a fine giro: se un giro dura più dell'intervallo non si sovrappongono.
    const tick = (): void => {
      void refresh().finally(() => setTimeout(tick, sec * 1000));
    };
    setTimeout(tick, sec * 1000);
  }
})();
