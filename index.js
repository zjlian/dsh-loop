import { randomUUID } from 'node:crypto';

import {
  AUTONOMOUS_DYNAMIC_SENTINEL,
  CLAUDE_CODE_PARITY_VERSION,
  HELP_TEXT,
  MAX_LOOP_TASKS_PER_SESSION,
  MAX_TIMER_MS,
  LoopInputError,
  clampWakeupDelay,
  expiryOfLoop,
  extractUserPrompt,
  formatDuration,
  isExpiredLoop,
  isLegacySelfPacedTask,
  isLoopTask,
  isSelfPacedLoopTask,
  loopTaskSummary,
  loopTitle,
  matchesLoopId,
  parseLoopControl,
  parseLoopInput,
  shortLoopId,
  summarizeText,
} from './src/parser.js';
import { resolveDefaultPrompt } from './src/prompt.js';
import { errorText, failure, success } from './src/util.js';
import {
  AUTONOMOUS_LOOP_CHECK,
  SCHEDULE_WAKEUP_DESCRIPTION,
  SCHEDULE_WAKEUP_PARAMETERS,
  renderAutonomousDynamicInitial,
  renderAutonomousDynamicTick,
  renderAutonomousFixedTick,
  renderDefaultLoopTitle,
  renderDynamicLoopPrompt,
  renderLoopMdDynamicInitial,
  renderLoopMdFixedInitial,
  renderLoopMdFixedTick,
} from './src/prompts.js';

export const name = 'dsh-loop';
export const inject = ['commands', 'schedule', 'tools'];

const LOOP_COMMAND_DESCRIPTION = 'Run a prompt on a recurring interval or self-paced (Claude Code /loop compatible)';
const LOOP_COMMAND_HINT = '[interval] <prompt> | <prompt> every 2 hours';
const LOOPS_COMMAND_DESCRIPTION = 'Manage /loop tasks in this session (DSH extension)';
const LOOPS_COMMAND_HINT = 'list | show <id> | pause <id> | resume <id> | stop [id|all] | help';
const WAKEUP_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    stopped: { type: 'boolean' },
    cancelledWakeups: { type: 'number' },
    scheduledFor: { type: 'number' },
    clampedDelaySeconds: { type: 'number' },
    wasClamped: { type: 'boolean' },
  },
  additionalProperties: false,
};

function formatLocal(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

function localTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function ownedLoop(task, agent) {
  return isLoopTask(task)
    && task.target?.kind === 'session'
    && task.target.sessionId === agent.session.id;
}

/** Newest first by the timestamp the schedule service advances on every write. */
function compareUpdatedDesc(left, right) {
  return String(right.updatedAt ?? right.createdAt ?? '').localeCompare(String(left.updatedAt ?? left.createdAt ?? ''));
}

/** The Session's live working directory; `header.cwd` is only creation metadata. */
function sessionCwd(ctx, agent) {
  try {
    const current = ctx.get?.('workingDirectory')?.get?.(agent.session);
    if (typeof current === 'string' && current.length > 0) return current;
  } catch {
    // Fall back to the creation metadata when the optional owner is unavailable.
  }
  return agent.session.header?.cwd;
}

/**
 * PTC sessions expose `run_code` as the only direct tool; their programs call
 * the rest through the SDK `tools` namespace. The preset id is the durable
 * signal, with the direct tool root as a fallback for custom PTC presets.
 */
function isPtcSession(ctx, agent) {
  if (agent?.session?.header?.agentPreset === 'ptc') return true;
  try {
    return ctx.tools?.get?.('run_code') !== undefined && ctx.tools?.get?.('ScheduleWakeup') === undefined;
  } catch {
    return false;
  }
}

function modeDescription(task) {
  if (task.kind === 'cron') return `fixed · cron ${task.expression}`;
  if (task.kind === 'every') return `fixed · every ${formatDuration(task.everySeconds)}`;
  if (task.kind === 'after' && isSelfPacedLoopTask(task)) return 'self-paced';
  return String(task.kind ?? 'scheduled');
}

function countPendingLoopTasks(tasks, agent) {
  return tasks.filter(task => ownedLoop(task, agent) && task.status !== 'ended').length;
}

function expiryLine(task) {
  const expiry = expiryOfLoop(task);
  return expiry === null ? '30 days after creation' : formatLocal(new Date(expiry).toISOString());
}

function createLifecycle(ctx) {
  let timer = null;
  let disposed = false;
  let armSequence = 0;
  // Any durable schedule write can change the nearest expiry, including writes
  // made outside this plugin (the Schedule UI, another Session, migration).
  // Listen to the Host's change event instead of only re-arming after our own
  // commands; `arm` is serialized by `armSequence`, so bursts are harmless.
  const disposeScheduleChanged = ctx.on('schedule/changed', () => {
    void arm();
  });

  async function sweep(now = Date.now()) {
    let tasks;
    try {
      tasks = await ctx.schedule.catalog();
    } catch (error) {
      ctx.logger?.warn?.(`dsh-loop: could not inspect loop expiry: ${errorText(error)}`);
      return;
    }
    for (const task of tasks) {
      if (!isLoopTask(task) || task.status === 'ended' || !isExpiredLoop(task, now)) continue;
      const actorSessionId = task.target?.kind === 'session' ? task.target.sessionId : undefined;
      try {
        await ctx.schedule.edit({ id: task.id, action: 'delete' }, actorSessionId);
      } catch (error) {
        ctx.logger?.warn?.(`dsh-loop: could not expire loop ${task.id}: ${errorText(error)}`);
      }
    }
  }

  async function arm() {
    if (disposed) return;
    const sequence = ++armSequence;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    let tasks;
    try {
      tasks = await ctx.schedule.catalog();
    } catch (error) {
      ctx.logger?.warn?.(`dsh-loop: could not arm loop expiry timer: ${errorText(error)}`);
      return;
    }
    if (disposed || sequence !== armSequence) return;
    const expiries = tasks
      .filter(task => isLoopTask(task) && task.status !== 'ended')
      .map(expiryOfLoop)
      .filter(expiry => typeof expiry === 'number');
    if (expiries.length === 0) return;
    const next = Math.min(...expiries);
    const delay = Math.min(MAX_TIMER_MS, Math.max(60_000, next - Date.now()));
    timer = setTimeout(() => {
      timer = null;
      void (async () => {
        await sweep();
        await arm();
      })();
    }, delay);
    timer.unref?.();
  }

  return {
    start() {
      void (async () => {
        await sweep();
        await arm();
      })();
    },
    dispose() {
      disposed = true;
      armSequence += 1;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      disposeScheduleChanged();
    },
  };
}

async function deliverNow(agent, text) {
  if (typeof agent.followup !== 'function') {
    throw new Error('This Agent cannot accept an immediate follow-up prompt.');
  }
  await agent.followup({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  });
}

async function createFixedLoop(ctx, invocation, parsed, agent) {
  const tasks = await ctx.schedule.catalog();
  if (countPendingLoopTasks(tasks, agent) >= MAX_LOOP_TASKS_PER_SESSION) {
    return failure(`This session already has ${MAX_LOOP_TASKS_PER_SESSION} active or paused loops; the maximum is ${MAX_LOOP_TASKS_PER_SESSION}.`);
  }

  const requestedPrompt = parsed.prompt.trim();
  const defaultMode = requestedPrompt.length === 0;
  let initialPrompt;
  let tickPrompt;
  let titleText;
  let promptSource;

  if (defaultMode) {
    const resolved = await resolveDefaultPrompt({ cwd: sessionCwd(ctx, agent) });
    if (resolved.file !== undefined) {
      initialPrompt = renderLoopMdFixedInitial(resolved.text, resolved.source);
      tickPrompt = renderLoopMdFixedTick();
      titleText = renderDefaultLoopTitle(resolved);
      promptSource = resolved.source;
    } else {
      initialPrompt = AUTONOMOUS_LOOP_CHECK;
      tickPrompt = renderAutonomousFixedTick();
      titleText = renderDefaultLoopTitle(null);
      promptSource = resolved.source;
    }
  } else {
    initialPrompt = requestedPrompt;
    tickPrompt = requestedPrompt;
    titleText = requestedPrompt;
    promptSource = 'inline';
  }

  const entry = await ctx.schedule.create({
    title: loopTitle(titleText),
    prompt: initialPrompt,
    timing: {
      kind: 'cron',
      cron: {
        expression: parsed.cronExpression,
        time_zone: localTimeZone(),
      },
    },
    target: { kind: 'session', sessionId: agent.session.id },
  }, agent.session.id, invocation.signal);

  // `schedule.run` reports a non-throwing miss or busy refusal through a
  // `code` result; only an admitted delivery returned the task entry.
  let delivered = false;
  let runWarning = '';
  try {
    const result = await ctx.schedule.run({ id: entry.id });
    if (result !== null && typeof result === 'object' && typeof result.code === 'string') {
      runWarning = result.code === 'schedule_execution_pending'
        ? 'Could not deliver the immediate first run now: another execution of this task is already queued or running.'
        : `Could not deliver the immediate first run now: ${result.code}.`;
    } else if (result !== null && typeof result === 'object' && typeof result.scheduledAt === 'string') {
      delivered = true;
    } else {
      runWarning = 'Could not deliver the immediate first run now: unexpected schedule result.';
    }
  } catch (error) {
    runWarning = `Could not deliver the immediate first run now: ${errorText(error)}.`;
  }

  // Claude's cron sentinel shows the full autonomous / loop.md instructions
  // on first delivery and a short reminder on subsequent ticks. The first run
  // above already delivered the full prompt, so persist the short reminder
  // for future cron occurrences without moving the committed next occurrence.
  // Shorten only after the full instructions were actually delivered: if the
  // immediate run failed, the next cron occurrence is the first delivery and
  // must still carry the complete prompt.
  if (defaultMode && delivered) {
    try {
      const shortened = await ctx.schedule.edit({
        id: entry.id,
        action: 'update',
        patch: { prompt: tickPrompt },
      }, agent.session.id, invocation.signal);
      if (shortened !== null && typeof shortened === 'object' && typeof shortened.code === 'string') {
        throw new Error(shortened.code);
      }
    } catch (error) {
      runWarning += `${runWarning.length > 0 ? ' ' : ''}Could not shorten the recurring tick prompt: ${errorText(error)}.`;
    }
  }

  const id = shortLoopId(entry.id);
  const lines = [
    'Loop scheduled in fixed-interval mode.',
    `ID: ${id}`,
    `Cron: ${parsed.cronExpression} (${parsed.humanCadence}, time zone ${localTimeZone()})`,
    `Expires: ${expiryLine(entry)}`,
  ];
  if (parsed.rounded) {
    lines.push(`Rounded interval: from ${formatDuration(parsed.requestedSeconds)} to ${parsed.humanCadence}.`);
  }
  if (defaultMode) lines.push(`Prompt: default (${promptSource})`);
  else lines.push(`Prompt: ${summarizeText(requestedPrompt, 100)}`);
  lines.push(delivered
    ? 'First run: executed now via the scheduled delivery path.'
    : 'First run: not executed now; the warning below explains why.');
  if (runWarning.length > 0) lines.push(runWarning.trim());
  lines.push(`Manage: /loops show ${id} · /loops stop ${id}`);
  return success(lines.join('\n'));
}

async function createDynamicLoop(ctx, invocation, parsed, agent) {
  const requestedPrompt = parsed.prompt.trim();
  const ptc = isPtcSession(ctx, agent);
  let firstPrompt;
  if (requestedPrompt.length === 0) {
    const resolved = await resolveDefaultPrompt({ cwd: sessionCwd(ctx, agent) });
    firstPrompt = resolved.file !== undefined
      ? renderLoopMdDynamicInitial(resolved.text, resolved.source, ptc)
      : renderAutonomousDynamicInitial(ptc);
  } else {
    firstPrompt = renderDynamicLoopPrompt(requestedPrompt, `/loop ${parsed.originalInput}`.trim(), ptc);
  }

  await deliverNow(agent, firstPrompt);
  return success([
    'Loop started in dynamic mode: the first iteration is running now.',
    'Mode: self-paced · the model calls ScheduleWakeup to choose the next delay in 60–3600s.',
    'No wakeup is armed yet; after this iteration, a pending loop appears in /loops list only if the model calls ScheduleWakeup.',
    'Stop: /loops stop all (cancels a pending dynamic wakeup; fixed cron loops must be stopped separately).',
  ].join('\n'));
}

async function executeLoopCommand(ctx, invocation) {
  const agent = invocation.agent;
  const depth = agent.session.header.delegationDepth ?? 0;
  if (depth > 0) return failure('Loops cannot be created from a delegated subagent session.');
  const parsed = parseLoopInput(invocation.rawInput);
  if (parsed.mode === 'fixed') return await createFixedLoop(ctx, invocation, parsed, agent);
  return await createDynamicLoop(ctx, invocation, parsed, agent);
}

async function listLoops(ctx, agent) {
  const tasks = await ctx.schedule.catalog();
  const visible = tasks
    .filter(task => ownedLoop(task, agent) && task.status !== 'ended')
    .sort((left, right) => left.scheduledAt.localeCompare(right.scheduledAt) || left.id.localeCompare(right.id));
  if (visible.length === 0) {
    return success('No active or paused loops in this session. Start a fixed loop with /loop 5m <prompt> or a self-paced loop with /loop <prompt>.');
  }
  const lines = [`Loops in this session (${visible.length}):`];
  for (const task of visible) {
    lines.push(`- ${shortLoopId(task.id)} · ${task.status} · ${modeDescription(task)} · next ${formatLocal(task.scheduledAt)} · expires ${expiryLine(task)}`);
    lines.push(`  ${loopTaskSummary(task)}`);
  }
  lines.push('', 'Manage with /loops show <id>, /loops pause <id>, /loops resume <id>, /loops stop <id|all>.');
  return success(lines.join('\n'));
}

function resolveLoopTask(tasks, target) {
  const candidates = tasks.filter(task => matchesLoopId(task.id, target));
  if (candidates.length === 0) {
    return { error: `No loop in this session matches "${target}". Use /loops list to see loops.` };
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
  return success(`Paused loop ${shortLoopId(task.id)}. Resume with /loops resume ${shortLoopId(task.id)}.`);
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
    `Expires: ${expiryLine(task)}`,
    `Task: ${summarizeText(loopTaskSummary(task), 200)}`,
  ];
  if (task.lastDelivery !== undefined) {
    lines.push(`Last delivery: ${formatLocal(task.lastDelivery.deliveredAt)}`);
  }
  if (task.status === 'paused') lines.push(`Resume with /loops resume ${shortLoopId(task.id)}.`);
  lines.push(`Stop with /loops stop ${shortLoopId(task.id)}.`);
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
        failures.push(`${shortLoopId(task.id)} (${errorText(error)})`);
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
      return failure('Multiple active loops. Use /loops list, then /loops stop <id> or /loops stop all.');
    }
    const task = active[0];
    return await deleteLoop(ctx, agent, task, signal)
      ? success(`Stopped loop ${shortLoopId(task.id)}.`)
      : failure(`Loop ${shortLoopId(task.id)} could not be stopped; it may have changed.`);
  }

  const candidates = tasks.filter(task => matchesLoopId(task.id, target));
  if (candidates.length === 0) {
    return failure(`No loop in this session matches "${target}". Use /loops list to see active loops.`);
  }
  if (candidates.length > 1) {
    return failure(`Ambiguous loop id "${target}". Matches: ${candidates.map(task => shortLoopId(task.id)).join(', ')}.`);
  }
  const task = candidates[0];
  return await deleteLoop(ctx, agent, task, signal)
    ? success(`Stopped loop ${shortLoopId(task.id)}.`)
    : failure(`Loop ${shortLoopId(task.id)} could not be stopped; it may have changed.`);
}

async function executeLoopsCommand(ctx, invocation) {
  const agent = invocation.agent;
  const parsed = parseLoopControl(invocation.rawInput);
  switch (parsed.kind) {
    case 'help':
      return success(HELP_TEXT);
    case 'list':
      return await listLoops(ctx, agent);
    case 'stop':
      return await stopLoops(ctx, agent, parsed.target, invocation.signal);
    case 'pause':
      return await pauseLoop(ctx, agent, parsed.target, invocation.signal);
    case 'resume':
      return await resumeLoop(ctx, agent, parsed.target, invocation.signal);
    case 'show':
      return await showLoop(ctx, agent, parsed.target);
    default:
      throw new TypeError(`unknown /loops command: ${String(parsed.kind)}`);
  }
}

async function renderWakeupTask(promptArg, agent, cwd, ptc) {
  const raw = promptArg.trim();
  if (raw === '' || raw === AUTONOMOUS_DYNAMIC_SENTINEL || raw.startsWith('<<autonomous-loop')) {
    const loopMd = await resolveDefaultPrompt({ cwd });
    const custom = loopMd.file !== undefined ? loopMd : null;
    return {
      title: loopTitle(renderDefaultLoopTitle(custom)),
      prompt: renderAutonomousDynamicTick(custom, ptc),
    };
  }

  if (raw === '/loop' || raw.startsWith('/loop ')) {
    const input = raw.slice('/loop'.length).trim();
    const parsed = parseLoopInput(input);
    if (parsed.mode === 'fixed') {
      throw new LoopInputError('ScheduleWakeup only continues self-paced loops; fixed-interval loops use a cron schedule and are not rescheduled by ScheduleWakeup.');
    }
    const taskPrompt = parsed.prompt.trim();
    if (taskPrompt.length > 0) {
      return {
        title: loopTitle(taskPrompt),
        prompt: renderDynamicLoopPrompt(taskPrompt, raw, ptc),
      };
    }
    const loopMd = await resolveDefaultPrompt({ cwd });
    const custom = loopMd.file !== undefined ? loopMd : null;
    return {
      title: loopTitle(renderDefaultLoopTitle(custom)),
      prompt: renderAutonomousDynamicTick(custom, ptc),
    };
  }

  return {
    title: loopTitle(raw),
    prompt: renderDynamicLoopPrompt(raw, `/loop ${raw}`, ptc),
  };
}

async function wakeLoop(ctx, rawArgs, exec) {
  const agent = exec.agent;
  if (agent === undefined) throw new Error('ScheduleWakeup requires a calling agent.');
  const args = rawArgs !== null && typeof rawArgs === 'object' ? rawArgs : {};
  const stop = args.stop === true;
  // Creation stays symmetric with `/loop`; a delegated session may still
  // cancel its own pending dynamic wakeup.
  if (!stop && (agent.session.header.delegationDepth ?? 0) > 0) {
    throw new LoopInputError('Loops cannot be created from a delegated subagent session.');
  }

  const allLoopTasks = (await ctx.schedule.catalog()).filter(task => ownedLoop(task, agent));
  const dynamicTasks = allLoopTasks.filter(isSelfPacedLoopTask);
  const pendingDynamic = dynamicTasks
    .filter(task => task.status !== 'ended')
    .sort(compareUpdatedDesc);

  if (stop) {
    let cancelledWakeups = 0;
    for (const task of pendingDynamic) {
      const result = await ctx.schedule.edit({ id: task.id, action: 'delete' }, agent.session.id, exec.signal);
      if (result !== null && typeof result === 'object' && result.deleted === true) cancelledWakeups += 1;
    }
    return { stopped: true, cancelledWakeups };
  }

  const delayInput = args.delaySeconds;
  if (delayInput === undefined) throw new LoopInputError('delaySeconds is required unless stop is true.');
  if (typeof delayInput !== 'number' || !Number.isFinite(delayInput)) {
    throw new LoopInputError('delaySeconds must be a finite number.');
  }
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  if (reason.length === 0) throw new LoopInputError('reason is required unless stop is true.');
  const promptArg = typeof args.prompt === 'string' ? args.prompt : '';
  if (promptArg.trim().length === 0) throw new LoopInputError('prompt is required unless stop is true.');
  if (typeof args.noop !== 'boolean') throw new LoopInputError('noop must be true or false unless stop is true.');

  const { delaySeconds, wasClamped } = clampWakeupDelay(delayInput);
  const next = await renderWakeupTask(promptArg, agent, sessionCwd(ctx, agent), isPtcSession(ctx, agent));
  const timing = { kind: 'after', after_seconds: delaySeconds };

  let entry;
  if (dynamicTasks.length > 0) {
    const latest = dynamicTasks
      .slice()
      .sort(compareUpdatedDesc)[0];
    const result = await ctx.schedule.edit({
      id: latest.id,
      action: 'update',
      patch: {
        title: next.title,
        prompt: next.prompt,
        timing,
        active: true,
      },
    }, agent.session.id, exec.signal);
    if (result === null || typeof result !== 'object' || result.status !== 'active' || !('scheduledAt' in result)) {
      throw new Error('The pending wakeup could not be rescheduled.');
    }
    entry = result;
    for (const extra of dynamicTasks.filter(task => task.id !== latest.id && task.status !== 'ended')) {
      try {
        await ctx.schedule.edit({ id: extra.id, action: 'delete' }, agent.session.id, exec.signal);
      } catch {
        // Keep the just-updated wakeup authoritative even if stale cleanup fails.
      }
    }
  } else {
    if (countPendingLoopTasks(allLoopTasks, agent) >= MAX_LOOP_TASKS_PER_SESSION) {
      throw new LoopInputError(`This session already has ${MAX_LOOP_TASKS_PER_SESSION} active or paused loops; the maximum is ${MAX_LOOP_TASKS_PER_SESSION}.`);
    }
    entry = await ctx.schedule.create({
      title: next.title,
      prompt: next.prompt,
      timing,
      target: { kind: 'session', sessionId: agent.session.id },
    }, agent.session.id, exec.signal);
  }

  return {
    scheduledFor: Date.parse(entry.scheduledAt),
    clampedDelaySeconds: delaySeconds,
    wasClamped,
  };
}

async function migrateLegacySelfPacedLoops(ctx) {
  let tasks;
  try {
    tasks = await ctx.schedule.catalog();
  } catch (error) {
    ctx.logger?.warn?.(`dsh-loop: could not inspect legacy self-paced loops: ${errorText(error)}`);
    return;
  }

  for (const task of tasks) {
    if (!isLegacySelfPacedTask(task) || task.status === 'ended') continue;
    const userPrompt = extractUserPrompt(task);
    if (userPrompt.length === 0) continue;
    const prompt = renderDynamicLoopPrompt(userPrompt, `/loop ${userPrompt}`);
    const actorSessionId = task.target?.kind === 'session' ? task.target.sessionId : undefined;
    try {
      await ctx.schedule.edit({
        id: task.id,
        action: 'update',
        patch: { prompt, title: loopTitle(userPrompt) },
      }, actorSessionId);
    } catch (error) {
      ctx.logger?.warn?.(`dsh-loop: could not migrate self-paced loop ${task.id}: ${errorText(error)}`);
    }
  }
}

function register(ctx) {
  const disposeLoopCommand = ctx.commands.register({
    name: 'loop',
    description: LOOP_COMMAND_DESCRIPTION,
    input: { hint: LOOP_COMMAND_HINT },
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

  const disposeLoopsCommand = ctx.commands.register({
    name: 'loops',
    description: LOOPS_COMMAND_DESCRIPTION,
    input: { hint: LOOPS_COMMAND_HINT },
    async handler(invocation) {
      try {
        return await executeLoopsCommand(ctx, invocation);
      } catch (error) {
        if (error instanceof LoopInputError) return failure(error.message);
        if (error instanceof Error && error.name === 'ScheduleInputError') {
          return failure(`Could not manage loops: ${error.message}`);
        }
        throw error;
      }
    },
  });

  const disposeTool = ctx.tools.register({
    name: 'ScheduleWakeup',
    host: 'independent',
    description: SCHEDULE_WAKEUP_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        delaySeconds: {
          type: 'number',
          description: SCHEDULE_WAKEUP_PARAMETERS.delaySeconds,
        },
        reason: {
          type: 'string',
          description: SCHEDULE_WAKEUP_PARAMETERS.reason,
        },
        prompt: {
          type: 'string',
          description: SCHEDULE_WAKEUP_PARAMETERS.prompt,
        },
        stop: {
          type: 'boolean',
          description: SCHEDULE_WAKEUP_PARAMETERS.stop,
        },
        noop: {
          type: 'boolean',
          description: SCHEDULE_WAKEUP_PARAMETERS.noop,
        },
      },
    },
    output: {
      schema: WAKEUP_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      return await wakeLoop(ctx, args, exec);
    },
  });

  return () => {
    disposeTool();
    disposeLoopCommand();
    disposeLoopsCommand();
  };
}

export function apply(ctx) {
  ctx.effect(() => {
    const lifecycle = createLifecycle(ctx);
    let disposeRegistrations;
    try {
      disposeRegistrations = register(ctx);
    } catch (error) {
      // A failed registration must not leave the expiry timer and the
      // schedule listener running without their owning effect.
      lifecycle.dispose();
      throw error;
    }
    lifecycle.start();
    void migrateLegacySelfPacedLoops(ctx);
    return () => {
      disposeRegistrations();
      lifecycle.dispose();
    };
  });
}

export { CLAUDE_CODE_PARITY_VERSION };
