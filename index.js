import {
  BUILT_IN_MAINTENANCE_PROMPT,
  HELP_TEXT,
  INITIAL_SELF_PACED_DELAY_SECONDS,
  SELF_PACED_DELAY_RANGES,
  SELF_PACED_MARKER,
  SELF_PACED_POLICY_VERSION,
  WORKING_DELAY_MIN_SECONDS,
  LoopInputError,
  extractUserPrompt,
  formatDuration,
  isLoopTask,
  loopTitle,
  matchesLoopId,
  parseLoopInput,
  renderSelfPacedPrompt,
  shortLoopId,
  summarizeText,
} from './src/parser.js';
import { resolveDefaultPrompt } from './src/prompt.js';

export const name = 'dsh-loop';
export const inject = ['commands', 'schedule', 'tools'];

const COMMAND_DESCRIPTION = 'Run a prompt repeatedly in this session';
const COMMAND_INPUT_HINT = '[interval] <prompt> | <prompt> every 2 hours | list | stop <id|all> | help';
const TOOL_DESCRIPTION = [
  'Continue or stop a self-paced /loop iteration.',
  'Call this only during a self-paced /loop reminder and use the schedule_id_json value from that message as schedule_id.',
  'Do not end the turn while actionable work remains. Continue in the same turn; only call this tool when the loop goal is complete or the turn cannot make further progress.',
  'To continue, provide state and delay_seconds: state="working" requires 30–180 seconds and is mandatory for unfinished actionable work (prefer 30–60); state="waiting" allows 181–1800 seconds only for a concrete external blocker; state="idle" allows 1801–3600 seconds only when no actionable work remains and monitoring should continue.',
  'Use stop: true only when the loop goal is complete or another iteration is pointless.',
].join(' ');

function success(text) {
  return { kind: 'success', text };
}

function failure(text) {
  return { kind: 'error', text };
}

function formatLocal(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

function ownedLoop(task, agent) {
  return isLoopTask(task)
    && task.target?.kind === 'session'
    && task.target.sessionId === agent.session.id;
}

function modeDescription(task) {
  if (task.kind === 'every') return `fixed · every ${formatDuration(task.everySeconds)}`;
  if (task.kind === 'after' && String(task.prompt ?? '').includes(SELF_PACED_MARKER)) return 'self-paced';
  if (task.kind === 'cron') return `cron · ${task.expression}`;
  return String(task.kind ?? 'scheduled');
}

async function createLoop(ctx, invocation, parsed) {
  const agent = invocation.agent;
  const depth = agent.session.header.delegationDepth ?? 0;
  if (depth > 0) {
    return failure('Loops cannot be created from a delegated subagent session.');
  }

  let promptText = parsed.prompt.trim();
  let promptSource = 'inline';
  if (promptText.length === 0) {
    try {
      const resolved = await resolveDefaultPrompt({ cwd: agent.session.header.cwd });
      promptText = resolved.text;
      promptSource = resolved.source;
    } catch (error) {
      ctx.logger?.warn?.(`dsh-loop: could not read loop.md, using the built-in maintenance prompt: ${String(error)}`);
      promptText = BUILT_IN_MAINTENANCE_PROMPT;
      promptSource = 'built-in maintenance prompt';
    }
  }

  const timing = parsed.mode === 'fixed'
    ? { kind: 'every', every_seconds: parsed.intervalSeconds }
    : { kind: 'after', after_seconds: INITIAL_SELF_PACED_DELAY_SECONDS };
  const storedPrompt = parsed.mode === 'dynamic' ? renderSelfPacedPrompt(promptText) : promptText;
  const entry = await ctx.schedule.create({
    title: loopTitle(promptText),
    prompt: storedPrompt,
    timing,
    target: { kind: 'session', sessionId: agent.session.id },
  }, agent.session.id, invocation.signal);

  const id = shortLoopId(entry.id);
  const lines = ['Loop started.', `ID: ${id}`];
  if (parsed.mode === 'fixed') {
    lines.push(`Mode: fixed · every ${formatDuration(parsed.intervalSeconds)}`);
    if (parsed.requestedSeconds !== parsed.intervalSeconds) {
      lines.push(`Rounded up from ${formatDuration(parsed.requestedSeconds)} to ${formatDuration(parsed.intervalSeconds)}.`);
    }
  } else {
    lines.push('Mode: self-paced · first iteration in 1s; unfinished actionable work continues with 30–180s wakeups');
  }
  lines.push(`Next run: ${formatLocal(entry.scheduledAt)}`);
  if (promptSource === 'inline') lines.push(`Prompt: ${summarizeText(promptText, 100)}`);
  else lines.push(`Prompt: default (${promptSource})`);
  lines.push(`Stop: /loop stop ${id}`);
  return success(lines.join('\n'));
}

async function listLoops(ctx, agent) {
  const tasks = await ctx.schedule.catalog();
  const visible = tasks
    .filter(task => ownedLoop(task, agent) && task.status !== 'ended')
    .sort((left, right) => left.scheduledAt.localeCompare(right.scheduledAt) || left.id.localeCompare(right.id));
  if (visible.length === 0) {
    return success('No active or paused loops in this session. Start one with /loop 5m <prompt> or /loop <prompt>.');
  }
  const lines = [`Loops in this session (${visible.length}):`];
  for (const task of visible) {
    lines.push(`- ${shortLoopId(task.id)} · ${task.status} · ${modeDescription(task)} · next ${formatLocal(task.scheduledAt)}`);
    lines.push(`  ${summarizeText(extractUserPrompt(task), 100)}`);
  }
  lines.push('', 'Stop with /loop stop <id> or /loop stop all.');
  return success(lines.join('\n'));
}

function resolveLoopTask(tasks, target) {
  const candidates = tasks.filter(task => matchesLoopId(task.id, target));
  if (candidates.length === 0) {
    return { error: `No loop in this session matches "${target}". Use /loop list to see loops.` };
  }
  if (candidates.length > 1) {
    return { error: `Ambiguous loop id "${target}". Matches: ${candidates.map(task => shortLoopId(task.id)).join(', ')}.` };
  }
  return { task: candidates[0] };
}

async function pauseLoop(ctx, agent, target, signal) {
  const tasks = (await ctx.schedule.catalog()).filter(task => ownedLoop(task, agent));
  const match = resolveLoopTask(tasks, target);
  if (match.error !== undefined) return failure(match.error);
  const task = match.task;
  if (task.status === 'paused') return success(`Loop ${shortLoopId(task.id)} is already paused.`);
  if (task.status === 'ended') return failure(`Loop ${shortLoopId(task.id)} has ended; start a new loop.`);
  const result = await ctx.schedule.edit({
    id: task.id,
    action: 'update',
    patch: { active: false },
  }, agent.session.id, signal);
  if (result === null || typeof result !== 'object' || result.status !== 'paused') {
    return failure(`Loop ${shortLoopId(task.id)} could not be paused; it may have changed.`);
  }
  return success(`Paused loop ${shortLoopId(task.id)}. Resume with /loop resume ${shortLoopId(task.id)}.`);
}

async function resumeLoop(ctx, agent, target, signal) {
  const tasks = (await ctx.schedule.catalog()).filter(task => ownedLoop(task, agent));
  const match = resolveLoopTask(tasks, target);
  if (match.error !== undefined) return failure(match.error);
  const task = match.task;
  if (task.status === 'active') return success(`Loop ${shortLoopId(task.id)} is already active.`);
  if (task.status === 'ended') return failure(`Loop ${shortLoopId(task.id)} has ended; start a new loop with /loop.`);
  const result = await ctx.schedule.edit({
    id: task.id,
    action: 'update',
    patch: { active: true },
  }, agent.session.id, signal);
  if (result === null || typeof result !== 'object' || result.status !== 'active') {
    return failure(`Loop ${shortLoopId(task.id)} could not be resumed; it may have changed.`);
  }
  return success(`Resumed loop ${shortLoopId(task.id)}. Next run: ${formatLocal(result.scheduledAt)}.`);
}

async function showLoop(ctx, agent, target) {
  const tasks = (await ctx.schedule.catalog()).filter(task => ownedLoop(task, agent));
  const match = resolveLoopTask(tasks, target);
  if (match.error !== undefined) return failure(match.error);
  const task = match.task;
  const lines = [
    `Loop ${shortLoopId(task.id)}`,
    `ID: ${task.id}`,
    `Status: ${task.status}`,
    `Mode: ${modeDescription(task)}`,
    `Next run: ${formatLocal(task.scheduledAt)}`,
    `Prompt: ${summarizeText(extractUserPrompt(task), 200)}`,
  ];
  if (task.lastDelivery !== undefined) {
    lines.push(`Last delivery: ${formatLocal(task.lastDelivery.deliveredAt)}`);
  }
  if (task.status === 'paused') lines.push(`Resume with /loop resume ${shortLoopId(task.id)}.`);
  lines.push(`Stop with /loop stop ${shortLoopId(task.id)}.`);
  return success(lines.join('\n'));
}

async function deleteLoop(ctx, agent, task, signal) {
  const result = await ctx.schedule.edit({ id: task.id, action: 'delete' }, agent.session.id, signal);
  return result !== null && typeof result === 'object' && result.deleted === true;
}

async function stopLoops(ctx, agent, target, signal) {
  const tasks = (await ctx.schedule.catalog()).filter(task => ownedLoop(task, agent));
  const active = tasks.filter(task => task.status === 'active');

  if (target !== undefined && target.toLowerCase() === 'all') {
    if (tasks.length === 0) return success('No loops to stop in this session.');
    let stopped = 0;
    const failures = [];
    for (const task of tasks) {
      try {
        if (await deleteLoop(ctx, agent, task, signal)) stopped += 1;
        else failures.push(shortLoopId(task.id));
      } catch (error) {
        failures.push(`${shortLoopId(task.id)} (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    if (failures.length > 0) {
      return failure(`Stopped ${stopped} loop${stopped === 1 ? '' : 's'}; could not stop: ${failures.join(', ')}.`);
    }
    return success(`Stopped ${stopped} loop${stopped === 1 ? '' : 's'}.`);
  }

  if (target === undefined) {
    if (active.length === 0) return success('No active loops in this session.');
    if (active.length > 1) {
      return failure('Multiple active loops. Use /loop list, then /loop stop <id> or /loop stop all.');
    }
    const task = active[0];
    return await deleteLoop(ctx, agent, task, signal)
      ? success(`Stopped loop ${shortLoopId(task.id)}.`)
      : failure(`Loop ${shortLoopId(task.id)} could not be stopped; it may have changed.`);
  }

  const candidates = tasks.filter(task => matchesLoopId(task.id, target));
  if (candidates.length === 0) {
    return failure(`No loop in this session matches "${target}". Use /loop list to see active loops.`);
  }
  if (candidates.length > 1) {
    return failure(`Ambiguous loop id "${target}". Matches: ${candidates.map(task => shortLoopId(task.id)).join(', ')}.`);
  }
  const task = candidates[0];
  return await deleteLoop(ctx, agent, task, signal)
    ? success(`Stopped loop ${shortLoopId(task.id)}.`)
    : failure(`Loop ${shortLoopId(task.id)} could not be stopped; it may have changed.`);
}

async function executeLoopCommand(ctx, invocation) {
  const parsed = parseLoopInput(invocation.rawInput);
  switch (parsed.kind) {
    case 'help':
      return success(HELP_TEXT);
    case 'list':
      return await listLoops(ctx, invocation.agent);
    case 'stop':
      return await stopLoops(ctx, invocation.agent, parsed.target, invocation.signal);
    case 'pause':
      return await pauseLoop(ctx, invocation.agent, parsed.target, invocation.signal);
    case 'resume':
      return await resumeLoop(ctx, invocation.agent, parsed.target, invocation.signal);
    case 'show':
      return await showLoop(ctx, invocation.agent, parsed.target);
    case 'create':
      return await createLoop(ctx, invocation, parsed);
    default:
      throw new TypeError(`unknown /loop command: ${String(parsed.kind)}`);
  }
}

async function wakeLoop(ctx, rawArgs, exec) {
  const agent = exec.agent;
  if (agent === undefined) throw new Error('loop_wakeup requires a calling agent.');
  const args = rawArgs !== null && typeof rawArgs === 'object' ? rawArgs : {};
  const scheduleId = typeof args.schedule_id === 'string' ? args.schedule_id.trim() : '';
  if (scheduleId.length === 0) throw new Error('schedule_id is required.');

  const stop = args.stop === true;
  const state = typeof args.state === 'string' ? args.state.trim().toLowerCase() : '';
  const delay = args.delay_seconds;
  const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 500) : '';
  if (stop) {
    if (delay !== undefined || state.length > 0) {
      throw new Error('When stopping, omit state and delay_seconds; provide only schedule_id and stop: true.');
    }
  } else {
    if (!Object.hasOwn(SELF_PACED_DELAY_RANGES, state)) {
      throw new Error('state is required when continuing: use "working" for unfinished actionable work, "waiting" for a concrete external blocker, or "idle" when no actionable work remains.');
    }
    const range = SELF_PACED_DELAY_RANGES[state];
    if (!Number.isInteger(delay) || delay < range.min || delay > range.max) {
      throw new Error(`For state "${state}", delay_seconds must be an integer from ${range.min} through ${range.max}.`);
    }
    if ((state === 'waiting' || state === 'idle') && reason.length === 0) {
      throw new Error(`state "${state}" requires a short reason explaining the concrete blocker or why no actionable work remains.`);
    }
  }

  const viewed = await ctx.schedule.view({ id: scheduleId });
  if (viewed === null || typeof viewed !== 'object' || !('kind' in viewed)) {
    throw new Error(`Loop task ${scheduleId} was not found; it may already have been stopped.`);
  }
  if (viewed.target?.kind !== 'session' || viewed.target.sessionId !== agent.session.id) {
    throw new Error('This loop belongs to a different session.');
  }
  if (!isLoopTask(viewed) || !String(viewed.prompt ?? '').includes(SELF_PACED_MARKER)) {
    throw new Error('This task is not a self-paced /loop task.');
  }

  if (stop) {
    const result = await ctx.schedule.edit({ id: scheduleId, action: 'delete' }, agent.session.id, exec.signal);
    if (result === null || typeof result !== 'object' || result.deleted !== true) {
      throw new Error('The loop could not be stopped; it may have changed.');
    }
    return `Stopped self-paced loop ${shortLoopId(scheduleId)}.`;
  }

  const result = await ctx.schedule.edit({
    id: scheduleId,
    action: 'update',
    patch: {
      timing: { kind: 'after', after_seconds: delay },
      active: true,
    },
  }, agent.session.id, exec.signal);
  if (result === null || typeof result !== 'object' || !('kind' in result) || result.status !== 'active') {
    throw new Error('The loop could not be rescheduled.');
  }
  const suffix = reason.length > 0 ? ` Reason: ${reason}` : '';
  return `Next self-paced iteration scheduled in ${formatDuration(delay)} (${formatLocal(result.scheduledAt)}) · state: ${state}.${suffix}`;
}

function register(ctx) {
  const disposeCommand = ctx.commands.register({
    name: 'loop',
    description: COMMAND_DESCRIPTION,
    input: { hint: COMMAND_INPUT_HINT },
    async handler(invocation) {
      try {
        return await executeLoopCommand(ctx, invocation);
      } catch (error) {
        if (error instanceof LoopInputError) return failure(error.message);
        if (error instanceof Error && error.name === 'ScheduleInputError') {
          return failure(`Could not schedule the loop: ${error.message}`);
        }
        throw error;
      }
    },
  });

  const disposeTool = ctx.tools.register({
    name: 'loop_wakeup',
    host: 'independent',
    description: TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        schedule_id: {
          type: 'string',
          description: 'The schedule_id_json value from the current self-paced /loop reminder.',
        },
        state: {
          type: 'string',
          enum: ['working', 'waiting', 'idle'],
          description: 'Required when continuing. working: unfinished actionable work, delay 30–180s. waiting: concrete external blocker, delay 181–1800s. idle: no actionable work remains, delay 1801–3600s.',
        },
        delay_seconds: {
          type: 'integer',
          description: 'Seconds before the next iteration; must fit the state range: working 30–180, waiting 181–1800, idle 1801–3600. Omit when stopping.',
        },
        stop: {
          type: 'boolean',
          description: 'Set true only when the loop goal is complete or another iteration is pointless. Omit state and delay_seconds.',
        },
        reason: {
          type: 'string',
          description: 'Short reason for the chosen state and delay. Required for waiting and idle.',
        },
      },
      required: ['schedule_id'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      return await wakeLoop(ctx, args, exec);
    },
  });

  return () => {
    disposeTool();
    disposeCommand();
  };
}

async function migrateLegacySelfPacedLoops(ctx) {
  let tasks;
  try {
    tasks = await ctx.schedule.catalog();
  } catch (error) {
    ctx.logger?.warn?.(`dsh-loop: could not inspect legacy self-paced loops: ${String(error)}`);
    return;
  }

  for (const task of tasks) {
    if (!isLoopTask(task)) continue;
    const prompt = String(task.prompt ?? '');
    if (!prompt.includes(SELF_PACED_MARKER) || prompt.includes(SELF_PACED_POLICY_VERSION)) continue;
    if (task.status === 'ended') continue;

    const patch = { prompt: renderSelfPacedPrompt(extractUserPrompt(task)) };
    if (task.status === 'active' && task.kind === 'after') {
      const remainingMs = Date.parse(task.scheduledAt) - Date.now();
      if (Number.isFinite(remainingMs) && remainingMs > WORKING_DELAY_MIN_SECONDS * 1000) {
        patch.timing = { kind: 'after', after_seconds: WORKING_DELAY_MIN_SECONDS };
      }
    }
    const actorSessionId = task.target?.kind === 'session' ? task.target.sessionId : undefined;
    try {
      await ctx.schedule.edit({ id: task.id, action: 'update', patch }, actorSessionId);
    } catch (error) {
      ctx.logger?.warn?.(`dsh-loop: could not migrate self-paced loop ${task.id}: ${String(error)}`);
    }
  }
}

export function apply(ctx) {
  ctx.effect(() => {
    const dispose = register(ctx);
    void migrateLegacySelfPacedLoops(ctx);
    return dispose;
  });
}
