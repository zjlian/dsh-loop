import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LoopInputError,
  SELF_PACED_MARKER,
  SELF_PACED_POLICY_VERSION,
  TITLE_PREFIX,
  extractUserPrompt,
  formatDuration,
  isLoopTask,
  loopTitle,
  matchesLoopId,
  parseLoopInput,
  renderSelfPacedPrompt,
  shortLoopId,
} from '../src/parser.js';

test('parses a leading fixed interval and prompt', () => {
  assert.deepEqual(parseLoopInput(' 5m check the deploy '), {
    kind: 'create',
    mode: 'fixed',
    requestedSeconds: 300,
    intervalSeconds: 300,
    prompt: 'check the deploy',
  });
});

test('rounds sub-minute and second-bearing intervals up to one minute', () => {
  assert.equal(parseLoopInput('30s').intervalSeconds, 60);
  assert.equal(parseLoopInput('90s check').intervalSeconds, 120);
  assert.equal(parseLoopInput('2m30s check').intervalSeconds, 180);
});

test('keeps arbitrary fixed intervals without rounding to cron steps', () => {
  assert.equal(parseLoopInput('7m check').intervalSeconds, 420);
  assert.equal(parseLoopInput('90m check').intervalSeconds, 5400);
  assert.equal(parseLoopInput('1h30m check').intervalSeconds, 5400);
});

test('parses trailing and leading every clauses', () => {
  assert.deepEqual(parseLoopInput('check the deploy every 2 hours'), {
    kind: 'create',
    mode: 'fixed',
    requestedSeconds: 7200,
    intervalSeconds: 7200,
    prompt: 'check the deploy',
  });
  assert.deepEqual(parseLoopInput('every 2 hours check the deploy'), {
    kind: 'create',
    mode: 'fixed',
    requestedSeconds: 7200,
    intervalSeconds: 7200,
    prompt: 'check the deploy',
  });
});

test('interval-only and bare invocations use the default prompt', () => {
  assert.deepEqual(parseLoopInput('15m'), {
    kind: 'create',
    mode: 'fixed',
    requestedSeconds: 900,
    intervalSeconds: 900,
    prompt: '',
  });
  assert.deepEqual(parseLoopInput(''), { kind: 'create', mode: 'dynamic', prompt: '' });
});

test('prompt-only invocation is self-paced', () => {
  assert.deepEqual(parseLoopInput('check the deploy'), {
    kind: 'create',
    mode: 'dynamic',
    prompt: 'check the deploy',
  });
});

test('rejects intervals over 30 days and duplicate interval syntax', () => {
  assert.throws(() => parseLoopInput('31d'), LoopInputError);
  assert.throws(() => parseLoopInput('5m check every 2 hours'), LoopInputError);
});

test('recognizes control subcommands without stealing ordinary prompts', () => {
  assert.deepEqual(parseLoopInput('help'), { kind: 'help' });
  assert.deepEqual(parseLoopInput('list'), { kind: 'list' });
  assert.deepEqual(parseLoopInput('status'), { kind: 'list' });
  assert.deepEqual(parseLoopInput('stop'), { kind: 'stop' });
  assert.deepEqual(parseLoopInput('cancel'), { kind: 'stop' });
  assert.deepEqual(parseLoopInput('stop all'), { kind: 'stop', target: 'all' });
  assert.deepEqual(parseLoopInput('stop abc12345'), { kind: 'stop', target: 'abc12345' });
  assert.deepEqual(parseLoopInput('pause abc12345'), { kind: 'pause', target: 'abc12345' });
  assert.deepEqual(parseLoopInput('resume abc12345'), { kind: 'resume', target: 'abc12345' });
  assert.deepEqual(parseLoopInput('show abc12345'), { kind: 'show', target: 'abc12345' });
  assert.deepEqual(parseLoopInput('view abc12345'), { kind: 'show', target: 'abc12345' });
  assert.throws(() => parseLoopInput('pause'), LoopInputError);
  assert.throws(() => parseLoopInput('resume'), LoopInputError);
  assert.throws(() => parseLoopInput('show'), LoopInputError);
  assert.deepEqual(parseLoopInput('stop the server'), {
    kind: 'create',
    mode: 'dynamic',
    prompt: 'stop the server',
  });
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

test('self-paced prompts carry a marker and preserve the user task', () => {
  const prompt = renderSelfPacedPrompt('check the deploy');
  assert.ok(prompt.startsWith(SELF_PACED_MARKER));
  assert.ok(prompt.includes(`Continuation policy: ${SELF_PACED_POLICY_VERSION}`));
  assert.match(prompt, /state="working"/);
  assert.match(prompt, /30 through 180/);
  assert.match(prompt, /Do not end the turn while the task still has an actionable next step/);
  assert.equal(extractUserPrompt({ prompt }), 'check the deploy');
  assert.equal(isLoopTask({ title: `${TITLE_PREFIX}check the deploy` }), true);
  assert.equal(isLoopTask({ title: 'unrelated task' }), false);
});
