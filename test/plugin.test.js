import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply } from '../index.js';
import {
  AUTONOMOUS_DYNAMIC_SENTINEL,
  LEGACY_SELF_PACED_MARKER,
  TITLE_PREFIX,
} from '../src/parser.js';
import { AUTONOMOUS_LOOP_CHECK, PTC_LOOP_NOTE } from '../src/prompts.js';

const settle = () => new Promise(resolve => setTimeout(resolve, 30));

function makeAgent(id = 'session-1', cwd = undefined, actions = {}) {
  return {
    id,
    session: {
      id,
      header: {
        ...(cwd === undefined ? {} : { cwd }),
        delegationDepth: 0,
      },
    },
    async followup(message) {
      if (typeof message?.id !== 'string' || message.id.length === 0) {
        throw new TypeError('followup requires a UserMessage with a non-empty id');
      }
      if (message.role !== 'user') {
        throw new TypeError('followup requires a UserMessage with role "user"');
      }
      actions.followups?.push(structuredClone(message));
    },
  };
}

function createHarness(seedTasks = []) {
  const tasks = new Map();
  const calls = [];
  const followups = [];
  const warnings = [];
  const cleanups = [];
  const commands = new Map();
  const tools = new Map();
  const listeners = new Map();
  let seq = 0;

  function scheduledAtFor(timing) {
    if (timing.kind === 'cron') return new Date(Date.now() + 60_000).toISOString();
    const delaySeconds = timing.kind === 'every' ? timing.every_seconds : timing.after_seconds;
    return new Date(Date.now() + delaySeconds * 1000).toISOString();
  }

  function entryFrom(request, id) {
    const timing = request.timing;
    const now = new Date().toISOString();
    const entry = {
      id,
      kind: timing.kind,
      title: request.title,
      prompt: request.prompt,
      target: request.target,
      status: 'active',
      scheduledAt: scheduledAtFor(timing),
      createdAt: now,
      updatedAt: now,
    };
    if (timing.kind === 'every') entry.everySeconds = timing.every_seconds;
    if (timing.kind === 'after') entry.afterSeconds = timing.after_seconds;
    if (timing.kind === 'cron') {
      entry.expression = timing.cron.expression;
      entry.timeZone = timing.cron.time_zone;
    }
    return entry;
  }

  for (const seed of seedTasks) {
    const id = seed.id ?? `schedule-${String(seq).padStart(8, '0')}-0000-4000-8000-000000000000`;
    seq += 1;
    const now = new Date().toISOString();
    tasks.set(id, {
      createdAt: now,
      updatedAt: now,
      status: 'active',
      target: { kind: 'session', sessionId: 'session-1' },
      ...seed,
      id,
    });
  }

  const schedule = {
    async create(request, actorSessionId) {
      calls.push({ op: 'create', request: structuredClone(request), actorSessionId });
      const id = `schedule-${String(seq).padStart(8, '0')}-0000-4000-8000-000000000000`;
      seq += 1;
      const entry = entryFrom(request, id);
      tasks.set(id, entry);
      return structuredClone(entry);
    },
    async catalog() {
      return [...tasks.values()].map(task => structuredClone(task));
    },
    async view({ id }) {
      const task = tasks.get(id);
      return task === undefined ? { id, code: 'schedule_not_found' } : structuredClone(task);
    },
    async run({ id }) {
      calls.push({ op: 'run', id });
      const task = tasks.get(id);
      if (task === undefined) return { id, code: 'schedule_not_found' };
      calls[calls.length - 1].prompt = task.prompt;
      return structuredClone(task);
    },
    async edit(request, actorSessionId) {
      calls.push({ op: 'edit', request: structuredClone(request), actorSessionId });
      const task = tasks.get(request.id);
      if (task === undefined) return { id: request.id, code: 'schedule_not_found' };
      if (request.action === 'delete') {
        tasks.delete(request.id);
        return { id: request.id, deleted: true };
      }
      const patch = request.patch;
      if (patch.title !== undefined) task.title = patch.title;
      if (patch.prompt !== undefined) task.prompt = patch.prompt;
      if (patch.target !== undefined) task.target = patch.target;
      if (patch.timing !== undefined) {
        task.kind = patch.timing.kind;
        delete task.everySeconds;
        delete task.afterSeconds;
        delete task.expression;
        delete task.timeZone;
        if (task.kind === 'after') task.afterSeconds = patch.timing.after_seconds;
        else if (task.kind === 'every') task.everySeconds = patch.timing.every_seconds;
        else if (task.kind === 'cron') {
          task.expression = patch.timing.cron.expression;
          task.timeZone = patch.timing.cron.time_zone;
        }
        task.scheduledAt = scheduledAtFor(patch.timing);
      }
      if (patch.active === true) {
        task.status = 'active';
        if (task.kind === 'after' && patch.timing === undefined) {
          task.scheduledAt = new Date(Date.now() + task.afterSeconds * 1000).toISOString();
        }
      }
      if (patch.active === false) task.status = 'paused';
      task.updatedAt = new Date().toISOString();
      return structuredClone(task);
    },
  };

  const ctx = {
    logger: { warn(message) { warnings.push(message); } },
    schedule,
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return () => { set.delete(listener); };
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    commands: {
      register(definition) {
        commands.set(definition.name, definition);
        return () => commands.delete(definition.name);
      },
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
    },
  };
  apply(ctx);
  return {
    ctx,
    tasks,
    calls,
    followups,
    warnings,
    commands,
    tools,
    listeners,
    commandDef: commands.get('loop'),
    loopsCommandDef: commands.get('loops'),
    toolDef: tools.get('ScheduleWakeup'),
    makeAgent(id = 'session-1', cwd = undefined) {
      return makeAgent(id, cwd, { followups });
    },
    dispose() {
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
  };
}

async function runCommand(harness, name, rawInput, agent = harness.makeAgent()) {
  return await harness.commands.get(name).handler({
    rawInput,
    agent,
    attachments: [],
    signal: new AbortController().signal,
    commandId: 'test-command',
  });
}

async function runTool(harness, args, agent = harness.makeAgent()) {
  return await harness.toolDef.execute(args, {
    agent,
    signal: new AbortController().signal,
  });
}

test('registers Claude-compatible /loop, DSH /loops, and ScheduleWakeup', () => {
  const harness = createHarness();
  try {
    assert.equal(harness.commandDef.name, 'loop');
    assert.match(harness.commandDef.description, /Claude Code \/loop compatible/);
    assert.equal(harness.loopsCommandDef.name, 'loops');
    assert.equal(harness.toolDef.name, 'ScheduleWakeup');
    assert.equal(harness.toolDef.host, 'independent');
    assert.doesNotMatch(harness.toolDef.description, /telemetry|collapsed in the user's terminal|tracked as a streak/);
    assert.match(harness.toolDef.description, /tool-call transcript/);
    assert.match(harness.toolDef.description, /globalThis\.tools\.ScheduleWakeup/);
    assert.match(harness.toolDef.description, /never declare a top-level variable named `tools`/);
    assert.doesNotMatch(harness.toolDef.parameters.properties.noop.description, /collapsed|streak/);
    assert.equal(harness.toolDef.output.schema.type, 'object');
    assert.deepEqual(Object.keys(harness.toolDef.output.schema.properties), [
      'stopped', 'cancelledWakeups', 'scheduledFor', 'clampedDelaySeconds', 'wasClamped',
    ]);
    assert.deepEqual(Object.keys(harness.toolDef.parameters.properties), [
      'delaySeconds', 'reason', 'prompt', 'stop', 'noop',
    ]);
    assert.equal(harness.tools.has('loop_wakeup'), false);
  } finally {
    harness.dispose();
  }
});

test('fixed loop creates a cron task and executes the parsed prompt immediately', async () => {
  const harness = createHarness();
  try {
    const result = await runCommand(harness, 'loop', '5m check the deploy');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /Loop scheduled in fixed-interval mode/);
    assert.match(result.text, /Cron: \*\/5 \* \* \* \*/);
    assert.match(result.text, /every 5m/);
    assert.match(result.text, /Expires:/);
    assert.match(result.text, /First run: executed now/);
    assert.equal(harness.tasks.size, 1);
    const [task] = harness.tasks.values();
    assert.equal(task.kind, 'cron');
    assert.equal(task.expression, '*/5 * * * *');
    assert.equal(task.prompt, 'check the deploy');
    assert.equal(task.title, `${TITLE_PREFIX}check the deploy`);
    assert.equal(task.target.kind, 'session');
    assert.equal(task.target.sessionId, 'session-1');
    assert.equal(task.createdAt.length > 0, true);
    const run = harness.calls.find(call => call.op === 'run');
    assert.equal(run.prompt, 'check the deploy');
    assert.equal(harness.calls[0].op, 'create');
    assert.equal(harness.calls[0].actorSessionId, 'session-1');
  } finally {
    harness.dispose();
  }
});

test('fixed loop rounds non-cron intervals and tells the user', async () => {
  const harness = createHarness();
  try {
    const result = await runCommand(harness, 'loop', '7m check the deploy');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /Cron: \*\/6 \* \* \* \*/);
    assert.match(result.text, /Rounded interval: from 7m to every 6m/);
    const [task] = harness.tasks.values();
    assert.equal(task.expression, '*/6 * * * *');
    assert.equal(task.prompt, 'check the deploy');
  } finally {
    harness.dispose();
  }
});

test('fixed loop with a trailing every clause is scheduled and run now', async () => {
  const harness = createHarness();
  try {
    const result = await runCommand(harness, 'loop', 'check the deploy every 2 hours');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /Cron: 0 \*\/2 \* \* \*/);
    const [task] = harness.tasks.values();
    assert.equal(task.kind, 'cron');
    assert.equal(task.expression, '0 */2 * * *');
    assert.equal(task.prompt, 'check the deploy');
    assert.equal(harness.calls.find(call => call.op === 'run').prompt, 'check the deploy');
  } finally {
    harness.dispose();
  }
});

test('interval-only fixed loop and bare dynamic loop load .claude/loop.md', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-loop-plugin-'));
  const harness = createHarness();
  try {
    const cwd = path.join(root, 'project');
    await fs.mkdir(path.join(cwd, '.claude'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.claude', 'loop.md'), 'Keep the release branch healthy.\n', 'utf8');
    const agent = harness.makeAgent('session-1', cwd);

    const fixed = await runCommand(harness, 'loop', '15m', agent);
    assert.equal(fixed.kind, 'success');
    assert.match(fixed.text, /Prompt: default \(\.claude\/loop\.md\)/);
    const fixedTask = [...harness.tasks.values()][0];
    assert.equal(fixedTask.kind, 'cron');
    assert.match(fixedTask.prompt, /re-read the current loop\.md/i);
    const initialFixedPrompt = harness.calls.find(call => call.op === 'run').prompt;
    assert.match(initialFixedPrompt, /# \/loop tick — loop\.md tasks/);
    assert.match(initialFixedPrompt, /Keep the release branch healthy\./);

    const dynamic = await runCommand(harness, 'loop', '', agent);
    assert.equal(dynamic.kind, 'success');
    assert.match(dynamic.text, /dynamic mode/);
    assert.equal(harness.tasks.size, 1);
    const firstDynamic = harness.followups[0].content[0].text;
    assert.match(firstDynamic, /# \/loop — loop\.md tasks with dynamic pacing/);
    assert.match(firstDynamic, /Keep the release branch healthy\./);
    assert.equal(firstDynamic.includes(AUTONOMOUS_DYNAMIC_SENTINEL), true);
  } finally {
    harness.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('loop.md lookup follows the live working directory instead of the creation cwd', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-loop-plugin-'));
  const harness = createHarness();
  try {
    const createdAt = path.join(root, 'created');
    const current = path.join(root, 'current');
    await fs.mkdir(path.join(current, '.claude'), { recursive: true });
    await fs.mkdir(createdAt, { recursive: true });
    await fs.writeFile(path.join(current, '.claude', 'loop.md'), 'Maintain the live worktree.\n', 'utf8');
    const agent = harness.makeAgent('session-1', createdAt);
    harness.ctx.get = name => (name === 'workingDirectory'
      ? { get: session => (session === agent.session ? current : undefined) }
      : undefined);

    const fixed = await runCommand(harness, 'loop', '15m', agent);
    assert.equal(fixed.kind, 'success');
    assert.match(fixed.text, /Prompt: default \(\.claude\/loop\.md\)/);
    assert.match(harness.calls.find(call => call.op === 'run').prompt, /Maintain the live worktree\./);

    await runCommand(harness, 'loop', '', agent);
    const tick = await runTool(harness, {
      delaySeconds: 1200,
      reason: 'follow the live worktree tasks',
      prompt: AUTONOMOUS_DYNAMIC_SENTINEL,
      noop: true,
    }, agent);
    assert.equal(typeof tick.scheduledFor, 'number');
    const dynamicTask = [...harness.tasks.values()].find(task => task.kind === 'after');
    assert.equal(dynamicTask.title, `${TITLE_PREFIX}loop.md tasks`);
    assert.match(dynamicTask.prompt, /re-read the current loop\.md/);
  } finally {
    harness.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('interval-only fixed loop without loop.md uses the autonomous default prompt', async () => {
  const harness = createHarness();
  try {
    const result = await runCommand(harness, 'loop', '15m');
    assert.equal(result.kind, 'success');
    const [task] = harness.tasks.values();
    const run = harness.calls.find(call => call.op === 'run');
    assert.equal(run.prompt, AUTONOMOUS_LOOP_CHECK);
    assert.match(task.prompt, /recurring cron will fire the next tick automatically/);
    assert.match(task.prompt, /do not call `ScheduleWakeup`/);
    assert.equal(task.kind, 'cron');
    assert.equal(task.expression, '*/15 * * * *');
    assert.equal(task.title, `${TITLE_PREFIX}autonomous default`);
  } finally {
    harness.dispose();
  }
});

test('default fixed loop keeps the full first-delivery prompt when the immediate run fails', async () => {
  const harness = createHarness();
  try {
    harness.ctx.schedule.run = async () => { throw new Error('delivery refused'); };
    const result = await runCommand(harness, 'loop', '15m');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /Could not deliver the immediate first run now: delivery refused/);
    const [task] = harness.tasks.values();
    assert.equal(task.prompt, AUTONOMOUS_LOOP_CHECK);
    assert.equal(
      harness.calls.some(call => call.op === 'edit' && call.request.patch.prompt !== undefined),
      false,
      'the recurring tick prompt must not replace an undelivered first prompt',
    );
  } finally {
    harness.dispose();
  }
});

test('default fixed loop treats a non-throwing run refusal as not delivered', async () => {
  for (const code of ['schedule_execution_pending', 'schedule_not_found']) {
    const harness = createHarness();
    try {
      harness.ctx.schedule.run = async ({ id }) => ({ id, code });
      const result = await runCommand(harness, 'loop', '15m');
      assert.equal(result.kind, 'success');
      assert.match(result.text, /First run: not executed now/);
      assert.match(result.text, code === 'schedule_execution_pending' ? /queued or running/ : /schedule_not_found/);
      const [task] = harness.tasks.values();
      assert.equal(task.prompt, AUTONOMOUS_LOOP_CHECK);
      assert.equal(
        harness.calls.some(call => call.op === 'edit' && call.request.patch.prompt !== undefined),
        false,
        'an unadmitted first delivery must keep the full prompt',
      );
    } finally {
      harness.dispose();
    }
  }
});

test('the expiry lifecycle follows schedule changes and releases its listener on unload', () => {
  const harness = createHarness();
  const listeners = harness.listeners.get('schedule/changed');
  assert.equal(listeners?.size, 1);
  harness.dispose();
  assert.equal(listeners.size, 0);
});

test('prompt-only invocation runs now through followup and creates no task yet', async () => {
  const harness = createHarness();
  try {
    const result = await runCommand(harness, 'loop', 'check the deploy');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /Loop started in dynamic mode/);
    assert.equal(harness.tasks.size, 0);
    assert.equal(harness.followups.length, 1);
    assert.match(harness.followups[0].id, /^[0-9a-f-]{36}$/i);
    assert.equal(harness.followups[0].role, 'user');
    const prompt = harness.followups[0].content[0].text;
    assert.equal(harness.followups[0].source.kind, 'user');
    assert.match(prompt, /^# \/loop — dynamic mode/);
    assert.match(prompt, /Run the parsed prompt now/);
    assert.match(prompt, /## Task \(run this now\)\n\ncheck the deploy/);
    assert.match(prompt, /ScheduleWakeup/);
    assert.match(prompt, /\/loop check the deploy/);
    assert.match(prompt, /noop/);
    assert.doesNotMatch(prompt, /collapse in the terminal|cannot see your thinking/);
    assert.doesNotMatch(prompt, /loop_wakeup|Continuation policy|state="working"/);
  } finally {
    harness.dispose();
  }
});

test('bare dynamic /loop runs the full autonomous default and uses the dynamic sentinel', async () => {
  const harness = createHarness();
  try {
    const result = await runCommand(harness, 'loop', '');
    assert.equal(result.kind, 'success');
    assert.equal(harness.tasks.size, 0);
    assert.equal(harness.followups.length, 1);
    const prompt = harness.followups[0].content[0].text;
    assert.match(prompt, /^# \/loop — autonomous default with dynamic pacing/);
    assert.match(prompt, /# Autonomous loop check/);
    assert.match(prompt, /You're being invoked on a timer/);
    assert.match(prompt, /autonomous default in dynamic-pacing mode/);
    assert.ok(prompt.includes(AUTONOMOUS_DYNAMIC_SENTINEL));
    assert.match(prompt, /ScheduleWakeup/);
    assert.doesNotMatch(prompt, /Monitor|loop_wakeup|TaskStop|PushNotification/);
  } finally {
    harness.dispose();
  }
});

test('ScheduleWakeup creates a self-paced task from the loop prompt and clamps delay', async () => {
  const harness = createHarness();
  try {
    await runCommand(harness, 'loop', 'check the deploy');
    const first = await runTool(harness, {
      delaySeconds: 120,
      reason: 'waiting on CI run',
      prompt: '/loop check the deploy',
      noop: false,
    });
    assert.equal(first.clampedDelaySeconds, 120);
    assert.equal(first.wasClamped, false);
    assert.equal(typeof first.scheduledFor, 'number');
    assert.equal(harness.tasks.size, 1);
    const [task] = harness.tasks.values();
    assert.equal(task.kind, 'after');
    assert.equal(task.afterSeconds, 120);
    assert.equal(task.status, 'active');
    assert.equal(task.target.kind, 'session');
    assert.match(task.prompt, /^# \/loop — dynamic mode/);
    assert.match(task.prompt, /## Task \(run this now\)\n\ncheck the deploy/);
    assert.match(task.prompt, /\/loop check the deploy/);

    const firstId = task.id;
    task.status = 'ended';
    const second = await runTool(harness, {
      delaySeconds: 10,
      reason: 'quiet PR, wait longer',
      prompt: '/loop check the deploy',
      noop: true,
    });
    assert.equal(second.clampedDelaySeconds, 60);
    assert.equal(second.wasClamped, true);
    assert.equal(harness.tasks.size, 1);
    const same = [...harness.tasks.values()][0];
    assert.equal(same.id, firstId);
    assert.equal(same.status, 'active');
    assert.equal(same.afterSeconds, 60);
  } finally {
    harness.dispose();
  }
});

test('ScheduleWakeup for the autonomous sentinel stores the short dynamic tick prompt', async () => {
  const harness = createHarness();
  try {
    await runCommand(harness, 'loop', '');
    const out = await runTool(harness, {
      delaySeconds: 1200,
      reason: 'quiet branch; check again in 20 minutes',
      prompt: AUTONOMOUS_DYNAMIC_SENTINEL,
      noop: true,
    });
    assert.equal(out.clampedDelaySeconds, 1200);
    const [task] = harness.tasks.values();
    assert.equal(task.kind, 'after');
    assert.equal(task.afterSeconds, 1200);
    assert.equal(task.title, `${TITLE_PREFIX}autonomous default`);
    assert.match(task.prompt, /^# \/loop tick — autonomous default \(dynamic pacing\)/);
    assert.match(task.prompt, /Run the autonomous check using the loop instructions established earlier/);
    assert.match(task.prompt, /call `ScheduleWakeup` again/);
    assert.equal(task.prompt.includes(AUTONOMOUS_DYNAMIC_SENTINEL), true);
    assert.equal(task.prompt.includes(AUTONOMOUS_LOOP_CHECK), false);
  } finally {
    harness.dispose();
  }
});

test('PTC sessions get tools-namespace guidance in every dynamic loop prompt', async () => {
  const harness = createHarness();
  try {
    const normal = harness.makeAgent();
    await runCommand(harness, 'loop', 'check normal mode', normal);
    assert.equal(harness.followups[0].content[0].text.includes(PTC_LOOP_NOTE), false);

    const ptc = harness.makeAgent();
    ptc.session.header.agentPreset = 'ptc';

    await runCommand(harness, 'loop', 'check ptc mode', ptc);
    const first = harness.followups[1].content[0].text;
    assert.ok(first.includes(PTC_LOOP_NOTE));
    assert.match(first, /const tools = globalThis\.tools;/);
    assert.match(first, /globalThis\.tools\.ScheduleWakeup/);

    const wake = await runTool(harness, {
      delaySeconds: 270,
      reason: 'keep the PTC loop alive',
      prompt: '/loop check ptc mode',
      noop: false,
    }, ptc);
    assert.equal(typeof wake.scheduledFor, 'number');
    const scheduled = [...harness.tasks.values()].find(task => task.kind === 'after');
    assert.ok(scheduled.prompt.includes(PTC_LOOP_NOTE));

    await runCommand(harness, 'loop', '', ptc);
    assert.ok(harness.followups[2].content[0].text.includes(PTC_LOOP_NOTE));
    await runTool(harness, {
      delaySeconds: 1200,
      reason: 'continue the autonomous PTC loop',
      prompt: AUTONOMOUS_DYNAMIC_SENTINEL,
      noop: true,
    }, ptc);
    assert.ok(scheduled.prompt.includes(PTC_LOOP_NOTE));
  } finally {
    harness.dispose();
  }
});

test('ScheduleWakeup autonomous tick re-reads loop.md when present', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-loop-plugin-'));
  const harness = createHarness();
  try {
    const cwd = path.join(root, 'project');
    await fs.mkdir(path.join(cwd, '.claude'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.claude', 'loop.md'), 'Check PR #42 and update the docs.\n', 'utf8');
    const agent = harness.makeAgent('session-1', cwd);
    await runCommand(harness, 'loop', '', agent);
    await runTool(harness, {
      delaySeconds: 1200,
      reason: 'follow loop.md',
      prompt: AUTONOMOUS_DYNAMIC_SENTINEL,
      noop: false,
    }, agent);
    const [task] = harness.tasks.values();
    assert.equal(task.title, `${TITLE_PREFIX}loop.md tasks`);
    assert.match(task.prompt, /^# \/loop tick — loop\.md tasks \(dynamic pacing\)/);
    assert.match(task.prompt, /re-read the current loop\.md/);
    assert.match(task.prompt, /\.claude\/loop\.md/);
    assert.match(task.prompt, /edits to loop\.md take effect on this iteration/);
    assert.equal(task.prompt.includes(AUTONOMOUS_DYNAMIC_SENTINEL), true);
  } finally {
    harness.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('ScheduleWakeup stop ends only dynamic wakeups and ignores other fields', async () => {
  const harness = createHarness();
  try {
    await runCommand(harness, 'loop', '5m fixed monitor');
    await runCommand(harness, 'loop', 'watch the PR');
    await runTool(harness, {
      delaySeconds: 1200,
      reason: 'watching PR',
      prompt: '/loop watch the PR',
      noop: true,
    });
    assert.equal(harness.tasks.size, 2);
    const out = await runTool(harness, {
      stop: true,
      delaySeconds: 'ignored',
      reason: 123,
      prompt: null,
      noop: 'ignored',
    });
    assert.deepEqual(out, { stopped: true, cancelledWakeups: 1 });
    assert.equal(harness.tasks.size, 1);
    const remaining = [...harness.tasks.values()][0];
    assert.equal(remaining.kind, 'cron');
    assert.equal(remaining.prompt, 'fixed monitor');

    const none = await runTool(harness, { stop: true });
    assert.deepEqual(none, { stopped: true, cancelledWakeups: 0 });
  } finally {
    harness.dispose();
  }
});

test('ScheduleWakeup validates required fields and refuses fixed-loop prompts', async () => {
  const harness = createHarness();
  try {
    const base = { delaySeconds: 120, reason: 'watching CI', prompt: '/loop watch CI', noop: false };
    await assert.rejects(() => runTool(harness, { ...base, delaySeconds: undefined }), /delaySeconds is required/);
    await assert.rejects(() => runTool(harness, { ...base, delaySeconds: '120' }), /finite number/);
    await assert.rejects(() => runTool(harness, { ...base, reason: ' ' }), /reason is required/);
    await assert.rejects(() => runTool(harness, { ...base, prompt: '' }), /prompt is required/);
    await assert.rejects(() => runTool(harness, { ...base, noop: undefined }), /noop must be true or false/);
    await assert.rejects(() => runTool(harness, { ...base, prompt: '/loop 5m fixed monitor' }), /only continues self-paced loops/);
    assert.equal(harness.tasks.size, 0);
  } finally {
    harness.dispose();
  }
});

test('/loop and ScheduleWakeup refuse delegated subagent sessions', async () => {
  const harness = createHarness();
  try {
    const agent = harness.makeAgent();
    agent.session.header.delegationDepth = 1;
    const started = await runCommand(harness, 'loop', 'check the deploy', agent);
    assert.equal(started.kind, 'error');
    assert.match(started.text, /delegated subagent/);
    await assert.rejects(
      () => runTool(harness, {
        delaySeconds: 120,
        reason: 'trying to loop from a subagent',
        prompt: '/loop check the deploy',
        noop: false,
      }, agent),
      /delegated subagent/,
    );
    assert.equal(harness.tasks.size, 0);
    assert.equal(harness.followups.length, 0);
  } finally {
    harness.dispose();
  }
});

test('DSH /loops management lists, pauses, resumes, shows, and stops loops', async () => {
  const harness = createHarness();
  try {
    await runCommand(harness, 'loop', '5m check the deploy');
    await runCommand(harness, 'loop', '10m check the build');
    const firstTask = [...harness.tasks.values()][0];
    const secondTask = [...harness.tasks.values()][1];
    const firstShort = firstTask.id.slice('schedule-'.length, 'schedule-'.length + 8);
    const secondShort = secondTask.id.slice('schedule-'.length, 'schedule-'.length + 8);

    const listed = await runCommand(harness, 'loops', 'list');
    assert.equal(listed.kind, 'success');
    assert.match(listed.text, /Loops in this session \(2\)/);
    assert.match(listed.text, /check the deploy/);
    assert.match(listed.text, /check the build/);
    assert.match(listed.text, /fixed · cron \*\/5 \* \* \* \*/);

    const shown = await runCommand(harness, 'loops', `show ${firstShort}`);
    assert.equal(shown.kind, 'success');
    assert.match(shown.text, /Status: active/);
    assert.match(shown.text, /fixed · cron \*\/5 \* \* \* \*/);
    assert.match(shown.text, /check the deploy/);

    assert.equal((await runCommand(harness, 'loops', `pause ${firstShort}`)).kind, 'success');
    assert.equal(firstTask.status, 'paused');
    assert.match((await runCommand(harness, 'loops', `pause ${firstShort}`)).text, /already paused/);
    assert.match((await runCommand(harness, 'loops', 'list')).text, /paused · fixed/);
    assert.equal((await runCommand(harness, 'loops', `resume ${firstShort}`)).kind, 'success');
    assert.equal(firstTask.status, 'active');
    assert.match((await runCommand(harness, 'loops', `resume ${firstShort}`)).text, /already active/);

    const stopped = await runCommand(harness, 'loops', `stop ${secondShort}`);
    assert.equal(stopped.kind, 'success');
    assert.match(stopped.text, /Stopped loop/);
    assert.equal(harness.tasks.has(secondTask.id), false);

    const single = await runCommand(harness, 'loops', 'stop');
    assert.equal(single.kind, 'success');
    assert.equal(harness.tasks.size, 0);

    await runCommand(harness, 'loop', '5m first');
    await runCommand(harness, 'loop', '10m second');
    const multiple = await runCommand(harness, 'loops', 'stop');
    assert.equal(multiple.kind, 'error');
    assert.match(multiple.text, /Multiple active loops/);
    const all = await runCommand(harness, 'loops', 'stop all');
    assert.equal(all.kind, 'success');
    assert.match(all.text, /Stopped 2 loops/);
    assert.equal(harness.tasks.size, 0);
  } finally {
    harness.dispose();
  }
});

test('/loops help shows Claude-compatible syntax and DSH extension commands', async () => {
  const harness = createHarness();
  try {
    const result = await runCommand(harness, 'loops', 'help');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /\/loop \[interval\] <prompt>/);
    assert.match(result.text, /DSH extensions:/);
    assert.match(result.text, /\/loops list/);
    assert.match(result.text, /30 days/);
  } finally {
    harness.dispose();
  }
});

test('load migrates legacy self-paced prompt markers without changing timing', async () => {
  const legacy = {
    kind: 'after',
    title: 'Loop · check the deploy',
    prompt: [
      LEGACY_SELF_PACED_MARKER,
      'Continuation policy: dsh-loop-policy-v3',
      'You are running one iteration of a self-paced loop.',
      '',
      'Task:',
      'check the deploy',
    ].join('\n'),
    afterSeconds: 3600,
    scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
    status: 'active',
  };
  const harness = createHarness([legacy]);
  try {
    await settle();
    const [task] = harness.tasks.values();
    assert.equal(task.afterSeconds, 3600);
    assert.equal(task.status, 'active');
    assert.match(task.prompt, /^# \/loop — dynamic mode/);
    assert.match(task.prompt, /## Task \(run this now\)\n\ncheck the deploy/);
    assert.match(task.prompt, /\/loop check the deploy/);
    assert.equal(task.prompt.includes(LEGACY_SELF_PACED_MARKER), false);
    assert.match(task.prompt, /ScheduleWakeup/);
    assert.doesNotMatch(task.prompt, /loop_wakeup|state="working"/);
  } finally {
    harness.dispose();
  }
});

test('load expires loops older than 30 days and keeps fresh loops', async () => {
  const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
  const fresh = new Date(Date.now() - 29 * 24 * 60 * 60 * 1000).toISOString();
  const harness = createHarness([
    {
      kind: 'cron',
      title: 'Loop · old loop',
      prompt: 'old loop',
      expression: '*/5 * * * *',
      timeZone: 'UTC',
      scheduledAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: old,
      updatedAt: old,
    },
    {
      kind: 'cron',
      title: 'Loop · fresh loop',
      prompt: 'fresh loop',
      expression: '*/5 * * * *',
      timeZone: 'UTC',
      scheduledAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: fresh,
      updatedAt: fresh,
    },
  ]);
  try {
    await settle();
    const titles = [...harness.tasks.values()].map(task => task.title);
    assert.deepEqual(titles, ['Loop · fresh loop']);
  } finally {
    harness.dispose();
  }
});
