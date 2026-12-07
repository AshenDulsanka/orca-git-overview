import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  findRepos,
  parseGrep,
  ensureIgnored,
  outsidePath,
  assertHash,
  assertRel,
  capDiff,
  clampLimit,
  gitErrorLine,
  parseBranches,
  parseFileLog,
  parseFiles,
  parseGraphLog,
  parseNameStatus,
  parseNumstatZ,
  parseRefs,
  parseStatus,
} from '../src/worker';

test('parseStatus: branch, upstream, ahead/behind e conteggi', () => {
  const out = [
    '# branch.oid abc',
    '# branch.head develop',
    '# branch.upstream origin/develop',
    '# branch.ab +2 -1',
    '1 M. N... 100644 100644 100644 a b staged.ts',
    '1 .M N... 100644 100644 100644 a b dirty.ts',
    '1 MM N... 100644 100644 100644 a b both.ts',
    'u UU N... 100644 100644 100644 100644 a b c conflict.ts',
    '? new.txt',
  ].join('\n');
  const s = parseStatus(out);
  assert.equal(s.branch, 'develop');
  assert.equal(s.upstream, 'origin/develop');
  assert.deepEqual([s.ahead, s.behind], [2, 1]);
  assert.deepEqual([s.staged, s.unstaged, s.untracked, s.conflicts], [2, 2, 1, 1]);
  assert.equal(parseStatus('# branch.head (detached)').detached, true);
});

test('parseFiles: un file staged e modificato compare due volte; spazi nei nomi', () => {
  const out = [
    '1 MM N... 100644 100644 100644 a b src/a b.ts',
    '2 R. N... 100644 100644 100644 a b R100 new.ts\told.ts',
    '? dir/x.txt',
  ].join('\n');
  const files = parseFiles(out);
  assert.deepEqual(
    files.map((f) => [f.path, f.group, f.code]),
    [
      ['src/a b.ts', 'staged', 'M'],
      ['src/a b.ts', 'unstaged', 'M'],
      ['new.ts', 'staged', 'R'],
      ['dir/x.txt', 'untracked', '?'],
    ],
  );
  assert.equal(files[2].origPath, 'old.ts');
});

test('parseBranches: salta HEAD remoto, riconosce corrente e remoti', () => {
  const out = [
    'refs/heads/main\tmain\torigin/main\t[ahead 1]\t1700000000\t*',
    'refs/remotes/origin/HEAD\torigin\t\t\t1700000000\t',
    'refs/remotes/origin/main\torigin/main\t\t\t1700000000\t',
  ].join('\n');
  const b = parseBranches(out);
  assert.equal(b.length, 2);
  assert.equal(b[0].current, true);
  assert.equal(b[0].track, '[ahead 1]');
  assert.equal(b[1].remote, true);
});

test('parseRefs: HEAD, tag e remoti', () => {
  const refs = parseRefs(
    'HEAD -> develop, tag: v1, origin/develop, origin/HEAD, feat/x',
    ['origin'],
  );
  assert.deepEqual(refs, [
    { name: 'develop', kind: 'head', current: true },
    { name: 'v1', kind: 'tag' },
    { name: 'origin/develop', kind: 'remote' },
    { name: 'feat/x', kind: 'head' },
  ]);
});

test('parseGraphLog: genitori multipli e oggetto con tab', () => {
  const out =
    '\x01aaa\tbbb ccc\tAnn\t1700000000\tHEAD -> main\tfix:\tdue tab\n\x01bbb\t\tBob\t1699999999\t\tinizio\n';
  const c = parseGraphLog(out, []);
  assert.equal(c.length, 2);
  assert.deepEqual(c[0].parents, ['bbb', 'ccc']);
  assert.equal(c[0].subject, 'fix:\tdue tab');
  assert.deepEqual(c[1].parents, []);
});

test('parseFileLog: prende il percorso del file nel commit (rinomine)', () => {
  const out =
    '\x01abc\tAnn\t1700000000\tsoggetto\n\nold/name.ts\n\x01def\tAnn\t1600000000\tprima\n\nname.ts\n';
  const c = parseFileLog(out);
  assert.deepEqual(
    c.map((x) => x.path),
    ['old/name.ts', 'name.ts'],
  );
});

test('parseNameStatus: rinomina con due percorsi', () => {
  const f = parseNameStatus('M\ta.ts\nR100\told.ts\tnew.ts\n');
  assert.deepEqual(
    f.map((x) => [x.code, x.path, x.origPath]),
    [
      ['M', 'a.ts', undefined],
      ['R', 'new.ts', 'old.ts'],
    ],
  );
});

test('parseNumstatZ: binari e rinomine', () => {
  const out = '3\t1\ta.ts\0-\t-\timg.png\0' + '0\t0\t\0old.ts\0new.ts\0';
  const m = parseNumstatZ(out);
  assert.deepEqual(m.get('a.ts'), [3, 1]);
  assert.deepEqual(m.get('img.png'), [null, null]);
  assert.deepEqual(m.get('new.ts'), [0, 0]);
});

test('assertRel rifiuta percorsi assoluti, .. e NUL', () => {
  assert.equal(assertRel('src/a.ts'), 'src/a.ts');
  for (const bad of ['/etc/passwd', '../x', 'a/../../x', '', 'a\0b'])
    assert.throws(() => assertRel(bad));
});

test('assertHash accetta solo hex di 4-64 caratteri (SHA-1 e SHA-256)', () => {
  assert.equal(assertHash('abc1234'), 'abc1234');
  assert.equal(assertHash('a'.repeat(64)), 'a'.repeat(64));
  for (const bad of ['--all', 'abc', 'xyz1234', '-n1', 'a'.repeat(65)])
    assert.throws(() => assertHash(bad));
});

test('clampLimit limita e ripiega sul default', () => {
  assert.equal(clampLimit(10), 10);
  assert.equal(clampLimit(0), 1);
  assert.equal(clampLimit(1e9), 5000);
  assert.equal(clampLimit('x'), 300);
});

test("gitErrorLine: prende la riga fatal, non l'ultima del suggerimento", () => {
  const msg = [
    'Command failed: git fetch --quiet --no-tags',
    "fatal: '/x/y.git' does not appear to be a git repository",
    'fatal: Could not read from remote repository.',
    '',
    'Please make sure you have the correct access rights',
    'and the repository exists.',
  ].join('\n');
  assert.equal(gitErrorLine(msg), "'/x/y.git' does not appear to be a git repository");
  assert.equal(gitErrorLine('boom\n\nultima riga\n'), 'ultima riga');
  assert.equal(gitErrorLine(''), '');
});

test('capDiff: sotto il limite non tronca, sopra sì e lo segnala', () => {
  assert.deepEqual(capDiff('abc'), { diff: 'abc', truncated: false });
  const big = capDiff('x'.repeat(400_001));
  assert.equal(big.truncated, true);
  assert.equal(big.diff.length, 400_000);
});

test('findRepos: repos up to three levels deep, never inside a repo, links and worktrees skipped', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-overview-'));
  try {
    const repo = (rel: string) => mkdirSync(join(root, rel, '.git'), { recursive: true });
    repo('personal-home');
    repo('accessarche/order-mate');
    repo('accessarche/order-mate/nested'); // inside a repo: not listed
    repo('a/b/deep');
    repo('a/b/c/too-deep'); // fourth level: not listed
    repo('.hidden/x');
    repo('node_modules/pkg');
    mkdirSync(join(root, 'misc/worktree'), { recursive: true });
    writeFileSync(join(root, 'misc/worktree/.git'), 'gitdir: elsewhere'); // linked worktree
    try {
      symlinkSync(join(root, 'accessarche'), join(root, 'link'), 'junction');
    } catch {
      /* links not allowed here: nothing to check */
    }
    assert.deepEqual(await findRepos(root), [
      'a/b/deep',
      'accessarche/order-mate',
      'personal-home',
    ]);
    assert.deepEqual(await findRepos(''), []);
    assert.deepEqual(await findRepos(join(root, 'missing')), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const sh = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** True when git reports the path as ignored (check-ignore exits 0). */
const ignored = (cwd: string, path: string): boolean => {
  try {
    sh(cwd, 'check-ignore', '-q', '--no-index', '--', path);
    return true;
  } catch {
    return false;
  }
};

test('ensureIgnored: repo root, linked worktree and subfolder all ignore .orca-overview; no repo is fine', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-overview-ign-'));
  try {
    const main = join(root, 'main');
    mkdirSync(main);
    sh(main, 'init', '-q');
    sh(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    assert.equal(ignored(main, '.orca-overview/x'), false);
    assert.equal(await ensureIgnored(main), true);
    assert.equal(ignored(main, '.orca-overview/files/a/b.ts'), true);

    // Linked worktree: .git is a file, the exclude lives in the main repo's git folder.
    const wt = join(root, 'wt');
    sh(main, 'worktree', 'add', '-q', '--detach', wt);
    assert.equal(await ensureIgnored(wt), true);
    assert.equal(ignored(wt, '.orca-overview/diffs/r/x.gitdiff'), true);
    writeFileSync(join(wt, 'tracked.txt'), 'x');
    mkdirSync(join(wt, '.orca-overview'));
    writeFileSync(join(wt, '.orca-overview', 'copy.ts'), 'x');
    assert.equal(sh(wt, 'status', '--porcelain', '--untracked-files=all'), '?? tracked.txt');

    // A folder workspace inside a repo: the pattern is anchored at that folder.
    const sub = join(main, 'sub');
    mkdirSync(sub);
    assert.equal(await ensureIgnored(sub), true);
    assert.equal(ignored(sub, '.orca-overview/x'), true);

    // Something under .orca-overview is already tracked: refuse, a write could reach a commit.
    const tr = join(root, 'tracked');
    mkdirSync(join(tr, '.orca-overview', 'diffs'), { recursive: true });
    sh(tr, 'init', '-q');
    writeFileSync(join(tr, '.orca-overview', 'diffs', 'x.gitdiff'), 'tracked');
    sh(tr, 'add', '-f', '--', '.orca-overview/diffs/x.gitdiff');
    assert.equal(await ensureIgnored(tr), false);

    // No repo at all: nothing can be committed by mistake.
    const plain = join(root, 'plain');
    mkdirSync(plain);
    assert.equal(await ensureIgnored(plain), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('outsidePath: keyed by repo and full path, so the same file name in two repos never collides', () => {
  const a = outsidePath('diffs', 'accessarche/order-mate', 'src/index.ts', '.gitdiff');
  const b = outsidePath('diffs', 'xentrika/blog-site', 'src/index.ts', '.gitdiff');
  const c = outsidePath('diffs', 'accessarche/order-mate', 'lib/index.ts', '.gitdiff');
  assert.deepEqual(a, ['diffs', 'accessarche', 'order-mate', 'src', 'index.ts.gitdiff']);
  assert.notDeepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.deepEqual(outsidePath('files', 'r', 'a/b.md'), ['files', 'r', 'a', 'b.md']);
});

test('parseGrep: path, line, match index in characters (UTF-8 columns), CRLF, long lines cut', () => {
  const NUL = String.fromCharCode(0);
  const rec = (...f: (string | number)[]) => f.join(NUL);
  const out = [
    rec('src/a.ts', 12, 7, 'const foo = 1;'),
    rec('docs/é.md', 3, 7, 'é é foo\r'),
    rec('big.min.js', 1, 1001, `${'x'.repeat(1000)}foo${'y'.repeat(1000)}`),
    'bad line without fields',
    '',
  ].join('\n');
  const hits = parseGrep(out);
  assert.equal(hits.length, 3);
  assert.deepEqual(hits[0], { path: 'src/a.ts', line: 12, at: 6, text: 'const foo = 1;' });
  // "é é " is 6 bytes but 4 characters: byte column 7 is character index 4 ("foo").
  assert.equal(hits[1].text, 'é é foo');
  assert.equal(hits[1].at, 4);
  const big = hits[2];
  assert.ok(big.text.length <= 400);
  assert.equal(big.text.slice(big.at, big.at + 3), 'foo');
  assert.equal((big.cut ?? 0) + big.at, 1000);
});
