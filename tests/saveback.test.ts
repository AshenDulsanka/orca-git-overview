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
  const readRepo = async () => readFileSync(join(repo, name));
  /** What the worker does on open. */
  const open = (read = readRepo) => sb.track(copies, copy, repo, name, read);
  /** The panel's "Refresh copy". */
  const refresh = (read = readRepo) => sb.refresh(copy, repo, name, read);
  const repoText = () => readFileSync(join(repo, name), 'utf8');
  const copyText = () => readFileSync(copy, 'utf8');
  return { root, repo, copies, copy, kept, sb, open, refresh, repoText, copyText, done: () => rmSync(root, { recursive: true, force: true }) };
}

const waitFor = async (ok: () => boolean) => {
  const deadline = Date.now() + 5_000;
  while (!ok() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
};

test('saveback: the first open creates the copy; saving it writes the repo file', async () => {
  const s = setup();
  try {
    assert.equal(await s.open(), true);
    assert.equal(s.copyText(), 'old\n');
    assert.equal(await s.sb.sync(s.copy), 'same');
    writeFileSync(s.copy, 'new\n');
    assert.equal(await s.sb.sync(s.copy), 'saved');
    assert.equal(s.repoText(), 'new\n');
    writeFileSync(s.copy, 'newer\n');
    assert.equal(await s.sb.sync(s.copy), 'saved');
    assert.equal(s.repoText(), 'newer\n');
    // Reopening an up-to-date copy is fine and changes nothing.
    assert.equal(await s.open(), true);
    assert.deepEqual(s.sb.conflicts(), []);
  } finally {
    s.done();
  }
});

test('saveback: a repo file changed elsewhere is never overwritten; refresh keeps the edit first', async () => {
  const s = setup();
  try {
    await s.open();
    writeFileSync(join(s.repo, 'README.md'), 'theirs\n');
    writeFileSync(s.copy, 'mine\n');
    assert.equal(await s.sb.sync(s.copy), 'conflict');
    assert.equal(s.repoText(), 'theirs\n');
    assert.equal(readFileSync(s.kept, 'utf8'), 'mine\n');
    assert.equal(s.sb.conflicts()[0].reason, 'changed');
    // Reopening never replaces an existing copy; the warning stays.
    assert.equal(await s.open(), false);
    assert.equal(s.copyText(), 'mine\n');
    assert.equal(s.sb.conflicts()[0].yours, s.kept);
    // Refresh copy: the repo version, the edit still in kept/.
    assert.equal(await s.refresh(), true);
    assert.equal(s.copyText(), 'theirs\n');
    assert.equal(readFileSync(s.kept, 'utf8'), 'mine\n');
    assert.equal(s.sb.conflicts()[0].reason, 'kept');
    assert.equal(readFileSync(s.sb.conflicts()[0].yours, 'utf8'), 'mine\n');
  } finally {
    s.done();
  }
});

test('saveback: a skipped refresh keeps the old base, so a later save never overwrites an outside edit', async () => {
  const s = setup();
  try {
    await s.open();
    writeFileSync(join(s.repo, 'README.md'), 'outside edit\n');
    assert.equal(await s.open(), false);
    assert.equal(s.sb.conflicts()[0].reason, 'stale');
    assert.equal(s.copyText(), 'old\n');
    writeFileSync(s.copy, 'edit of the stale copy\n');
    assert.equal(await s.sb.sync(s.copy), 'conflict');
    assert.equal(s.repoText(), 'outside edit\n');
    assert.equal(readFileSync(s.kept, 'utf8'), 'edit of the stale copy\n');
  } finally {
    s.done();
  }
});

test('saveback: a copy the editor creates while opening is never overwritten', async () => {
  const s = setup();
  try {
    const made = await s.open(async () => {
      writeFileSync(s.copy, 'editor wrote this\n');
      return readFileSync(join(s.repo, 'README.md'));
    });
    assert.equal(made, false);
    assert.equal(s.copyText(), 'editor wrote this\n');
  } finally {
    s.done();
  }
});

test('saveback: a save that lands while reopening is kept, never replaced', async () => {
  const s = setup();
  try {
    await s.open();
    await s.open(async () => {
      writeFileSync(s.copy, 'second save\n'); // the editor saves while the repo is read
      return readFileSync(join(s.repo, 'README.md'));
    });
    // An existing copy is never written by a reopen, so the save is still there.
    assert.equal(s.copyText(), 'second save\n');
    assert.equal(await s.sb.sync(s.copy), 'saved');
    assert.equal(s.repoText(), 'second save\n');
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
    writeFileSync(s.copy, 'old\n');
    await sb2.track(s.copies, s.copy, s.repo, 'README.md', async () => Buffer.from('old\n'));
    writeFileSync(s.copy, 'x\n');
    assert.equal(await sb2.sync(s.copy), 'conflict');
    assert.equal(s.repoText(), 'old\n');
  } finally {
    s.done();
  }
});

test('saveback: a failed repo write keeps the edit and warns; reopening keeps both', async () => {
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
    assert.equal(await s.open(), false);
    assert.equal(s.copyText(), 'mine\n');
    assert.equal(s.sb.conflicts()[0].reason, 'failed');
    assert.equal(s.sb.conflicts()[0].yours, s.kept);
  } finally {
    chmodSync(target, 0o644);
    s.done();
  }
});

test('saveback: reopening right after a save writes the save first', async () => {
  const s = setup('README.md', true);
  try {
    await s.open();
    writeFileSync(s.copy, 'just saved\n');
    assert.equal(await s.open(), true); // before the watcher's 300 ms delay
    assert.equal(s.repoText(), 'just saved\n');
    assert.equal(s.copyText(), 'just saved\n');
  } finally {
    s.sb.close();
    s.done();
  }
});

test('saveback: reopening right after a save to a read-only file reports the backup', async () => {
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

test('saveback: when the edit cannot be kept anywhere, nothing replaces the copy', async () => {
  const s = setup();
  const target = join(s.repo, 'README.md');
  try {
    await s.open();
    writeFileSync(join(s.copies, '..', 'kept'), 'not a folder'); // kept/ blocked
    chmodSync(target, 0o444);
    writeFileSync(s.copy, 'only here\n');
    assert.equal(await s.sb.sync(s.copy), 'conflict');
    assert.equal(s.sb.conflicts()[0].yours, s.copy);
    assert.equal(await s.open(), false);
    assert.equal(await s.refresh(), false);
    assert.equal(s.copyText(), 'only here\n');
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

test('saveback: a save that lands during Refresh copy is what gets kept', async () => {
  const s = setup();
  try {
    await s.open();
    writeFileSync(join(s.repo, 'README.md'), 'theirs\n');
    assert.equal(await s.open(), false); // stale
    const ok = await s.refresh(async () => {
      writeFileSync(s.copy, 'saved during refresh\n'); // lands right before the copy is replaced
      return readFileSync(join(s.repo, 'README.md'));
    });
    assert.equal(ok, true);
    assert.equal(s.copyText(), 'theirs\n');
    assert.equal(readFileSync(s.kept, 'utf8'), 'saved during refresh\n');
  } finally {
    s.done();
  }
});

test('saveback: Refresh copy of an untouched stale copy loads the repo version', async () => {
  const s = setup();
  try {
    await s.open();
    writeFileSync(join(s.repo, 'README.md'), 'theirs\n');
    assert.equal(await s.refresh(), true);
    assert.equal(s.copyText(), 'theirs\n');
    assert.equal(existsSync(s.kept), true);
  } finally {
    s.done();
  }
});

test('saveback: a first open that cannot create the copy fails loudly, not as stale', async () => {
  const s = setup();
  try {
    const missing = join(s.copies, 'no-such-folder', 'README.md');
    await assert.rejects(s.sb.track(s.copies, missing, s.repo, 'README.md', async () => Buffer.from('x')));
    assert.deepEqual(s.sb.conflicts(), []);
  } finally {
    s.done();
  }
});

test('saveback: Refresh copy never deletes the displaced copy, so a write through an open handle survives', async () => {
  const s = setup();
  try {
    await s.open();
    writeFileSync(join(s.repo, 'README.md'), 'theirs\n');
    assert.equal(await s.refresh(), true);
    // Untouched stale copy: kept quietly (no warning), never deleted.
    assert.equal(readFileSync(s.kept, 'utf8'), 'old\n');
    assert.deepEqual(s.sb.conflicts(), []);
  } finally {
    s.done();
  }
});

test('saveback: when kept/<path> is taken, Refresh copy reports where the backup really is', async () => {
  const s = setup();
  try {
    await s.open();
    mkdirSync(s.kept, { recursive: true }); // a folder sits where the backup would go
    writeFileSync(s.copy, 'mine\n');
    writeFileSync(join(s.repo, 'README.md'), 'theirs\n');
    await s.sb.sync(s.copy); // conflict; kept/ path is a folder so the copy holds it
    assert.equal(await s.refresh(), true);
    const c = s.sb.conflicts()[0];
    assert.equal(c.reason, 'kept');
    assert.notEqual(c.yours, s.kept);
    assert.equal(readFileSync(c.yours, 'utf8'), 'mine\n');
  } finally {
    s.done();
  }
});

test('saveback: a second refresh never replaces the backup made by the first', async () => {
  const s = setup();
  try {
    await s.open();
    writeFileSync(s.copy, 'unsynced edit\n');
    writeFileSync(join(s.repo, 'README.md'), 'theirs 1\n');
    await s.sb.sync(s.copy); // conflict: edit kept
    assert.equal(await s.refresh(), true);
    assert.equal(readFileSync(s.kept, 'utf8'), 'unsynced edit\n');
    s.sb.dismiss();
    writeFileSync(join(s.repo, 'README.md'), 'theirs 2\n');
    assert.equal(await s.refresh(), true); // the copy is untouched now
    assert.equal(s.copyText(), 'theirs 2\n');
    assert.equal(readFileSync(s.kept, 'utf8'), 'unsynced edit\n');
    // Every backup is still there, each under its own name.
    const { readdirSync } = await import('node:fs');
    const kept = readdirSync(join(s.kept, '..')).map((n) => readFileSync(join(s.kept, '..', n), 'utf8'));
    assert.ok(kept.includes('theirs 1\n'));
    assert.equal(kept.filter((t) => t === 'unsynced edit\n').length >= 1, true);
  } finally {
    s.done();
  }
});

test('saveback: a later stale state replaces a kept notice and still shows the backup', async () => {
  const s = setup();
  try {
    await s.open();
    writeFileSync(s.copy, 'unsynced edit\n');
    writeFileSync(join(s.repo, 'README.md'), 'theirs 1\n');
    await s.sb.sync(s.copy);
    await s.refresh();
    assert.equal(s.sb.conflicts()[0].reason, 'kept');
    writeFileSync(join(s.repo, 'README.md'), 'theirs 2\n');
    assert.equal(await s.open(), false);
    const c = s.sb.conflicts()[0];
    assert.equal(c.reason, 'stale');
    assert.equal(readFileSync(c.yours, 'utf8'), 'unsynced edit\n');
  } finally {
    s.done();
  }
});

test('saveback: a write through a handle opened before Refresh copy survives in kept/', async () => {
  const { openSync, writeSync, closeSync } = await import('node:fs');
  const s = setup();
  try {
    await s.open();
    writeFileSync(join(s.repo, 'README.md'), 'theirs\n');
    const fd = openSync(s.copy, 'r+');
    try {
      assert.equal(await s.refresh(), true);
      writeSync(fd, 'LATE', 0);
    } finally {
      closeSync(fd);
    }
    assert.equal(s.copyText(), 'theirs\n');
    assert.match(readFileSync(s.kept, 'utf8'), /^LATE/);
  } catch (e) {
    // Windows refuses to rename a file that is open: refresh then changes nothing, which is also safe.
    if (process.platform !== 'win32') throw e;
  } finally {
    s.done();
  }
});

test('saveback: an old manifest never syncs the copy of x.yours when x is also tracked', async () => {
  const s = setup();
  try {
    writeFileSync(join(s.repo, 'README.md.yours'), 'real file\n');
    const yoursCopy = join(s.copies, 'repo', 'README.md.yours');
    // What 0.7.0 left behind: a conflict backup for README.md written over the copy of README.md.yours.
    writeFileSync(yoursCopy, 'backup of README.md\n');
    const base = (await import('node:crypto')).createHash('sha256').update('real file\n').digest('hex');
    writeFileSync(
      join(s.copies, MANIFEST),
      JSON.stringify({
        version: 1,
        links: {
          'repo/README.md': { repo: s.repo, file: 'README.md', base },
          'repo/README.md.yours': { repo: s.repo, file: 'README.md.yours', base },
        },
      }),
    );
    const sb = createSaveBack({ verify: async () => undefined });
    await sb.load(s.copies);
    assert.equal(await sb.sync(yoursCopy), 'untracked');
    // Reopening it does not save the backup bytes into the repo either.
    assert.equal(await sb.track(s.copies, yoursCopy, s.repo, 'README.md.yours', async () => readFileSync(join(s.repo, 'README.md.yours'))), false);
    assert.equal(readFileSync(join(s.repo, 'README.md.yours'), 'utf8'), 'real file\n');
  } finally {
    s.done();
  }
});

test('saveback: a refresh that cannot make the new copy says where the old one is', async () => {
  const s = setup();
  try {
    const sb = createSaveBack({
      verify: async () => undefined,
      // A folder appears where the new copy should go, so it cannot be created.
      afterMoveAside: async () => mkdirSync(s.copy),
    });
    const read = async () => readFileSync(join(s.repo, 'README.md'));
    await sb.track(s.copies, s.copy, s.repo, 'README.md', read);
    writeFileSync(s.copy, 'mine\n');
    writeFileSync(join(s.repo, 'README.md'), 'theirs\n');
    await sb.sync(s.copy);
    assert.equal(await sb.refresh(s.copy, s.repo, 'README.md', read), false);
    const c = sb.conflicts()[0];
    assert.equal(c.reason, 'kept');
    assert.equal(readFileSync(c.yours, 'utf8'), 'mine\n');
  } finally {
    s.done();
  }
});
