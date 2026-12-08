import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSaveBack, MANIFEST } from '../src/saveback';

function setup(name = 'README.md', watch = false) {
  const root = mkdtempSync(join(tmpdir(), 'saveback-'));
  const repo = join(root, 'repo');
  const copies = join(root, 'ws', '.orca-overview', 'files');
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(copies, 'repo'), { recursive: true });
  writeFileSync(join(repo, name), 'old\n');
  const copy = join(copies, 'repo', name);
  const kept = join(root, 'ws', '.orca-overview', 'kept', 'repo', name);
  const sb = createSaveBack({ verify: async () => undefined, watch });
  /** What the worker does on open: refresh the copy from the repo (unless that could lose an edit). */
  const open = (read = async () => readFileSync(join(repo, name))) => sb.track(copies, copy, repo, name, read);
  const repoText = () => readFileSync(join(repo, name), 'utf8');
  return { root, repo, copies, copy, kept, sb, open, repoText, done: () => rmSync(root, { recursive: true, force: true }) };
}

const waitFor = async (ok: () => boolean) => {
  const deadline = Date.now() + 5_000;
  while (!ok() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
};

test('saveback: saving the copy writes it to the repo file', async () => {
  const s = setup();
  try {
    assert.equal(await s.open(), true);
    assert.equal(readFileSync(s.copy, 'utf8'), 'old\n');
    assert.equal(await s.sb.sync(s.copy), 'same');
    writeFileSync(s.copy, 'new\n');
    assert.equal(await s.sb.sync(s.copy), 'saved');
    assert.equal(s.repoText(), 'new\n');
    // A second save builds on the first.
    writeFileSync(s.copy, 'newer\n');
    assert.equal(await s.sb.sync(s.copy), 'saved');
    assert.equal(s.repoText(), 'newer\n');
    assert.deepEqual(s.sb.conflicts(), []);
  } finally {
    s.done();
  }
});

test('saveback: a repo file changed elsewhere is never overwritten; the edit is kept under kept/', async () => {
  const s = setup();
  try {
    await s.open();
    writeFileSync(join(s.repo, 'README.md'), 'theirs\n');
    writeFileSync(s.copy, 'mine\n');
    assert.equal(await s.sb.sync(s.copy), 'conflict');
    assert.equal(s.repoText(), 'theirs\n');
    assert.equal(readFileSync(s.kept, 'utf8'), 'mine\n');
    assert.equal(s.sb.conflicts()[0].reason, 'changed');
    // Opening it again starts over from the repo version; the kept edit and its warning stay.
    assert.equal(await s.open(), true);
    assert.equal(readFileSync(s.copy, 'utf8'), 'theirs\n');
    assert.equal(readFileSync(s.kept, 'utf8'), 'mine\n');
    assert.equal(s.sb.conflicts()[0].yours, s.kept);
  } finally {
    s.done();
  }
});

test('saveback: refused by verify or file gone means no write, edit kept', async () => {
  const s = setup();
  try {
    await s.open();
    rmSync(join(s.repo, 'README.md'));
    writeFileSync(s.copy, 'mine\n');
    assert.equal(await s.sb.sync(s.copy), 'conflict');
    assert.equal(readFileSync(s.kept, 'utf8'), 'mine\n');

    const sb2 = createSaveBack({
      verify: async () => {
        throw new Error('no');
      },
    });
    writeFileSync(join(s.repo, 'README.md'), 'old\n');
    await sb2.track(s.copies, s.copy, s.repo, 'README.md', async () => Buffer.from('old\n'));
    writeFileSync(s.copy, 'x\n');
    assert.equal(await sb2.sync(s.copy), 'conflict');
    assert.equal(s.repoText(), 'old\n');
  } finally {
    s.done();
  }
});

test('saveback: a failed repo write keeps the edit and says so; reopening does not lose it', async () => {
  const s = setup();
  const target = join(s.repo, 'README.md');
  try {
    await s.open();
    chmodSync(target, 0o444);
    writeFileSync(s.copy, 'mine\n');
    assert.equal(await s.sb.sync(s.copy), 'conflict');
    assert.equal(s.repoText(), 'old\n');
    assert.equal(s.sb.conflicts()[0].reason, 'failed');
    assert.equal(readFileSync(s.kept, 'utf8'), 'mine\n');
    await s.open();
    assert.equal(readFileSync(s.kept, 'utf8'), 'mine\n');
  } finally {
    chmodSync(target, 0o644);
    s.done();
  }
});

test('saveback: the watcher saves repo files ending in .tmp or .yours like any other', async () => {
  for (const name of ['notes.yours', 'cache.tmp', 'README.md']) {
    const s = setup(name, true);
    try {
      await s.open();
      writeFileSync(s.copy, 'watched\n');
      await waitFor(() => s.repoText() === 'watched\n');
      assert.equal(s.repoText(), 'watched\n', name);
      assert.deepEqual(s.sb.conflicts(), []);
    } finally {
      s.sb.close();
      s.done();
    }
  }
});

test('saveback: links survive a restart through the manifest; unknown files are ignored', async () => {
  const s = setup();
  try {
    await s.open();
    s.sb.close();
    const again = createSaveBack({ verify: async () => undefined });
    assert.equal(await again.sync(s.copy), 'untracked');
    await again.load(s.copies);
    writeFileSync(s.copy, 'after restart\n');
    assert.equal(await again.sync(s.copy), 'saved');
    assert.equal(s.repoText(), 'after restart\n');
    assert.equal(await again.sync(join(s.copies, MANIFEST)), 'untracked');
  } finally {
    s.done();
  }
});

test('saveback: reopening right after a save writes the save first, never discards it', async () => {
  const s = setup('README.md', true);
  try {
    await s.open();
    writeFileSync(s.copy, 'just saved\n');
    await s.open(); // before the watcher's 300 ms delay
    assert.equal(s.repoText(), 'just saved\n');
    assert.equal(readFileSync(s.copy, 'utf8'), 'just saved\n');
  } finally {
    s.sb.close();
    s.done();
  }
});

test('saveback: reopening right after a save to a read-only file keeps the edit and its warning', async () => {
  const s = setup('README.md', true);
  const target = join(s.repo, 'README.md');
  try {
    await s.open();
    chmodSync(target, 0o444);
    writeFileSync(s.copy, 'mine\n');
    await s.open();
    assert.equal(readFileSync(s.kept, 'utf8'), 'mine\n');
    assert.equal(s.repoText(), 'old\n');
    const c = s.sb.conflicts()[0];
    assert.equal(c.reason, 'failed');
    assert.equal(c.yours, s.kept);
  } finally {
    chmodSync(target, 0o644);
    s.sb.close();
    s.done();
  }
});

test('saveback: when the edit cannot be kept anywhere, reopening leaves the copy untouched', async () => {
  const s = setup();
  const target = join(s.repo, 'README.md');
  try {
    await s.open();
    // kept/ is blocked by a file, and the repo file is read-only.
    writeFileSync(join(s.copies, '..', 'kept'), 'not a folder');
    chmodSync(target, 0o444);
    writeFileSync(s.copy, 'only here\n');
    assert.equal(await s.sb.sync(s.copy), 'conflict');
    const c = s.sb.conflicts()[0];
    assert.equal(c.yours, s.copy);
    assert.equal(c.reason, 'failed');
    assert.equal(await s.open(), false);
    assert.equal(readFileSync(s.copy, 'utf8'), 'only here\n');
    assert.equal(s.sb.conflicts()[0].yours, s.copy);
  } finally {
    chmodSync(target, 0o644);
    s.done();
  }
});

test('saveback: a linked kept/ folder is never followed', async () => {
  const s = setup();
  const outside = join(s.root, 'outside');
  mkdirSync(outside);
  try {
    symlinkSync(outside, join(s.copies, '..', 'kept'), 'junction');
    await s.open();
    writeFileSync(join(s.repo, 'README.md'), 'theirs\n');
    writeFileSync(s.copy, 'mine\n');
    assert.equal(await s.sb.sync(s.copy), 'conflict');
    assert.equal(existsSync(join(outside, 'repo', 'README.md')), false);
    assert.equal(s.sb.conflicts()[0].yours, s.copy);
  } finally {
    s.done();
  }
});

test('saveback: a save that lands while reopening is kept, not replaced', async () => {
  const s = setup();
  try {
    await s.open();
    const replaced = await s.open(async () => {
      writeFileSync(s.copy, 'second save\n'); // the editor saves while the repo is read
      return readFileSync(join(s.repo, 'README.md'));
    });
    assert.equal(replaced, false);
    assert.equal(readFileSync(s.copy, 'utf8'), 'second save\n');
    assert.equal(await s.sb.sync(s.copy), 'saved');
    assert.equal(s.repoText(), 'second save\n');
  } finally {
    s.done();
  }
});

test('saveback: a copy too large to read is never replaced', async () => {
  const s = setup();
  try {
    await s.open();
    const big = Buffer.alloc((5 << 20) + 1, 97);
    writeFileSync(s.copy, big);
    assert.equal(await s.open(), false);
    assert.equal(readFileSync(s.copy).length, big.length);
    assert.equal(s.sb.conflicts()[0].yours, s.copy);
  } finally {
    s.done();
  }
});
