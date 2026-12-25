import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BUILT_IN_MAINTENANCE_PROMPT } from '../src/parser.js';
import { MAX_LOOP_MD_BYTES, resolveDefaultPrompt } from '../src/prompt.js';

test('project .dsh/loop.md takes precedence over other default prompt sources', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-loop-prompt-'));
  try {
    const cwd = path.join(root, 'project');
    const home = path.join(root, 'home');
    await fs.mkdir(path.join(cwd, '.dsh'), { recursive: true });
    await fs.mkdir(path.join(cwd, '.claude'), { recursive: true });
    await fs.mkdir(path.join(home, '.dsh'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.dsh', 'loop.md'), 'project dsh prompt\n', 'utf8');
    await fs.writeFile(path.join(cwd, '.claude', 'loop.md'), 'project claude prompt\n', 'utf8');
    await fs.writeFile(path.join(home, '.dsh', 'loop.md'), 'user dsh prompt\n', 'utf8');

    const resolved = await resolveDefaultPrompt({
      cwd,
      home,
      env: { DSH_HOME: path.join(home, '.dsh') },
    });
    assert.deepEqual(resolved, { text: 'project dsh prompt', source: '.dsh/loop.md' });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('falls back to user loop.md and then the built-in maintenance prompt', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-loop-prompt-'));
  try {
    const cwd = path.join(root, 'project');
    const home = path.join(root, 'home');
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(home, '.claude'), { recursive: true });
    await fs.writeFile(path.join(home, '.claude', 'loop.md'), 'user claude prompt\n', 'utf8');

    const userResolved = await resolveDefaultPrompt({
      cwd,
      home,
      env: { DSH_HOME: path.join(home, '.dsh') },
    });
    assert.deepEqual(userResolved, { text: 'user claude prompt', source: '~/.claude/loop.md' });

    const missing = await resolveDefaultPrompt({
      cwd: path.join(root, 'empty-project'),
      home: path.join(root, 'empty-home'),
      env: { DSH_HOME: path.join(root, 'empty-home', '.dsh') },
    });
    assert.deepEqual(missing, {
      text: BUILT_IN_MAINTENANCE_PROMPT,
      source: 'built-in maintenance prompt',
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('truncates loop.md at 25,000 bytes and ignores empty files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-loop-prompt-'));
  try {
    const cwd = path.join(root, 'project');
    const home = path.join(root, 'home');
    await fs.mkdir(path.join(cwd, '.dsh'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.dsh', 'loop.md'), 'x'.repeat(30_000), 'utf8');
    const truncated = await resolveDefaultPrompt({
      cwd,
      home,
      env: { DSH_HOME: path.join(home, '.dsh') },
    });
    assert.equal(truncated.source, '.dsh/loop.md');
    assert.equal(Buffer.byteLength(truncated.text, 'utf8'), MAX_LOOP_MD_BYTES);

    await fs.writeFile(path.join(cwd, '.dsh', 'loop.md'), '  \n', 'utf8');
    const empty = await resolveDefaultPrompt({
      cwd,
      home,
      env: { DSH_HOME: path.join(home, '.dsh') },
    });
    assert.equal(empty.source, 'built-in maintenance prompt');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
