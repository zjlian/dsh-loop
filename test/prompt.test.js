import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AUTONOMOUS_LOOP_CHECK } from '../src/prompts.js';
import { MAX_LOOP_MD_BYTES, resolveDefaultPrompt } from '../src/prompt.js';

test('project .claude/loop.md takes precedence like Claude Code', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-loop-prompt-'));
  try {
    const cwd = path.join(root, 'project');
    const home = path.join(root, 'home');
    await fs.mkdir(path.join(cwd, '.claude'), { recursive: true });
    await fs.mkdir(path.join(home, '.claude'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.claude', 'loop.md'), 'project claude prompt\n', 'utf8');
    await fs.writeFile(path.join(home, '.claude', 'loop.md'), 'user claude prompt\n', 'utf8');

    const resolved = await resolveDefaultPrompt({ cwd, home });
    assert.equal(resolved.text, 'project claude prompt');
    assert.equal(resolved.source, '.claude/loop.md');
    assert.equal(resolved.file, path.resolve(cwd, '.claude', 'loop.md'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('falls back to user ~/.claude/loop.md and then the built-in autonomous check', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-loop-prompt-'));
  try {
    const cwd = path.join(root, 'project');
    const home = path.join(root, 'home');
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(home, '.claude'), { recursive: true });
    await fs.writeFile(path.join(home, '.claude', 'loop.md'), 'user claude prompt\n', 'utf8');

    const userResolved = await resolveDefaultPrompt({ cwd, home });
    assert.equal(userResolved.text, 'user claude prompt');
    assert.equal(userResolved.source, '~/.claude/loop.md');
    assert.equal(userResolved.file, path.resolve(home, '.claude', 'loop.md'));

    const missing = await resolveDefaultPrompt({
      cwd: path.join(root, 'empty-project'),
      home: path.join(root, 'empty-home'),
    });
    assert.equal(missing.text, AUTONOMOUS_LOOP_CHECK);
    assert.equal(missing.source, 'built-in autonomous check');
    assert.equal(missing.file, undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('DSH-specific .dsh/loop.md is ignored for Claude alignment', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-loop-prompt-'));
  try {
    const cwd = path.join(root, 'project');
    const home = path.join(root, 'home');
    await fs.mkdir(path.join(cwd, '.dsh'), { recursive: true });
    await fs.mkdir(path.join(home, '.dsh'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.dsh', 'loop.md'), 'legacy project prompt\n', 'utf8');
    await fs.writeFile(path.join(home, '.dsh', 'loop.md'), 'legacy user prompt\n', 'utf8');
    const resolved = await resolveDefaultPrompt({ cwd, home });
    assert.equal(resolved.source, 'built-in autonomous check');
    assert.equal(resolved.text, AUTONOMOUS_LOOP_CHECK);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('truncates loop.md at 25,000 bytes and ignores empty files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-loop-prompt-'));
  try {
    const cwd = path.join(root, 'project');
    const home = path.join(root, 'home');
    await fs.mkdir(path.join(cwd, '.claude'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.claude', 'loop.md'), 'x'.repeat(30_000), 'utf8');
    const truncated = await resolveDefaultPrompt({ cwd, home });
    assert.equal(truncated.source, '.claude/loop.md');
    assert.equal(Buffer.byteLength(truncated.text, 'utf8'), MAX_LOOP_MD_BYTES);

    await fs.writeFile(path.join(cwd, '.claude', 'loop.md'), '  \n', 'utf8');
    const empty = await resolveDefaultPrompt({ cwd, home });
    assert.equal(empty.source, 'built-in autonomous check');
    assert.equal(empty.file, undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
