import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUTONOMOUS_DYNAMIC_SENTINEL,
  LEGACY_SELF_PACED_MARKER,
  LoopInputError,
  MAX_LOOP_AGE_MS,
  TITLE_PREFIX,
  clampWakeupDelay,
  expiryOfLoop,
  extractUserPrompt,
  formatDuration,
  intervalToCron,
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
} from '../src/parser.js';

test('parses a leading fixed interval and maps it to a cron cadence', () => {
  const parsed = parseLoopInput(' 5m check the deploy ');
  assert.equal(parsed.kind, 'create');
  assert.equal(parsed.mode, 'fixed');
  assert.equal(parsed.prompt, 'check the deploy');
  assert.equal(parsed.originalInput, '5m check the deploy');
  assert.equal(parsed.requestedSeconds, 300);
  assert.equal(parsed.intervalSeconds, 300);
  assert.equal(parsed.amount, 5);
  assert.equal(parsed.unit, 'm');
  assert.equal(parsed.cronExpression, '*/5 * * * *');
  assert.equal(parsed.humanCadence, 'every 5m');
  assert.equal(parsed.rounded, false);
});

test('rounds intervals to Claude Code cron cadences and reports rounding', () => {
  const seconds = parseLoopInput('30s check');
  assert.equal(seconds.requestedSeconds, 30);
  assert.equal(seconds.intervalSeconds, 60);
  assert.equal(seconds.unit, 'm');
  assert.equal(seconds.cronExpression, '*/1 * * * *');
  assert.equal(seconds.rounded, true);

  const ninetySeconds = parseLoopInput('90s check');
  assert.equal(ninetySeconds.intervalSeconds, 120);
  assert.equal(ninetySeconds.unit, 'm');
  assert.equal(ninetySeconds.cronExpression, '*/2 * * * *');
  assert.equal(ninetySeconds.rounded, true);

  const sevenMinutes = parseLoopInput('7m check');
  assert.equal(sevenMinutes.intervalSeconds, 360);
  assert.equal(sevenMinutes.cronExpression, '*/6 * * * *');
  assert.equal(sevenMinutes.rounded, true);

  const ninetyMinutes = parseLoopInput('90m check');
  assert.equal(ninetyMinutes.intervalSeconds, 7200);
  assert.equal(ninetyMinutes.unit, 'h');
  assert.equal(ninetyMinutes.cronExpression, '0 */2 * * *');
  assert.equal(ninetyMinutes.rounded, true);

  const oneDay = parseLoopInput('24h check');
  assert.equal(oneDay.intervalSeconds, 86400);
  assert.equal(oneDay.unit, 'd');
  assert.equal(oneDay.cronExpression, '0 0 * * *');
});

test('leading interval token has priority and compound tokens stay prompts', () => {
  const leading = parseLoopInput('5m check every 2 hours');
  assert.equal(leading.mode, 'fixed');
  assert.equal(leading.intervalSeconds, 300);
  assert.equal(leading.prompt, 'check every 2 hours');

  const compound = parseLoopInput('1h30m check');
  assert.equal(compound.mode, 'dynamic');
  assert.equal(compound.prompt, '1h30m check');
  assert.equal(compound.originalInput, '1h30m check');
});

test('parses trailing every clauses only when followed by a time expression', () => {
  const hours = parseLoopInput('check the deploy every 2 hours');
  assert.equal(hours.mode, 'fixed');
  assert.equal(hours.requestedSeconds, 7200);
  assert.equal(hours.intervalSeconds, 7200);
  assert.equal(hours.cronExpression, '0 */2 * * *');
  assert.equal(hours.humanCadence, 'every 2h');
  assert.equal(hours.prompt, 'check the deploy');

  const minutes = parseLoopInput('run tests every 5 minutes');
  assert.equal(minutes.mode, 'fixed');
  assert.equal(minutes.intervalSeconds, 300);
  assert.equal(minutes.cronExpression, '*/5 * * * *');
  assert.equal(minutes.prompt, 'run tests');

  const trailingRound = parseLoopInput('check every 7m');
  assert.equal(trailingRound.intervalSeconds, 360);
  assert.equal(trailingRound.prompt, 'check');
  assert.equal(trailingRound.rounded, true);

  const everyPr = parseLoopInput('check every PR');
  assert.equal(everyPr.mode, 'dynamic');
  assert.equal(everyPr.prompt, 'check every PR');

  const leadingEvery = parseLoopInput('every 2 hours check');
  assert.equal(leadingEvery.mode, 'dynamic');
  assert.equal(leadingEvery.prompt, 'every 2 hours check');
});

test('interval-only and bare invocations parse without synthesizing prompts', () => {
  const intervalOnly = parseLoopInput('15m');
  assert.equal(intervalOnly.mode, 'fixed');
  assert.equal(intervalOnly.prompt, '');
  assert.equal(intervalOnly.cronExpression, '*/15 * * * *');
  assert.equal(intervalOnly.rounded, false);

  assert.deepEqual(parseLoopInput(''), {
    kind: 'create',
    mode: 'dynamic',
    prompt: '',
    originalInput: '',
  });
});

test('prompt-only invocation is dynamic and keeps control words as prompts', () => {
  assert.deepEqual(parseLoopInput('check the deploy'), {
    kind: 'create',
    mode: 'dynamic',
    prompt: 'check the deploy',
    originalInput: 'check the deploy',
  });
  for (const word of ['help', 'list', 'stop', 'pause', 'resume', 'show']) {
    const parsed = parseLoopInput(word);
    assert.equal(parsed.mode, 'dynamic');
    assert.equal(parsed.prompt, word);
  }
});

test('rejects non-positive and over-limit intervals and exports cron conversion', () => {
  assert.throws(() => parseLoopInput('31d'), LoopInputError);
  assert.throws(() => parseLoopInput('0m'), LoopInputError);
  assert.throws(() => intervalToCron(0, 'm'), LoopInputError);
  const converted = intervalToCron(1, 'd');
  assert.equal(converted.cronExpression, '0 0 * * *');
  assert.equal(converted.intervalSeconds, 86400);
});

test('DSH management subcommands live under /loops, not /loop', () => {
  assert.deepEqual(parseLoopControl('help'), { kind: 'help' });
  assert.deepEqual(parseLoopControl('list'), { kind: 'list' });
  assert.deepEqual(parseLoopControl('status'), { kind: 'list' });
  assert.deepEqual(parseLoopControl('ls'), { kind: 'list' });
  assert.deepEqual(parseLoopControl('stop'), { kind: 'stop' });
  assert.deepEqual(parseLoopControl('cancel'), { kind: 'stop' });
  assert.deepEqual(parseLoopControl('stop all'), { kind: 'stop', target: 'all' });
  assert.deepEqual(parseLoopControl('stop abc12345'), { kind: 'stop', target: 'abc12345' });
  assert.deepEqual(parseLoopControl('pause abc12345'), { kind: 'pause', target: 'abc12345' });
  assert.deepEqual(parseLoopControl('resume abc12345'), { kind: 'resume', target: 'abc12345' });
  assert.deepEqual(parseLoopControl('show abc12345'), { kind: 'show', target: 'abc12345' });
  assert.deepEqual(parseLoopControl('view abc12345'), { kind: 'show', target: 'abc12345' });
  assert.throws(() => parseLoopControl('pause'), LoopInputError);
  assert.throws(() => parseLoopControl('resume'), LoopInputError);
  assert.throws(() => parseLoopControl('show'), LoopInputError);
  assert.throws(() => parseLoopControl('check the deploy'), LoopInputError);
});

test('formats durations and derives bounded loop titles', () => {
  assert.equal(formatDuration(90), '1m 30s');
  assert.equal(formatDuration(300), '5m');
  assert.equal(formatDuration(3661), '1h 1m 1s');
  assert.equal(formatDuration(86400), '1d');
  const title = loopTitle('a'.repeat(500));
  assert.ok(title.startsWith(TITLE_PREFIX));
  assert.ok(title.length <= 120);
});

test('matches short and full loop ids', () => {
  const id = 'schedule-abcdef12-3456-4789-8abc-def012345678';
  assert.equal(shortLoopId(id), 'abcdef12');
  assert.equal(matchesLoopId(id, 'abcdef12'), true);
  assert.equal(matchesLoopId(id, 'abcdef'), true);
  assert.equal(matchesLoopId(id, id), true);
  assert.equal(matchesLoopId(id, 'abc'), false);
  assert.equal(matchesLoopId(id, 'zzzz'), false);
});

test('identifies tasks and migrates only legacy self-paced prompt markers', () => {
  const legacyPrompt = `${LEGACY_SELF_PACED_MARKER}\nContinuation policy: dsh-loop-policy-v3\n\nTask:\ncheck the deploy`;
  const legacy = { id: 'schedule-1', kind: 'after', title: 'Old loop', prompt: legacyPrompt };
  assert.equal(isLoopTask(legacy), true);
  assert.equal(isLegacySelfPacedTask(legacy), true);
  assert.equal(isSelfPacedLoopTask(legacy), true);
  assert.equal(extractUserPrompt(legacy), 'check the deploy');

  const fixed = { kind: 'cron', title: `${TITLE_PREFIX}check the deploy`, prompt: 'check the deploy', expression: '*/5 * * * *' };
  assert.equal(isLoopTask(fixed), true);
  assert.equal(isSelfPacedLoopTask(fixed), false);
  assert.equal(loopTaskSummary(fixed), 'check the deploy');
  assert.equal(isLoopTask({ title: 'unrelated task', prompt: 'check the deploy' }), false);
});

test('clamps ScheduleWakeup delays to 60–3600 seconds', () => {
  assert.deepEqual(clampWakeupDelay(60), { delaySeconds: 60, wasClamped: false });
  assert.deepEqual(clampWakeupDelay(59), { delaySeconds: 60, wasClamped: true });
  assert.deepEqual(clampWakeupDelay(270), { delaySeconds: 270, wasClamped: false });
  assert.deepEqual(clampWakeupDelay(5000), { delaySeconds: 3600, wasClamped: true });
  assert.deepEqual(clampWakeupDelay(-10), { delaySeconds: 60, wasClamped: true });
  assert.equal(AUTONOMOUS_DYNAMIC_SENTINEL, '<<autonomous-loop-dynamic>>');
  assert.throws(() => clampWakeupDelay(Number.NaN), LoopInputError);
  assert.throws(() => clampWakeupDelay('120'), LoopInputError);
});

test('computes the 30-day expiry from task creation', () => {
  const createdAt = '2026-12-01T00:00:00.000Z';
  const task = { createdAt };
  assert.equal(expiryOfLoop(task), Date.parse(createdAt) + MAX_LOOP_AGE_MS);
  assert.equal(isExpiredLoop(task, Date.parse(createdAt) + MAX_LOOP_AGE_MS - 1), false);
  assert.equal(isExpiredLoop(task, Date.parse(createdAt) + MAX_LOOP_AGE_MS), true);
  assert.equal(expiryOfLoop({}), null);
  assert.equal(isExpiredLoop({}), false);
});
