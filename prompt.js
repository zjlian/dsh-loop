import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BUILT_IN_MAINTENANCE_PROMPT } from './parser.js';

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
  env = process.env,
  home = os.homedir(),
} = {}) {
  const candidates = [];
  if (typeof cwd === 'string' && cwd.trim().length > 0) {
    candidates.push({
      file: path.join(cwd, '.dsh', 'loop.md'),
      source: '.dsh/loop.md',
    });
    candidates.push({
      file: path.join(cwd, '.claude', 'loop.md'),
      source: '.claude/loop.md',
    });
  }

  const userDshHome = path.join(home, '.dsh');
  const dshHome = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim().length > 0
    ? env.DSH_HOME
    : userDshHome;
  candidates.push({
    file: path.join(dshHome, 'loop.md'),
    source: path.resolve(dshHome) === path.resolve(userDshHome) ? '~/.dsh/loop.md' : path.join(dshHome, 'loop.md'),
  });
  if (path.resolve(dshHome) !== path.resolve(userDshHome)) {
    candidates.push({
      file: path.join(userDshHome, 'loop.md'),
      source: '~/.dsh/loop.md',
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
    return { text: trimmed, source: candidate.source };
  }

  return { text: BUILT_IN_MAINTENANCE_PROMPT, source: 'built-in maintenance prompt' };
}
