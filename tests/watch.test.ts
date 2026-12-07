import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mockHost, mountWorker } from 'orca/testing';
import * as worker from '../src/worker';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

test('repo.wait answers as soon as a file is added to the open repo', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-overview-watch-'));
  const home = join(root, 'home');
  const repo = join(root, 'area', 'app');
  for (const dir of [home, repo]) {
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
  }
  const host = mockHost();
  host.respond('workspace.readContext', {
    workspaceId: 'w1',
    branch: 'main',
    displayName: 'main',
    terminals: [],
  });
  host.respond('workspace.list', {
    workspaces: [
      { id: 'w1', kind: 'worktree', name: 'main', project: 'home', projectId: 'p1', path: home, branch: 'main', hostId: 'local' },
    ],
    truncated: false,
  });
  const w = await mountWorker(worker, { host });
  try {
    const first = (await w.request('repo.wait', { path: repo })) as { version: number; gen: string; watching: boolean };
    assert.equal(first.watching, true);
    const started = Date.now();
    const waiting = w.request('repo.wait', { path: repo, version: first.version, gen: first.gen });
    setTimeout(() => writeFileSync(join(repo, 'new-file.txt'), 'hello'), 300);
    const next = (await waiting) as { version: number; changed: boolean };
    assert.equal(next.changed, true);
    assert.ok(next.version > first.version);
    assert.ok(Date.now() - started < 10_000, 'answered long before the 25 s timeout');
    // An older version answers at once: the panel never misses a change made between two waits.
    const late = (await w.request('repo.wait', { path: repo, version: first.version, gen: first.gen })) as { changed: boolean };
    assert.equal(late.changed, true);
    // A cursor from another watcher (the worker restarted) answers at once too.
    const other = (await w.request('repo.wait', { path: repo, version: (next as { version: number }).version, gen: 'old' })) as { changed: boolean };
    assert.equal(other.changed, true);
  } finally {
    w.deactivate();
    rmSync(root, { recursive: true, force: true });
  }
});

test('repo.ignoredDir lists only folders git reports as ignored', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-overview-ign-'));
  const home = join(root, 'home');
  const repo = join(root, 'area', 'app');
  for (const dir of [home, repo]) {
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
  }
  writeFileSync(join(repo, '.gitignore'), 'deps/\n');
  mkdirSync(join(repo, 'deps', 'pkg'), { recursive: true });
  writeFileSync(join(repo, 'deps', 'pkg', 'index.js'), '');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'a.ts'), '');
  const host = mockHost();
  host.respond('workspace.readContext', { workspaceId: 'w1', branch: 'main', displayName: 'main', terminals: [] });
  host.respond('workspace.list', {
    workspaces: [
      { id: 'w1', kind: 'worktree', name: 'main', project: 'home', projectId: 'p1', path: home, branch: 'main', hostId: 'local' },
    ],
    truncated: false,
  });
  const w = await mountWorker(worker, { host });
  try {
    await w.request('repos.names', {});
    const tree = (await w.request('repo.tree', { path: repo })) as { ignoredDirs: string[] };
    assert.deepEqual(tree.ignoredDirs, ['deps']);
    const listed = (await w.request('repo.ignoredDir', { path: repo, dirs: ['deps'] })) as {
      files: Record<string, string[]>;
      truncated: string[];
    };
    assert.deepEqual(listed, { files: { deps: ['deps/pkg/index.js'] }, truncated: [], skipped: [], failed: [] });
    // A folder that is not ignored (or is gone) fails alone; the others are still listed.
    const mixed = (await w.request('repo.ignoredDir', { path: repo, dirs: ['src', 'deps', 'gone'] })) as {
      files: Record<string, string[]>;
      failed: string[];
    };
    assert.deepEqual(mixed.files, { deps: ['deps/pkg/index.js'] });
    assert.deepEqual(mixed.failed, ['src', 'gone']);
    await assert.rejects(w.request('repo.ignoredDir', { path: repo, dirs: ['deps', '.git'] }));
  } finally {
    w.deactivate();
    rmSync(root, { recursive: true, force: true });
  }
});
