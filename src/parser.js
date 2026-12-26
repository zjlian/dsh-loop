import { AUTONOMOUS_DYNAMIC_SENTINEL, AUTONOMOUS_LOOP_CHECK } from './prompts.js';

export { AUTONOMOUS_DYNAMIC_SENTINEL };

export const TITLE_PREFIX = 'Loop · ';
export const LEGACY_SELF_PACED_MARKER = '[DSH LOOP · SELF-PACED]';
export const SELF_PACED_MARKER = LEGACY_SELF_PACED_MARKER;
export const CLAUDE_CODE_PARITY_VERSION = '2.1.358';

export const MIN_LOOP_INTERVAL_SECONDS = 60;
export const MAX_INTERVAL_SECONDS = 30 * 24 * 60 * 60;
export const MAX_LOOP_AGE_DAYS = 30;
export const MAX_LOOP_AGE_MS = MAX_LOOP_AGE_DAYS * 24 * 60 * 60 * 1000;
export const MAX_LOOP_TASKS_PER_SESSION = 50;
export const SELF_PACED_DELAY_MIN_SECONDS = 60;
export const SELF_PACED_DELAY_MAX_SECONDS = 3600;
export const MAX_TIMER_MS = 2_147_483_647;
export const BUILT_IN_MAINTENANCE_PROMPT = AUTONOMOUS_LOOP_CHECK;

export class LoopInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LoopInputError';
  }
}

const UNIT_SECONDS = {
  s: 1,
  m: 60,
  h: 60 * 60,
  d: 24 * 60 * 60,
};

const WORD_UNITS = {
  s: 's',
  sec: 's',
  secs: 's',
  second: 's',
  seconds: 's',
  m: 'm',
  min: 'm',
  mins: 'm',
  minute: 'm',
  minutes: 'm',
  h: 'h',
  hr: 'h',
  hrs: 'h',
  hour: 'h',
  hours: 'h',
  d: 'd',
  day: 'd',
  days: 'd',
};

// Cron can only express minute steps that divide 60 and hour steps that divide 24.
// Claude rounds intervals that do not map cleanly to the nearest usable cadence and
// tells the user what it picked.
const CLEAN_MINUTES = Object.freeze([1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60]);
const CLEAN_HOURS = Object.freeze([1, 2, 3, 4, 6, 8, 12, 24]);

function unitFromWord(word) {
  return WORD_UNITS[String(word).toLowerCase()] ?? null;
}

function nearestClean(value, allowed) {
  let best = allowed[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of allowed) {
    const distance = Math.abs(candidate - value);
    if (distance < bestDistance || (distance === bestDistance && candidate > best)) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

function daysResult(days) {
  const normalizedDays = Math.max(1, Math.round(days));
  if (normalizedDays > MAX_LOOP_AGE_DAYS) {
    throw new LoopInputError(`Interval is too long; the maximum is ${MAX_LOOP_AGE_DAYS} days.`);
  }
  return {
    amount: normalizedDays,
    unit: 'd',
    intervalSeconds: normalizedDays * UNIT_SECONDS.d,
    cronExpression: normalizedDays === 1 ? '0 0 * * *' : `0 0 */${normalizedDays} * *`,
    humanCadence: normalizedDays === 1 ? 'every day at midnight' : `every ${normalizedDays} days at midnight`,
  };
}

function hoursResult(hours) {
  if (!(hours > 0)) throw new LoopInputError('Interval must be at least 1 minute.');
  if (hours >= 24) return daysResult(hours / 24);
  const normalizedHours = nearestClean(hours, CLEAN_HOURS);
  if (normalizedHours === 24) return daysResult(1);
  return {
    amount: normalizedHours,
    unit: 'h',
    intervalSeconds: normalizedHours * UNIT_SECONDS.h,
    cronExpression: `0 */${normalizedHours} * * *`,
    humanCadence: `every ${normalizedHours}h`,
  };
}

function minutesResult(minutes) {
  if (!(minutes > 0)) throw new LoopInputError('Interval must be at least 1 minute.');
  if (minutes >= 60) return hoursResult(minutes / 60);
  const normalizedMinutes = nearestClean(minutes, CLEAN_MINUTES);
  if (normalizedMinutes === 60) return hoursResult(1);
  return {
    amount: normalizedMinutes,
    unit: 'm',
    intervalSeconds: normalizedMinutes * UNIT_SECONDS.m,
    cronExpression: `*/${normalizedMinutes} * * * *`,
    humanCadence: `every ${normalizedMinutes}m`,
  };
}

export function intervalToCron(amount, unit) {
  if (!Number.isSafeInteger(amount) || amount <= 0 || UNIT_SECONDS[unit] === undefined) {
    throw new LoopInputError('Interval must be a positive whole number of seconds, minutes, hours, or days.');
  }
  const requestedSeconds = amount * UNIT_SECONDS[unit];
  if (!Number.isSafeInteger(requestedSeconds) || requestedSeconds <= 0) {
    throw new LoopInputError('Interval is too large.');
  }
  if (requestedSeconds > MAX_INTERVAL_SECONDS) {
    throw new LoopInputError(`Interval is too long; the maximum is ${MAX_INTERVAL_SECONDS / (24 * 60 * 60)} days.`);
  }

  let result;
  if (unit === 's') result = minutesResult(Math.ceil(amount / 60));
  else if (unit === 'm') result = minutesResult(amount);
  else if (unit === 'h') result = hoursResult(amount);
  else result = daysResult(amount);

  return {
    ...result,
    requestedSeconds,
    rounded: result.intervalSeconds !== requestedSeconds,
  };
}

function parseTrailingEvery(input) {
  const match = /(?:^|\s)every\s+(\d+)\s*([a-z]+)\s*$/i.exec(input);
  if (match === null) return null;
  const unit = unitFromWord(match[2]);
  if (unit === null) return null;
  return {
    amount: Number(match[1]),
    unit,
    prompt: input.slice(0, match.index).trim(),
  };
}

export function parseLoopInput(rawInput) {
  const input = String(rawInput ?? '').trim();
  const originalInput = input;

  // Rule 1: leading token such as 5m, 2h, 30s, 1d. The token must be the whole
  // first whitespace-delimited token so "5minutes" is not mistaken for an interval.
  const leading = /^(\d+)([smhd])(?=\s|$)/i.exec(input);
  if (leading !== null) {
    const prompt = input.slice(leading[0].length).trim();
    return {
      kind: 'create',
      mode: 'fixed',
      prompt,
      originalInput,
      ...intervalToCron(Number(leading[1]), leading[2].toLowerCase()),
    };
  }

  // Rule 2: trailing "every <N><unit>" or "every <N> <unit-word>" clause.
  // Only a time expression counts, so "check every PR" stays a dynamic prompt.
  const trailing = parseTrailingEvery(input);
  if (trailing !== null) {
    return {
      kind: 'create',
      mode: 'fixed',
      prompt: trailing.prompt,
      originalInput,
      ...intervalToCron(trailing.amount, trailing.unit),
    };
  }

  // Rule 3: no interval -> self-paced dynamic mode.
  return { kind: 'create', mode: 'dynamic', prompt: input, originalInput };
}

export function parseLoopControl(rawInput) {
  const input = String(rawInput ?? '').trim();
  const lower = input.toLowerCase();
  if (lower.length === 0 || lower === 'help' || lower === '--help' || lower === '-h' || lower === '?') {
    return { kind: 'help' };
  }
  if (lower === 'list' || lower === 'status' || lower === 'ls') return { kind: 'list' };
  if (lower === 'stop' || lower === 'cancel') return { kind: 'stop' };
  const stop = /^(?:stop|cancel)\s+(\S+)$/i.exec(input);
  if (stop !== null) return { kind: 'stop', target: stop[1] };
  if (lower === 'pause') throw new LoopInputError('Usage: /loops pause <id>. Use /loops list to find an id.');
  if (lower === 'resume') throw new LoopInputError('Usage: /loops resume <id>. Use /loops list to find an id.');
  if (lower === 'show' || lower === 'view') {
    throw new LoopInputError('Usage: /loops show <id>. Use /loops list to find an id.');
  }
  const pause = /^pause\s+(\S+)$/i.exec(input);
  if (pause !== null) return { kind: 'pause', target: pause[1] };
  const resume = /^resume\s+(\S+)$/i.exec(input);
  if (resume !== null) return { kind: 'resume', target: resume[1] };
  const show = /^(?:show|view)\s+(\S+)$/i.exec(input);
  if (show !== null) return { kind: 'show', target: show[1] };
  throw new LoopInputError('Usage: /loops [list | show <id> | pause <id> | resume <id> | stop [id|all] | help]');
}

export function formatDuration(seconds) {
  let rest = Math.max(0, Math.floor(seconds));
  const days = Math.floor(rest / 86400);
  rest %= 86400;
  const hours = Math.floor(rest / 3600);
  rest %= 3600;
  const minutes = Math.floor(rest / 60);
  rest %= 60;
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (rest > 0 || parts.length === 0) parts.push(`${rest}s`);
  return parts.join(' ');
}

export function summarizeText(text, maxLength = 100) {
  const collapsed = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return 'maintenance';
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLength - 1))}…`;
}

export function loopTitle(prompt) {
  return `${TITLE_PREFIX}${summarizeText(prompt, 100)}`;
}

export function isLoopTask(task) {
  if (typeof task?.title === 'string' && task.title.startsWith(TITLE_PREFIX)) return true;
  return String(task?.prompt ?? '').startsWith(LEGACY_SELF_PACED_MARKER);
}

export function isLegacySelfPacedTask(task) {
  return String(task?.prompt ?? '').startsWith(LEGACY_SELF_PACED_MARKER);
}

export function isSelfPacedLoopTask(task) {
  return isLoopTask(task) && task.kind === 'after';
}

export function extractUserPrompt(task) {
  const prompt = String(task?.prompt ?? '');
  if (!prompt.startsWith(LEGACY_SELF_PACED_MARKER)) return prompt;
  const marker = '\nTask:\n';
  const index = prompt.indexOf(marker);
  return index === -1 ? prompt : prompt.slice(index + marker.length).trim();
}

export function loopTaskSummary(task) {
  const title = typeof task?.title === 'string' ? task.title : '';
  if (title.startsWith(TITLE_PREFIX)) return title.slice(TITLE_PREFIX.length);
  return summarizeText(extractUserPrompt(task), 100);
}

export function shortLoopId(id) {
  const raw = String(id);
  const uuid = raw.startsWith('schedule-') ? raw.slice('schedule-'.length) : raw;
  return uuid.slice(0, 8);
}

export function matchesLoopId(taskId, query) {
  const rawTaskId = String(taskId).toLowerCase();
  let normalized = String(query).trim().toLowerCase();
  if (normalized.length === 0) return false;
  if (normalized.startsWith('schedule-')) normalized = normalized.slice('schedule-'.length);
  const uuid = rawTaskId.startsWith('schedule-') ? rawTaskId.slice('schedule-'.length) : rawTaskId;
  if (normalized === rawTaskId || normalized === uuid) return true;
  return normalized.length >= 4 && uuid.startsWith(normalized);
}

export function clampWakeupDelay(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new LoopInputError('delaySeconds must be a finite number.');
  }
  const delaySeconds = Math.min(
    SELF_PACED_DELAY_MAX_SECONDS,
    Math.max(SELF_PACED_DELAY_MIN_SECONDS, Math.round(value)),
  );
  return {
    delaySeconds,
    wasClamped: value < SELF_PACED_DELAY_MIN_SECONDS || value > SELF_PACED_DELAY_MAX_SECONDS,
  };
}

export function expiryOfLoop(task) {
  const raw = task?.createdAt ?? task?.updatedAt;
  if (typeof raw !== 'string') return null;
  const createdAt = Date.parse(raw);
  return Number.isFinite(createdAt) ? createdAt + MAX_LOOP_AGE_MS : null;
}

export function isExpiredLoop(task, now = Date.now()) {
  const expiry = expiryOfLoop(task);
  return expiry !== null && now >= expiry;
}

export const HELP_TEXT = [
  '/loop — recurring or self-paced prompts in this session (Claude Code-compatible)',
  '',
  'Usage:',
  '  /loop [interval] <prompt>     Fixed interval, e.g. /loop 5m check the deploy',
  '  /loop <prompt> every 2 hours  Interval clause at the end',
  '  /loop <prompt>                Self-paced: the model chooses the next delay in 60–3600s',
  '  /loop [interval]              Use loop.md or the built-in autonomous maintenance check',
  '  /loop                         Self-paced autonomous or loop.md tasks',
  '',
  'DSH extensions:',
  '  /loops list | show <id> | pause <id> | resume <id> | stop [id|all] | help',
  '',
  'Units: s, m, h, d. Seconds round up to a minute; intervals that do not map to a clean cron cadence are rounded and reported.',
  'Default prompt files: <cwd>/.claude/loop.md, then ~/.claude/loop.md (25,000 bytes max).',
  'Loops expire after 30 days. Use /loops stop <id|all> to cancel sooner.',
].join('\n');
