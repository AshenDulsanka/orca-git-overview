import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSaveBack, MANIFEST } from '../src/saveback';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'saveback-'));
  const repo = join(root, 'repo');
  const copies = join(root, 'ws', '.orca-overview', 'files');
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(copies, 'repo'), { recursive: true });
  writeFileSync(join(repo, 'README.md'), 'old\n');
  const copy = join(copies, 'repo', 'README.md');
  const sb = createSaveBack({ verify: async () => undefined });
  const open = async () => {
    const content = readFileSync(join(repo, 'README.md'));
    await sb.track(copies, copy, repo, 'README.md', content);
    writeFileSync(copy, content);
  };
  return { root, repo, copies, copy, sb, open, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('saveback: saving the copy writes it to the repo file', async () => {
  const s = setup();
  try {
    await s.open();
    assert.equal(await s.sb.sync(s.copy), 'same');
    writeFileSync(s.copy, 'new\n');
    assert.equal(await s.sb.sync(s.copy), 'saved');
    assert.equal(readFileSync(join(s.repo, 'README.md'), 'utf8'), 'new\n');
    // A second save builds on the first.
    writeFileSync(s.copy, 'newer\n');
    assert.equal(await s.sb.sync(s.copy), 'saved');
    assert.equal(readFileSync(join(s.repo, 'README.md'), 'utf8'), 'newer\n');
    assert.deepEqual(s.sb.conflicts(), []);
  } finally {
    s.done();
  }
});

test('saveback: a repo file changed elsewhere is never overwritten; the edit is kept as .yours', async () => {
  const s = setup();
  try {
    await s.open();
    writeFileSync(join(s.repo, 'README.md'), 'theirs\n');
    writeFileSync(s.copy, 'mine\n');
    assert.equal(await s.sb.sync(s.copy), 'conflict');
    assert.equal(readFileSync(join(s.repo, 'README.md'), 'utf8'), 'theirs\n');
    assert.equal(readFileSync(s.copy + '.yours', 'utf8'), 'mine\n');
    assert.equal(s.sb.conflicts().length, 1);
    // Opening it again from the panel starts over from the repo version.
    await s.open();
    assert.deepEqual(s.sb.conflicts(), []);
    assert.equal(readFileSync(s.copy, 'utf8'), 'theirs\n');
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
    assert.equal(readFileSync(s.copy + '.yours', 'utf8'), 'mine\n');

    const sb2 = createSaveBack({
      verify: async () => {
        throw new Error('no');
      },
    });
    writeFileSync(join(s.repo, 'README.md'), 'old\n');
    await sb2.track(s.copies, s.copy, s.repo, 'README.md', Buffer.from('old\n'));
    writeFileSync(s.copy, 'x\n');
    assert.equal(await sb2.sync(s.copy), 'conflict');
    assert.equal(readFileSync(join(s.repo, 'README.md'), 'utf8'), 'old\n');
  } finally {
    s.done();
  }
});

test('saveback: the watcher saves a changed copy and skips its own files', async () => {
  const s = setup();
  const sb = createSaveBack({ verify: async () => undefined, watch: true });
  try {
    const content = readFileSync(join(s.repo, 'README.md'));
    await sb.track(s.copies, s.copy, s.repo, 'README.md', content);
    writeFileSync(s.copy, 'watched\n');
    writeFileSync(s.copy + '.yours', 'ignored\n');
    const deadline = Date.now() + 5_000;
    while (readFileSync(join(s.repo, 'README.md'), 'utf8') !== 'watched\n' && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 100));
    assert.equal(readFileSync(join(s.repo, 'README.md'), 'utf8'), 'watched\n');
    assert.deepEqual(sb.conflicts(), []);
  } finally {
    sb.close();
    s.done();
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
    assert.equal(readFileSync(join(s.repo, 'README.md'), 'utf8'), 'after restart\n');
    assert.equal(await again.sync(join(s.copies, MANIFEST)), 'untracked');
  } finally {
    s.done();
  }
});
