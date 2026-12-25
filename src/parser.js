export const TITLE_PREFIX = 'Loop · ';
export const SELF_PACED_MARKER = '[DSH LOOP · SELF-PACED]';
export const SELF_PACED_POLICY_VERSION = 'dsh-loop-policy-v2';

export const MAX_INTERVAL_SECONDS = 30 * 24 * 60 * 60;
export const WORKING_DELAY_MIN_SECONDS = 30;
export const WORKING_DELAY_MAX_SECONDS = 180;
export const WAITING_DELAY_MIN_SECONDS = 181;
export const WAITING_DELAY_MAX_SECONDS = 1800;
export const IDLE_DELAY_MIN_SECONDS = 1801;
export const IDLE_DELAY_MAX_SECONDS = 3600;
export const SELF_PACED_DELAY_RANGES = Object.freeze({
  working: { min: WORKING_DELAY_MIN_SECONDS, max: WORKING_DELAY_MAX_SECONDS },
  waiting: { min: WAITING_DELAY_MIN_SECONDS, max: WAITING_DELAY_MAX_SECONDS },
  idle: { min: IDLE_DELAY_MIN_SECONDS, max: IDLE_DELAY_MAX_SECONDS },
});
export const INITIAL_SELF_PACED_DELAY_SECONDS = 1;

export const BUILT_IN_MAINTENANCE_PROMPT = [
  'Continue any unfinished work from the conversation.',
  'If there is an active branch or pull request, check CI, review comments, and merge conflicts, and address any actionable failures.',
  'If nothing else is pending, do a focused cleanup pass for bugs or unnecessary complexity in the work just completed.',
  'Keep changes minimal, verify what you change, and report what changed and what remains.',
  'If there is nothing useful to do, say so briefly.',
].join(' ');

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

function parseCompactDuration(text) {
  const re = /(\d+)\s*([smhd])/gi;
  let consumed = 0;
  let total = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match.index !== consumed) return null;
    consumed = re.lastIndex;
    total += Number(match[1]) * UNIT_SECONDS[match[2].toLowerCase()];
    if (!Number.isSafeInteger(total)) return null;
  }
  if (consumed === 0 || consumed !== text.length) return null;
  return total;
}

function parseWordDuration(text) {
  const match = /^(\d+)\s*([a-z]+)$/i.exec(text.trim());
  if (match === null) return null;
  const unit = WORD_UNITS[match[2].toLowerCase()];
  if (unit === undefined) return null;
  const total = Number(match[1]) * UNIT_SECONDS[unit];
  return Number.isSafeInteger(total) ? total : null;
}

function matchDurationAtStart(text) {
  const compact = /^(\d+(?:[smhd]\d+)*[smhd])(?=\s|$)/i.exec(text);
  if (compact !== null) {
    const seconds = parseCompactDuration(compact[1]);
    if (seconds !== null) return { seconds, length: compact[0].length };
  }
  const words = /^(\d+\s*[a-z]+)(?=\s|$|[,;:])/i.exec(text);
  if (words !== null) {
    const seconds = parseWordDuration(words[1]);
    if (seconds !== null) return { seconds, length: words[0].length };
  }
  return null;
}

function normalizeInterval(rawSeconds) {
  if (!Number.isSafeInteger(rawSeconds) || rawSeconds <= 0) {
    throw new LoopInputError('Interval must be a positive whole number of seconds, minutes, hours, or days.');
  }
  let seconds = rawSeconds;
  if (seconds < 60) seconds = 60;
  if (seconds % 60 !== 0) seconds = Math.ceil(seconds / 60) * 60;
  if (seconds > MAX_INTERVAL_SECONDS) {
    throw new LoopInputError(`Interval is too long; the maximum is ${MAX_INTERVAL_SECONDS / (24 * 60 * 60)} days.`);
  }
  return seconds;
}

function parseTrailingEvery(input) {
  const match = /(?:^|\s)every\s+([^\s].*?)\s*$/i.exec(input);
  if (match === null) return null;
  const durationText = match[1].trim();
  const seconds = parseCompactDuration(durationText) ?? parseWordDuration(durationText);
  if (seconds === null) return null;
  const prompt = input.slice(0, match.index).trim();
  return { seconds, prompt };
}

function parseIntervalAndPrompt(input) {
  let leading = null;
  let remainder = input;
  const everyPrefix = /^every\s+([\s\S]+)$/i.exec(input);
  if (everyPrefix !== null) {
    const duration = matchDurationAtStart(everyPrefix[1]);
    if (duration !== null) {
      leading = duration;
      remainder = everyPrefix[1].slice(duration.length).trim();
    }
  } else {
    const duration = matchDurationAtStart(input);
    if (duration !== null) {
      leading = duration;
      remainder = input.slice(duration.length).trim();
    }
  }

  if (leading !== null) {
    const trailing = parseTrailingEvery(remainder);
    if (trailing !== null) {
      throw new LoopInputError('Specify the interval only once, either before the prompt or as a trailing "every ..." clause.');
    }
    return { mode: 'fixed', requestedSeconds: leading.seconds, intervalSeconds: normalizeInterval(leading.seconds), prompt: remainder };
  }

  const trailing = parseTrailingEvery(input);
  if (trailing !== null) {
    return {
      mode: 'fixed',
      requestedSeconds: trailing.seconds,
      intervalSeconds: normalizeInterval(trailing.seconds),
      prompt: trailing.prompt,
    };
  }

  return { mode: 'dynamic', prompt: input };
}

export function parseLoopInput(rawInput) {
  const input = String(rawInput ?? '').trim();
  if (input.length === 0) {
    return { kind: 'create', mode: 'dynamic', prompt: '' };
  }

  const lower = input.toLowerCase();
  if (lower === 'help' || lower === '--help' || lower === '-h' || lower === '?') {
    return { kind: 'help' };
  }
  if (lower === 'list' || lower === 'status' || lower === 'ls') {
    return { kind: 'list' };
  }
  if (lower === 'stop' || lower === 'cancel') {
    return { kind: 'stop' };
  }
  const stop = /^(?:stop|cancel)\s+(\S+)$/i.exec(input);
  if (stop !== null) {
    return { kind: 'stop', target: stop[1] };
  }
  if (lower === 'pause') {
    throw new LoopInputError('Usage: /loop pause <id>. Use /loop list to find an id.');
  }
  if (lower === 'resume') {
    throw new LoopInputError('Usage: /loop resume <id>. Use /loop list to find an id.');
  }
  if (lower === 'show' || lower === 'view') {
    throw new LoopInputError('Usage: /loop show <id>. Use /loop list to find an id.');
  }
  const pause = /^pause\s+(\S+)$/i.exec(input);
  if (pause !== null) return { kind: 'pause', target: pause[1] };
  const resume = /^resume\s+(\S+)$/i.exec(input);
  if (resume !== null) return { kind: 'resume', target: resume[1] };
  const show = /^(?:show|view)\s+(\S+)$/i.exec(input);
  if (show !== null) return { kind: 'show', target: show[1] };

  return { kind: 'create', ...parseIntervalAndPrompt(input) };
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
  return typeof task?.title === 'string' && task.title.startsWith(TITLE_PREFIX);
}

export function extractUserPrompt(task) {
  const prompt = String(task?.prompt ?? '');
  if (!prompt.startsWith(SELF_PACED_MARKER)) return prompt;
  const marker = '\nTask:\n';
  const index = prompt.indexOf(marker);
  return index === -1 ? prompt : prompt.slice(index + marker.length).trim();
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

export function renderSelfPacedPrompt(taskPrompt) {
  return [
    SELF_PACED_MARKER,
    `Continuation policy: ${SELF_PACED_POLICY_VERSION}`,
    'You are running one iteration of a self-paced loop.',
    '',
    'Continuation rules:',
    '- Do not end the turn while the task still has an actionable next step. Keep working in this turn until the current concrete step is done or you are genuinely blocked.',
    '- The user requires unfinished work to continue promptly. Do not use a long delay as a break or as a way to reduce workload.',
    '- Only call `loop_wakeup` after you have finished the loop goal or cannot make further progress in this turn.',
    '- If the loop goal is fully complete, or continuing would be pointless, call `loop_wakeup` with schedule_id and stop: true.',
    '- If actionable work remains after this turn, you MUST use state="working" and delay_seconds from 30 through 180 (prefer 30–60). Never use waiting or idle just because one sub-task or one turn finished.',
    '- Use state="waiting" (delay_seconds 181–1800) only when a concrete external blocker prevents progress now (for example a build, device, CI, or user response still running). Name the blocker in reason.',
    '- Use state="idle" (delay_seconds 1801–3600) only when there is no actionable work left and the user wants continued periodic monitoring. Explain why in reason.',
    '- To continue, call the `loop_wakeup` tool with schedule_id (the schedule_id_json value from this message), state, delay_seconds, and a short reason.',
    '- If you do not call `loop_wakeup`, the loop ends after this iteration.',
    '- In your final reply, state the chosen state, delay (or that the loop stopped), and the reason.',
    '',
    'Task:',
    taskPrompt,
  ].join('\n');
}

export const HELP_TEXT = [
  '/loop — recurring prompts in this session',
  '',
  'Usage:',
  '  /loop [interval] <prompt>     Fixed interval, e.g. /loop 5m check the deploy',
  '  /loop <prompt> every 2 hours  Interval clause at the end of the prompt',
  '  /loop <prompt>                Self-paced: 30–180s wakeups while work remains',
  '  /loop [interval]              Use the default maintenance prompt',
  '  /loop                         Self-paced default maintenance loop',
  '  /loop list                    List active and paused loops in this session',
  '  /loop show <id>               Show one loop',
  '  /loop pause <id>              Pause a loop without deleting it',
  '  /loop resume <id>             Resume a paused loop',
  '  /loop stop <id|all>           Stop one loop or all loops in this session',
  '  /loop stop                    Stop the only active loop in this session',
  '  /loop help                    Show this help',
  '',
  'Intervals use s, m, h, or d. Seconds round up to one minute. Maximum interval: 30 days.',
  'Default prompt order: .dsh/loop.md, .claude/loop.md, $DSH_HOME/loop.md, ~/.claude/loop.md, then the built-in maintenance prompt.',
].join('\n');
