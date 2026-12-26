import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AUTONOMOUS_LOOP_CHECK } from './prompts.js';

export const MAX_LOOP_MD_BYTES = 25_000;

async function readLimited(file) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const buffer = Buffer.alloc(MAX_LOOP_MD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_LOOP_MD_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error !== null && typeof error === 'object'
      && (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR')) {
      return undefined;
    }
    throw error;
  } finally {
    await handle?.close();
  }
}

export async function resolveDefaultPrompt({
  cwd,
  home = os.homedir(),
} = {}) {
  const candidates = [];
  if (typeof cwd === 'string' && cwd.trim().length > 0) {
    candidates.push({
      file: path.join(cwd, '.claude', 'loop.md'),
      source: '.claude/loop.md',
    });
  }
  candidates.push({
    file: path.join(home, '.claude', 'loop.md'),
    source: '~/.claude/loop.md',
  });

  const seen = new Set();
  for (const candidate of candidates) {
    const key = path.resolve(candidate.file);
    if (seen.has(key)) continue;
    seen.add(key);
    const text = await readLimited(candidate.file);
    if (text === undefined) continue;
    const trimmed = text.trim();
    if (trimmed.length === 0) continue;
    return { text: trimmed, source: candidate.source, file: path.resolve(candidate.file) };
  }

  return { text: AUTONOMOUS_LOOP_CHECK, source: 'built-in autonomous check', file: undefined };
}
