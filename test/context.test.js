import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUDGET_STEPS,
  applyContextChange,
  budgetLabel,
  budgetTriggerTokens,
  contextSettingsEqual,
  parseBudget,
  parseToggle,
} from '../src/context-policy.js';
import { readSurfaceEvents, selectAnsweredSpan, selectResetSpan, selectResetSpans } from '../src/context-surface.js';
import {
  RESET_SOURCE_KIND,
  appendResetMarkers,
  compactToBudget,
  measureBudgetUsage,
  parseContextCommand,
  resolveCompaction,
  resolveRequestHeader,
  settingsView,
} from '../src/context.js';

function seqOf(events) {
  return events.map((_, index) => index + 1);
}

function textMessage(role, text, extra = {}) {
  return { role, content: [{ type: 'text', text }], ...extra };
}

function toolCallMessage(calls) {
  return {
    role: 'assistant',
    content: calls.map((id, index) => ({ type: 'tool-call', id, name: 'read', arguments: '{}' })),
  };
}

function toolResult(callId) {
  return { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'result' }] };
}

/** A Session double whose surface is the given message list by position. */
function makeSession(surface, { replaceGeneration = 0, assistantDerivable = () => true } = {}) {
  const seqs = seqOf(surface);
  const bySeq = new Map();
  surface.forEach((message, index) => {
    const type = message.role === 'assistant' ? 'assistant/message'
      : message.role === 'tool' ? 'tool/result'
        : message.role === 'system' ? 'system/message' : 'user/message';
    // Surface events carry the message fields at `data` top level, as the real
    // Session does for user/system/assistant messages and tool results.
    const data = type === 'assistant/message'
      ? { turn: 1, step: 1, message, stream: [] }
      : type === 'tool/result' ? { turn: 1, step: 1, message } : message;
    bySeq.set(index + 1, { type, seq: index + 1, data });
  });
  const appended = [];
  const session = {
    surface: { nodes: seqs, replaceGeneration },
    eventAt: seq => bySeq.get(seq),
    readEvents: async () => [...bySeq.values()].sort((left, right) => left.seq - right.seq),
    deriveEventMessage: event => {
      if (event.type !== 'assistant/message') return null;
      return assistantDerivable(event) ? event.data.message : null;
    },
    append(type, data, options) {
      const seq = seqs.length + appended.length + 1;
      const event = {
        type,
        seq,
        data,
        ...(options?.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }),
        ...(options?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }),
      };
      const shadowed = [];
      if (options?.surfaceOp?.op === 'replace') {
        // Mirrors the real Session: every shadowed surface node must be named.
        const current = session.surface.nodes;
        const start = current.indexOf(options.surfaceOp.startSeq);
        const end = current.indexOf(options.surfaceOp.endSeq);
        if (start < 0 || end < start) throw new Error('surface replace must name two current surface nodes in order');
        shadowed.push(...current.slice(start, end + 1));
        const named = options.sourceEventSeqs ?? [];
        const missing = shadowed.filter(node => !named.includes(node));
        if (missing.length > 0) {
          throw new Error(`surface replace: sourceEventSeqs must include every shadowed surface node; missing ${missing.join(', ')}`);
        }
      }
      appended.push({ type, data, options, seq });
      bySeq.set(seq, event);
      if (options?.surfaceOp?.op === 'replace') {
        const current = session.surface.nodes;
        const start = current.indexOf(options.surfaceOp.startSeq);
        const end = current.indexOf(options.surfaceOp.endSeq);
        const kept = current.slice(0, start);
        session.surface = {
          nodes: [...kept, seq, ...current.slice(end + 1)],
          replaceGeneration: session.surface.replaceGeneration + 1,
        };
      }
      return event;
    },
  };
  return { session, appended };
}

test('budget steps are the ten expected sizes and labels', () => {
  assert.equal(BUDGET_STEPS.length, 10);
  assert.equal(BUDGET_STEPS[0], 100_000);
  assert.equal(BUDGET_STEPS[9], 1_000_000);
  assert.equal(budgetLabel(300_000), '300K');
  assert.equal(budgetLabel(1_000_000), '1M');
  assert.equal(budgetLabel(1_500_000), '1.5M');
});

test('parseBudget accepts step spellings, raw token counts, and clear words', () => {
  assert.equal(parseBudget('300K'), 300_000);
  assert.equal(parseBudget('300k'), 300_000);
  assert.equal(parseBudget('1M'), 1_000_000);
  assert.equal(parseBudget('1m'), 1_000_000);
  assert.equal(parseBudget('300000'), 300_000);
  assert.equal(parseBudget('off'), null);
  assert.equal(parseBudget(''), null);
  assert.throws(() => parseBudget('abc'), /Budget must look like/);
  assert.throws(() => parseBudget('0'), /positive whole number/);
});

test('parseToggle accepts the documented on and off spellings only', () => {
  assert.equal(parseToggle('on'), true);
  assert.equal(parseToggle('true'), true);
  assert.equal(parseToggle('OFF'), false);
  assert.equal(parseToggle('no'), false);
  assert.throws(() => parseToggle('maybe'), /on or off/);
});

test('applyContextChange merges partial changes and null clears a field', () => {
  assert.deepEqual(applyContextChange(undefined, { budgetTokens: 300_000 }), { budgetTokens: 300_000 });
  assert.deepEqual(applyContextChange({ budgetTokens: 300_000 }, { reset: true }), { budgetTokens: 300_000, reset: true });
  assert.deepEqual(applyContextChange({ budgetTokens: 300_000, reset: true }, { budgetTokens: null }), { reset: true });
  assert.equal(applyContextChange({ reset: true }, { reset: null }), undefined);
  // `reset: false` is the default and never needs a stored row.
  assert.equal(applyContextChange(undefined, { reset: false }), undefined);
  assert.deepEqual(applyContextChange({ reset: true, budgetTokens: 1 }, { reset: false }), { budgetTokens: 1 });
});

test('contextSettingsEqual and budgetTriggerTokens follow the 90% rule', () => {
  assert.equal(contextSettingsEqual({ budgetTokens: 1 }, { budgetTokens: 1 }), true);
  assert.equal(contextSettingsEqual({ budgetTokens: 1 }, { budgetTokens: 2 }), false);
  assert.equal(budgetTriggerTokens(undefined), undefined);
  assert.equal(budgetTriggerTokens({ reset: true }), undefined);
  assert.equal(budgetTriggerTokens({ budgetTokens: 100_000 }), 90_000);
  assert.equal(budgetTriggerTokens({ budgetTokens: 1_000_000 }), 900_000);
});

test('parseContextCommand covers show, help, set, clear, and the json flag', () => {
  assert.deepEqual(parseContextCommand(''), { kind: 'show', json: false });
  assert.deepEqual(parseContextCommand('--json'), { kind: 'show', json: true });
  assert.equal(parseContextCommand('help').kind, 'help');
  assert.deepEqual(parseContextCommand('budget 300K'), { kind: 'set', json: false, change: { budgetTokens: 300_000 } });
  assert.deepEqual(parseContextCommand('budget off'), { kind: 'set', json: false, change: { budgetTokens: null } });
  assert.throws(() => parseContextCommand('budget'), /Budget value is required/);
  assert.deepEqual(parseContextCommand('reset on'), { kind: 'set', json: false, change: { reset: true } });
  assert.deepEqual(parseContextCommand('off'), { kind: 'set', json: false, change: { budgetTokens: null, reset: null } });
  assert.throws(() => parseContextCommand('bogus'), /Usage/);
});

test('settingsView reports model default and trigger tokens for the UI', () => {
  assert.deepEqual(settingsView(undefined, 1_000_000), {
    budgetTokens: null, budgetLabel: null, triggerTokens: null, reset: false, contextWindow: 1_000_000,
  });
  const view = settingsView({ budgetTokens: 200_000, reset: true }, null);
  assert.equal(view.budgetLabel, '200K');
  assert.equal(view.triggerTokens, 180_000);
  assert.equal(view.reset, true);
});

test('compactToBudget gates on the projected next-request cost, not only the last provider sample', async () => {
  const { session } = makeSession([
    textMessage('system', 'prompt'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
  ]);
  const agent = { session };
  const signal = new AbortController().signal;
  let call;
  const compaction = {
    async compactRegion(start, end, passedAgent, passedSignal) {
      call = { start, end, passedAgent, passedSignal };
      return { ok: true };
    },
  };
  let measured = false;
  const ctx = {
    tokenMeter: {
      contextPressure: () => ({ pressureTokens: 50_000, contextWindow: 1_000_000 }),
      measure: () => {
        measured = true;
        return { totalTokens: 95_000, surfaceTokens: 90_000 };
      },
    },
  };
  const result = await compactToBudget(ctx, agent, { budgetTokens: 100_000 }, signal, compaction);
  assert.equal(measured, true);
  assert.deepEqual(call, { start: 2, end: 3, passedAgent: agent, passedSignal: signal });
  assert.deepEqual(result, { ok: true });
});

test('compactToBudget leaves a session alone while the projected next request stays below the trigger', async () => {
  const { session } = makeSession([
    textMessage('system', 'prompt'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
  ]);
  let called = false;
  const ctx = {
    tokenMeter: {
      contextPressure: () => ({ pressureTokens: 50_000, contextWindow: 1_000_000 }),
      measure: () => ({ totalTokens: 89_999 }),
    },
  };
  const result = await compactToBudget(
    ctx,
    { session },
    { budgetTokens: 100_000 },
    undefined,
    { async compactRegion() { called = true; } },
  );
  assert.equal(result, null);
  assert.equal(called, false);
});

test('resolveCompaction reads the agent preset service before falling back to the root', () => {
  const presetService = { compactRegion() {} };
  const rootService = { compactRegion() {} };
  const agent = {};
  const ctx = {
    get(name) {
      if (name === 'agentPresets') {
        return {
          serviceFor(passedAgent, serviceName) {
            return serviceName === 'compaction' && passedAgent === agent ? presetService : undefined;
          },
        };
      }
      if (name === 'compaction') return rootService;
      return undefined;
    },
  };
  assert.equal(resolveCompaction(ctx, agent), presetService);
  const fallback = {
    get(name) { return name === 'compaction' ? rootService : undefined; },
  };
  assert.equal(resolveCompaction(fallback, agent), rootService);
});

test('resolveRequestHeader prices a model switch with the captured selection', () => {
  const previous = {
    config: { provider: 'p1', model: 'm1', maxTokens: 100, reasoningEffort: 'high' },
    adapterDefaults: { maxTokens: true },
  };
  const session = { requestHeader: () => previous };
  const switched = resolveRequestHeader(session, { provider: 'p2', model: 'm2' });
  assert.equal(switched.config.provider, 'p2');
  assert.equal(switched.config.model, 'm2');
  assert.equal('reasoningEffort' in switched.config, false);
  assert.equal('maxTokens' in switched.config, false);
  assert.equal('adapterDefaults' in switched, false);
  // Keeping the same route leaves the session's durable header untouched.
  assert.equal(resolveRequestHeader(session, { provider: 'p1', model: 'm1', reasoningEffort: 'low' }), previous);
  assert.equal(resolveRequestHeader(session, undefined), previous);
});

test('measureBudgetUsage prefers the projected request cost and falls back to provider pressure', () => {
  let headerSeen;
  const projected = {
    tokenMeter: {
      measure: (_session, header) => { headerSeen = header; return { totalTokens: 95_000 }; },
      contextPressure: () => { throw new Error('should not be needed'); },
    },
  };
  assert.equal(measureBudgetUsage(projected, { session: {} }, 'proposed'), 95_000);
  assert.equal(headerSeen, 'proposed');

  const fallback = {
    tokenMeter: {
      measure: () => { throw new Error('measure unavailable'); },
      contextPressure: () => ({ pressureTokens: 70_000 }),
    },
  };
  assert.equal(measureBudgetUsage(fallback, { session: {} }), 70_000);

  const unavailable = {
    tokenMeter: {
      measure: () => { throw new Error('measure unavailable'); },
      contextPressure: () => { throw new Error('pressure unavailable'); },
    },
  };
  assert.equal(measureBudgetUsage(unavailable, { session: {} }), undefined);
});

test('selectResetSpan covers everything after the system head', () => {
  const surface = [
    textMessage('system', 'prompt'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
    textMessage('user', 'second'),
    textMessage('assistant', 'reply 2'),
  ];
  const { session } = makeSession(surface);
  assert.deepEqual(selectResetSpan(session), {
    start: 1, end: 4, startSeq: 2, endSeq: 5, shadowedSeqs: [2, 3, 4, 5],
  });
});

test('selectResetSpan keeps the system head and refuses an open tool call', () => {
  const closed = [
    textMessage('system', 'prompt'),
    toolCallMessage(['c1']),
    toolResult('c1'),
    textMessage('assistant', 'done'),
  ];
  assert.deepEqual(selectResetSpan(makeSession(closed).session), {
    start: 1, end: 3, startSeq: 2, endSeq: 4, shadowedSeqs: [2, 3, 4],
  });

  const open = [
    textMessage('system', 'prompt'),
    toolCallMessage(['c1', 'c2']),
    toolResult('c1'),
  ];
  assert.equal(selectResetSpan(makeSession(open).session), null);
});

test('selectResetSpan returns null when only the system head or nothing is on the surface', () => {
  assert.equal(selectResetSpan(makeSession([textMessage('system', 'prompt')]).session), null);
  assert.equal(selectResetSpan(makeSession([]).session), null);
});

test('selectAnsweredSpan stops before unread input and checkpoints', () => {
  const surface = [
    textMessage('system', 'prompt'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
    textMessage('user', 'second'),
  ];
  assert.deepEqual(selectAnsweredSpan(makeSession(surface).session), { start: 1, end: 2, startSeq: 2, endSeq: 3 });
});

test('selectAnsweredSpan keeps unread tool results and the assistant that called them', () => {
  const surface = [
    textMessage('system', 'prompt'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
    textMessage('user', 'second'),
    toolCallMessage(['c1']),
    toolResult('c1'),
  ];
  // The user input is answered by the calling assistant message; the unread
  // assistant call and its tool results stay behind the range.
  assert.deepEqual(selectAnsweredSpan(makeSession(surface).session), { start: 1, end: 3, startSeq: 2, endSeq: 4 });
});

test('selectAnsweredSpan never ends at a compaction checkpoint, including before an unread step', () => {
  const trailing = [
    textMessage('system', 'prompt'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
    textMessage('user', 'summary', { source: { kind: 'compaction' } }),
  ];
  assert.deepEqual(selectAnsweredSpan(makeSession(trailing).session), { start: 1, end: 2, startSeq: 2, endSeq: 3 });

  const beforeUnread = [
    textMessage('system', 'prompt'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
    textMessage('user', 'summary', { source: { kind: 'compaction' } }),
    toolCallMessage(['c1']),
    toolResult('c1'),
  ];
  assert.deepEqual(selectAnsweredSpan(makeSession(beforeUnread).session), { start: 1, end: 2, startSeq: 2, endSeq: 3 });
});

test('selectAnsweredSpan refuses to cut between a tool call and its result', () => {
  const surface = [
    textMessage('system', 'prompt'),
    textMessage('user', 'first'),
    toolCallMessage(['c1', 'c2']),
    toolResult('c1'),
  ];
  assert.equal(selectAnsweredSpan(makeSession(surface).session), null);
});

test('appendResetMarkers replaces the previous turn with an empty developer node invisible to the model', () => {
  const surface = [
    textMessage('system', 'prompt'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
  ];
  const { session, appended } = makeSession(surface);
  const markers = appendResetMarkers(session, { turn: 2, step: 1 });
  assert.equal(markers.length, 1);
  const [marker] = markers;
  assert.equal(marker.startSeq, 2);
  assert.equal(marker.endSeq, 3);
  assert.deepEqual(marker.shadowedSeqs, [2, 3]);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].type, 'developer/message');
  assert.equal(appended[0].data.turn, 2);
  assert.equal(appended[0].data.step, 1);
  // DSH derives no model message from an empty developer node; the model sees
  // the new turn in place of the old one, with no reset notice.
  assert.equal(appended[0].data.message.role, 'developer');
  assert.deepEqual(appended[0].data.message.content, []);
  assert.equal(appended[0].data.message.source.kind, RESET_SOURCE_KIND);
  assert.match(appended[0].data.message.id, /^[0-9a-f-]{36}$/);
  // A surface replacement must name every shadowed node, as DSH's Session validates.
  assert.deepEqual(appended[0].options, {
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 },
    sourceEventSeqs: [2, 3],
  });
  assert.deepEqual(session.surface.nodes, [1, 4]);
  assert.equal(session.surface.replaceGeneration, 1);
  assert.equal(selectResetSpan(session), null);
  assert.deepEqual(selectResetSpans(session), []);
});

test('appendResetMarkers writes nothing when there is nothing to reset', () => {
  const { session, appended } = makeSession([textMessage('system', 'prompt')]);
  assert.deepEqual(appendResetMarkers(session, { turn: 1, step: 1 }), []);
  assert.equal(appended.length, 0);
});

test('a second reset does not replace the reset marker with another copy', () => {
  const { session, appended } = makeSession([
    textMessage('system', 'prompt'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
  ]);
  appendResetMarkers(session, { turn: 2, step: 1 });
  assert.deepEqual(selectResetSpans(session), []);
  assert.deepEqual(appendResetMarkers(session, { turn: 3, step: 1 }), []);
  assert.equal(appended.length, 1);
});

test('reset preserves system updates and replaces each surrounding conversation run', () => {
  const surface = [
    textMessage('system', 'head'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
    textMessage('system', 'plan mode reminder'),
    textMessage('user', 'second'),
    textMessage('assistant', 'reply 2'),
  ];
  const { session, appended } = makeSession(surface);
  assert.deepEqual(
    selectResetSpans(session).map(span => [span.startSeq, span.endSeq, span.shadowedSeqs]),
    [[2, 3, [2, 3]], [5, 6, [5, 6]]],
  );
  const markers = appendResetMarkers(session, { turn: 3, step: 1 });
  assert.equal(markers.length, 2);
  assert.equal(appended.length, 2);
  // Both system nodes survive in place; each conversation gap gets an empty
  // developer replacement that derives no model message.
  assert.deepEqual(session.surface.nodes, [1, markers[0].seq, 4, markers[1].seq]);
  assert.equal(session.surface.replaceGeneration, 2);
  assert.equal(session.eventAt(4).type, 'system/message');
  assert.equal(session.eventAt(markers[0].seq).data.message.content.length, 0);
  assert.deepEqual(selectResetSpans(session), []);
  assert.deepEqual(appendResetMarkers(session, { turn: 4, step: 1 }), []);
});

test('surface selection and reset can run from the async readEvents snapshot', async () => {
  const { session, appended } = makeSession([
    textMessage('system', 'prompt'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
  ]);
  const events = await readSurfaceEvents(session);
  assert.equal(events.size, 3);
  // Prove the selectors use the supplied snapshot rather than the deprecated
  // synchronous session.eventAt().
  session.eventAt = () => { throw new Error('sync eventAt must not be used'); };
  assert.deepEqual(selectResetSpans(session, events).map(span => span.shadowedSeqs), [[2, 3]]);
  assert.deepEqual(selectAnsweredSpan(session, events), { start: 1, end: 2, startSeq: 2, endSeq: 3 });
  const markers = appendResetMarkers(session, { turn: 2, step: 1 }, events);
  assert.equal(markers.length, 1);
  assert.equal(appended.length, 1);
});

test('reset leaves a run split by a system update untouched rather than breaking tool pairing', () => {
  const surface = [
    textMessage('system', 'head'),
    toolCallMessage(['c1']),
    textMessage('system', 'policy update'),
    toolResult('c1'),
  ];
  const { session } = makeSession(surface);
  assert.deepEqual(selectResetSpans(session), []);
  assert.deepEqual(appendResetMarkers(session, { turn: 2, step: 1 }), []);
});

test('a legacy visible reset marker is replaced by the invisible replacement', () => {
  const afterReset = [
    textMessage('system', 'prompt'),
    textMessage('user', '[dsh-loop] reset', { source: { kind: RESET_SOURCE_KIND } }),
  ];
  const { session, appended } = makeSession(afterReset);
  assert.equal(selectResetSpans(session).length, 1);
  const [marker] = appendResetMarkers(session, { turn: 2, step: 1 });
  assert.equal(marker.startSeq, 2);
  assert.equal(appended[0].type, 'developer/message');
  assert.deepEqual(appended[0].data.message.content, []);
  assert.deepEqual(selectResetSpans(session), []);
});
