import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply } from '../index.js';
import {
  SELF_PACED_MARKER,
  SELF_PACED_POLICY_VERSION,
  TITLE_PREFIX,
} from '../src/parser.js';

function makeAgent(id = 'session-1', cwd = undefined) {
  return {
    id,
    session: {
      id,
      header: {
        ...(cwd === undefined ? {} : { cwd }),
        delegationDepth: 0,
      },
    },
  };
}

function createHarness() {
  const tasks = new Map();
  const calls = [];
  let seq = 0;

  function scheduledAtFor(timing) {
    const delaySeconds = timing.kind === 'every' ? timing.every_seconds : timing.after_seconds;
    return new Date(Date.now() + delaySeconds * 1000).toISOString();
  }

  function entryFrom(request, id) {
    const timing = request.timing;
    const entry = {
      id,
      kind: timing.kind,
      title: request.title,
      prompt: request.prompt,
      target: request.target,
      status: 'active',
      scheduledAt: scheduledAtFor(timing),
    };
    if (timing.kind === 'every') entry.everySeconds = timing.every_seconds;
    else entry.afterSeconds = timing.after_seconds;
    return entry;
  }

  const schedule = {
    async create(request, actorSessionId) {
      calls.push({ op: 'create', request, actorSessionId });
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
    async edit(request, actorSessionId) {
      calls.push({ op: 'edit', request, actorSessionId });
      const task = tasks.get(request.id);
      if (task === undefined) return { id: request.id, code: 'schedule_not_found' };
      if (request.action === 'delete') {
        tasks.delete(request.id);
        return { id: request.id, deleted: true };
      }
      const patch = request.patch;
      if (patch.prompt !== undefined) task.prompt = patch.prompt;
      if (patch.timing !== undefined) {
        task.kind = patch.timing.kind;
        if (task.kind === 'after') {
          task.afterSeconds = patch.timing.after_seconds;
          delete task.everySeconds;
        } else if (task.kind === 'every') {
          task.everySeconds = patch.timing.every_seconds;
          delete task.afterSeconds;
        }
        task.scheduledAt = scheduledAtFor(patch.timing);
      }
      if (patch.active === true) task.status = 'active';
      if (patch.active === false) task.status = 'paused';
      return structuredClone(task);
    },
  };

  let commandDef;
  let toolDef;
  const ctx = {
    logger: { warn() {} },
    schedule,
    effect(fn) {
      const cleanup = fn();
      return cleanup;
    },
    commands: {
      register(definition) {
        commandDef = definition;
        return () => {};
      },
    },
    tools: {
      register(definition) {
        toolDef = definition;
        return () => {};
      },
    },
  };
  apply(ctx);
  return { ctx, tasks, calls, commandDef, toolDef, agent: makeAgent() };
}

async function runCommand(harness, rawInput, agent = harness.agent) {
  return await harness.commandDef.handler({
    rawInput,
    agent,
    attachments: [],
    signal: new AbortController().signal,
    commandId: 'test-command',
  });
}

async function runTool(harness, args, agent = harness.agent) {
  return await harness.toolDef.execute(args, {
    agent,
    signal: new AbortController().signal,
  });
}

test('registers the loop command and loop_wakeup tool', () => {
  const harness = createHarness();
  assert.equal(harness.commandDef.name, 'loop');
  assert.match(harness.commandDef.description, /repeatedly/);
  assert.equal(harness.toolDef.name, 'loop_wakeup');
  assert.equal(harness.toolDef.host, 'independent');
  assert.equal(harness.toolDef.output.schema.type, 'string');
});

test('creates a fixed interval loop targeting the calling session', async () => {
  const harness = createHarness();
  const result = await runCommand(harness, '5m check the deploy');
  assert.equal(result.kind, 'success');
  assert.match(result.text, /Loop started/);
  assert.match(result.text, /fixed · every 5m/);
  assert.equal(harness.tasks.size, 1);
  const [task] = harness.tasks.values();
  assert.equal(task.kind, 'every');
  assert.equal(task.everySeconds, 300);
  assert.equal(task.prompt, 'check the deploy');
  assert.equal(task.target.kind, 'session');
  assert.equal(task.target.sessionId, 'session-1');
  assert.equal(task.title, `${TITLE_PREFIX}check the deploy`);
  assert.equal(harness.calls[0].actorSessionId, 'session-1');
});

test('creates a self-paced loop with an immediate first iteration and a wakeup contract', async () => {
  const harness = createHarness();
  const result = await runCommand(harness, 'check the deploy');
  assert.equal(result.kind, 'success');
  assert.match(result.text, /self-paced/);
  const [task] = harness.tasks.values();
  assert.equal(task.kind, 'after');
  assert.equal(task.afterSeconds, 1);
  assert.ok(task.prompt.startsWith(SELF_PACED_MARKER));
  assert.match(task.prompt, /loop_wakeup/);
  assert.ok(task.prompt.endsWith('check the deploy'));
});

test('bare and interval-only invocations load .dsh/loop.md as the default prompt', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-loop-plugin-'));
  try {
    const cwd = path.join(root, 'project');
    await fs.mkdir(path.join(cwd, '.dsh'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.dsh', 'loop.md'), 'Keep the release branch healthy.\n', 'utf8');
    const harness = createHarness();
    const agent = makeAgent('session-1', cwd);

    const dynamic = await runCommand(harness, '', agent);
    assert.equal(dynamic.kind, 'success');
    assert.match(dynamic.text, /default \(\.dsh\/loop\.md\)/);
    const dynamicTask = [...harness.tasks.values()][0];
    assert.ok(dynamicTask.prompt.includes('Keep the release branch healthy.'));

    const fixed = await runCommand(harness, '15m', agent);
    assert.equal(fixed.kind, 'success');
    const fixedTask = [...harness.tasks.values()][1];
    assert.equal(fixedTask.prompt, 'Keep the release branch healthy.');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('lists non-ended loops belonging to this session', async () => {
  const harness = createHarness();
  await runCommand(harness, '5m check the deploy');
  await runCommand(harness, '10m check the build');
  const other = makeAgent('session-2');
  await runCommand(harness, '1m other session', other);
  const unrelated = [...harness.tasks.values()][0];
  unrelated.title = 'unrelated task';

  const result = await runCommand(harness, 'list');
  assert.equal(result.kind, 'success');
  assert.match(result.text, /Loops in this session \(1\)/);
  assert.match(result.text, /check the build/);
  assert.doesNotMatch(result.text, /check the deploy/);
  assert.doesNotMatch(result.text, /other session/);
});

test('stops loops by short id, by single-active convenience, and by all', async () => {
  const harness = createHarness();
  await runCommand(harness, '5m check the deploy');
  const first = [...harness.tasks.keys()][0];
  const shortId = first.slice('schedule-'.length, 'schedule-'.length + 8);

  const stopped = await runCommand(harness, `stop ${shortId}`);
  assert.equal(stopped.kind, 'success');
  assert.match(stopped.text, /Stopped loop/);
  assert.equal(harness.tasks.size, 0);

  await runCommand(harness, '5m first');
  const single = await runCommand(harness, 'stop');
  assert.equal(single.kind, 'success');
  assert.equal(harness.tasks.size, 0);

  await runCommand(harness, '5m first');
  await runCommand(harness, '10m second');
  const multiple = await runCommand(harness, 'stop');
  assert.equal(multiple.kind, 'error');
  assert.match(multiple.text, /Multiple active loops/);

  const all = await runCommand(harness, 'stop all');
  assert.equal(all.kind, 'success');
  assert.match(all.text, /Stopped 2 loops/);
  assert.equal(harness.tasks.size, 0);
});

test('pauses, resumes, and shows loops by short id', async () => {
  const harness = createHarness();
  await runCommand(harness, '5m check the deploy');
  const [task] = harness.tasks.values();
  const shortId = task.id.slice('schedule-'.length, 'schedule-'.length + 8);

  const shown = await runCommand(harness, `show ${shortId}`);
  assert.equal(shown.kind, 'success');
  assert.match(shown.text, /Status: active/);
  assert.match(shown.text, /fixed · every 5m/);
  assert.match(shown.text, /check the deploy/);

  const paused = await runCommand(harness, `pause ${shortId}`);
  assert.equal(paused.kind, 'success');
  assert.equal(task.status, 'paused');
  const listed = await runCommand(harness, 'list');
  assert.match(listed.text, /paused · fixed · every 5m/);

  const resumed = await runCommand(harness, `resume ${shortId}`);
  assert.equal(resumed.kind, 'success');
  assert.equal(task.status, 'active');

  const alreadyActive = await runCommand(harness, `resume ${shortId}`);
  assert.match(alreadyActive.text, /already active/);
  const pausedAgain = await runCommand(harness, `pause ${shortId}`);
  assert.match(pausedAgain.text, /Paused loop/);
  const pauseAgain = await runCommand(harness, `pause ${shortId}`);
  assert.match(pauseAgain.text, /already paused/);
});

test('loop_wakeup reschedules an ended self-paced loop with working state and can stop it', async () => {
  const harness = createHarness();
  await runCommand(harness, 'check the deploy');
  const [task] = harness.tasks.values();
  task.status = 'ended';

  const rescheduled = await runTool(harness, {
    schedule_id: task.id,
    state: 'working',
    delay_seconds: 120,
    reason: 'finishing verification',
  });
  assert.match(rescheduled, /Next self-paced iteration scheduled in 2m/);
  assert.match(rescheduled, /state: working/);
  assert.match(rescheduled, /finishing verification/);
  assert.equal(task.status, 'active');
  assert.equal(task.kind, 'after');
  assert.equal(task.afterSeconds, 120);

  task.status = 'ended';
  const stopped = await runTool(harness, { schedule_id: task.id, stop: true });
  assert.match(stopped, /Stopped self-paced loop/);
  assert.equal(harness.tasks.size, 0);
});

test('loop_wakeup enforces state-specific delay ceilings and reasons', async () => {
  const harness = createHarness();
  await runCommand(harness, 'check the deploy');
  const [task] = harness.tasks.values();
  task.status = 'ended';

  await assert.rejects(
    () => runTool(harness, { schedule_id: task.id, delay_seconds: 60 }),
    /state is required/,
  );
  await assert.rejects(
    () => runTool(harness, { schedule_id: task.id, state: 'working', delay_seconds: 181 }),
    /For state "working", delay_seconds must be an integer from 30 through 180/,
  );
  await assert.rejects(
    () => runTool(harness, { schedule_id: task.id, state: 'working', delay_seconds: 29 }),
    /30 through 180/,
  );
  await assert.rejects(
    () => runTool(harness, { schedule_id: task.id, state: 'waiting', delay_seconds: 1800 }),
    /requires a short reason/,
  );
  await assert.rejects(
    () => runTool(harness, { schedule_id: task.id, state: 'waiting', delay_seconds: 180, reason: 'blocked' }),
    /181 through 1800/,
  );
  await assert.rejects(
    () => runTool(harness, { schedule_id: task.id, state: 'idle', delay_seconds: 1800, reason: 'no work left' }),
    /1801 through 3600/,
  );

  const waiting = await runTool(harness, {
    schedule_id: task.id,
    state: 'waiting',
    delay_seconds: 1800,
    reason: 'device unavailable until tomorrow',
  });
  assert.match(waiting, /state: waiting/);
  assert.equal(task.status, 'active');
  assert.equal(task.afterSeconds, 1800);

  task.status = 'ended';
  const idle = await runTool(harness, {
    schedule_id: task.id,
    state: 'idle',
    delay_seconds: 3600,
    reason: 'no actionable work; monitoring only',
  });
  assert.match(idle, /state: idle/);
  assert.equal(task.afterSeconds, 3600);

  task.status = 'ended';
  const working = await runTool(harness, {
    schedule_id: task.id,
    state: 'working',
    delay_seconds: 30,
  });
  assert.match(working, /state: working/);
  assert.equal(task.afterSeconds, 30);
});

test('loop_wakeup rejects fixed loops, other sessions, and stopping with extra fields', async () => {
  const harness = createHarness();
  await runCommand(harness, '5m check the deploy');
  const fixedTask = [...harness.tasks.values()][0];
  await assert.rejects(
    () => runTool(harness, { schedule_id: fixedTask.id, state: 'working', delay_seconds: 60 }),
    /not a self-paced \/loop task/,
  );

  await runCommand(harness, 'check the deploy');
  const dynamicTask = [...harness.tasks.values()].find(task => task.kind === 'after');
  const other = makeAgent('session-2');
  await assert.rejects(
    () => runTool(harness, { schedule_id: dynamicTask.id, state: 'working', delay_seconds: 60 }, other),
    /different session/,
  );
  await assert.rejects(
    () => runTool(harness, { schedule_id: dynamicTask.id, state: 'working', delay_seconds: 60, stop: true }),
    /When stopping, omit state and delay_seconds/,
  );
  await assert.rejects(
    () => runTool(harness, { schedule_id: dynamicTask.id, state: 'working', stop: true }),
    /When stopping, omit state and delay_seconds/,
  );
});

test('load migrates legacy self-paced prompts and shortens stale long waits', async () => {
  const harness = createHarness();
  await runCommand(harness, 'check the deploy');
  const [task] = harness.tasks.values();
  task.prompt = [
    SELF_PACED_MARKER,
    'You are running one iteration of a self-paced loop. Complete the task below, then decide whether to continue.',
    '',
    '- To continue, call the `loop_wakeup` tool with schedule_id, delay_seconds (an integer from 60 through 3600), and a short reason.',
    '- Choose a short delay while work is active or nearly done; choose a longer delay when little is changing.',
    '',
    'Task:',
    'check the deploy',
  ].join('\n');
  task.afterSeconds = 3600;
  task.scheduledAt = new Date(Date.now() + 3600_000).toISOString();

  apply(harness.ctx);
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.ok(task.prompt.includes(SELF_PACED_POLICY_VERSION));
  assert.match(task.prompt, /state="working"/);
  assert.match(task.prompt, /check the deploy/);
  assert.equal(task.afterSeconds, 30);
  assert.equal(task.status, 'active');
});
