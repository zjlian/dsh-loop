import test from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../src/context.js';

function textMessage(role, text, extra = {}) {
  return { role, content: [{ type: 'text', text }], ...extra };
}

function toolCallMessage(calls) {
  return {
    role: 'assistant',
    content: calls.map(id => ({ type: 'tool-call', id, name: 'read', arguments: '{}' })),
  };
}

function toolResult(callId) {
  return { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'result' }] };
}

/** Minimal Session over a surface, with the append/replace rules the plugin relies on. */
function makeSession(surface) {
  const events = new Map();
  surface.forEach((message, index) => {
    const type = message.role === 'assistant' ? 'assistant/message'
      : message.role === 'tool' ? 'tool/result'
        : message.role === 'system' ? 'system/message' : 'user/message';
    const data = type === 'assistant/message'
      ? { turn: 1, step: 1, message, stream: [] }
      : type === 'tool/result' ? { turn: 1, step: 1, message } : message;
    events.set(index + 1, { type, seq: index + 1, data });
  });
  const appended = [];
  const session = {
    id: 'session-prestep',
    header: { cwd: 'C:/workspace' },
    surface: { nodes: surface.map((_, index) => index + 1), replaceGeneration: 0 },
    async readEvents() {
      return [...events.values()].sort((left, right) => left.seq - right.seq);
    },
    deriveEventMessage(event) {
      return event.type === 'assistant/message' ? event.data.message : null;
    },
    requestHeader() {
      return undefined;
    },
    append(type, data, options) {
      const seq = Math.max(0, ...events.keys()) + 1;
      const event = { type, seq, data, ...options };
      events.set(seq, event);
      appended.push(event);
      if (options?.surfaceOp?.op === 'replace') {
        const current = session.surface.nodes;
        const start = current.indexOf(options.surfaceOp.startSeq);
        const end = current.indexOf(options.surfaceOp.endSeq);
        if (start < 0 || end < start) throw new Error('surface replace must name two current nodes in order');
        const shadowed = current.slice(start, end + 1);
        const missing = shadowed.filter(node => !(options.sourceEventSeqs ?? []).includes(node));
        if (missing.length > 0) throw new Error(`surface replace missed shadowed nodes: ${missing.join(', ')}`);
        session.surface = {
          nodes: [...current.slice(0, start), seq, ...current.slice(end + 1)],
          replaceGeneration: session.surface.replaceGeneration + 1,
        };
      }
      return event;
    },
  };
  return { session, appended, events };
}

/** Host Context double exposing only what dsh-loop/context reads. */
function createHarness({ settings, totalTokens = 95_000, compaction } = {}) {
  const rows = new Map(settings === undefined ? [] : [['session-prestep', settings]]);
  const listeners = new Map();
  const warnings = [];
  const cleanups = [];
  const routes = [];
  const ctx = {
    logger: { warn: message => warnings.push(String(message)) },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return () => { set.delete(listener); };
    },
    inject(deps, callback) {
      if (deps.includes('webServer')) {
        callback({
          effect: fn => fn(),
          webServer: {
            register(route) {
              routes.push(route);
              return () => {};
            },
          },
        });
      }
      return { async dispose() {} };
    },
    commands: { register: () => () => {} },
    get(name) {
      if (name === 'agentPresets') {
        return { serviceFor: (agent, serviceName) => (serviceName === 'compaction' ? compaction : undefined) };
      }
      if (name === 'compaction') return undefined;
      return undefined;
    },
    storageDomain: {
      async open() {
        return {
          table: () => ({
            get: key => rows.get(key),
            put: async (key, value) => { rows.set(key, value); },
            delete: async key => { rows.delete(key); },
          }),
          async close() {},
        };
      },
    },
    tokenMeter: {
      measure: () => ({ totalTokens }),
      contextPressure: () => ({ pressureTokens: totalTokens }),
    },
  };
  apply(ctx);
  return {
    ctx,
    rows,
    warnings,
    routes,
    preStep: [...listeners.get('agent/pre-step')][0],
    async dispose() {
      for (const cleanup of cleanups.splice(0)) await cleanup();
    },
  };
}

async function runPreStep(harness, agent, { turn = 2, step = 1 } = {}) {
  const next = async () => ({ kind: 'enter', messages: [] });
  return await harness.preStep({
    agent,
    turn,
    step,
    signal: new AbortController().signal,
    modelSelection: { provider: 'p1', model: 'm1' },
  }, next);
}

test('pre-step reset replaces every conversation run but keeps system prompt updates', async () => {
  const { session, appended } = makeSession([
    textMessage('system', 'head'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
    textMessage('system', 'plan mode reminder'),
    textMessage('user', 'second'),
    textMessage('assistant', 'reply 2'),
  ]);
  const harness = createHarness({ settings: { reset: true } });
  try {
    assert.deepEqual(await runPreStep(harness, { session }), { kind: 'enter', messages: [] });
    assert.equal(appended.length, 2);
    assert.equal(appended.every(event => event.type === 'developer/message'), true);
    assert.deepEqual(session.surface.nodes, [1, appended[0].seq, 4, appended[1].seq]);
    assert.equal(session.surface.replaceGeneration, 2);
    assert.equal(harness.warnings.length, 0);

    // A retry of the same step observes only invisible replacements and writes nothing.
    assert.deepEqual(await runPreStep(harness, { session }), { kind: 'enter', messages: [] });
    assert.equal(appended.length, 2);
  } finally {
    await harness.dispose();
  }
});

test('pre-step budget compaction resolves the preset compactor and keeps unread tool results', async () => {
  const { session } = makeSession([
    textMessage('system', 'head'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
    textMessage('user', 'second'),
    toolCallMessage(['c1']),
    toolResult('c1'),
  ]);
  const calls = [];
  const compaction = {
    async compactRegion(start, end, agent, signal) {
      calls.push({ start, end, agent, signal });
      return { ok: true };
    },
  };
  const harness = createHarness({ settings: { budgetTokens: 100_000 }, totalTokens: 95_000, compaction });
  try {
    assert.deepEqual(await runPreStep(harness, { session }), { kind: 'enter', messages: [] });
    assert.equal(calls.length, 1);
    // The user input is answered by the unread tool call; the call and its
    // result stay out of the compacted range.
    assert.equal(calls[0].start, 2);
    assert.equal(calls[0].end, 4);
    assert.equal(calls[0].signal instanceof AbortSignal, true);
  } finally {
    await harness.dispose();
  }
});

test('pre-step budget compaction does nothing below the trigger or without a compactor', async () => {
  const { session } = makeSession([
    textMessage('system', 'head'),
    textMessage('user', 'first'),
    textMessage('assistant', 'reply'),
  ]);
  const calls = [];
  const compaction = { async compactRegion() { calls.push('called'); return {}; } };

  const below = createHarness({ settings: { budgetTokens: 100_000 }, totalTokens: 80_000, compaction });
  try {
    assert.deepEqual(await runPreStep(below, { session }), { kind: 'enter', messages: [] });
    assert.equal(calls.length, 0);
  } finally {
    await below.dispose();
  }

  const missing = createHarness({ settings: { budgetTokens: 100_000 }, totalTokens: 95_000 });
  try {
    assert.deepEqual(await runPreStep(missing, { session }), { kind: 'enter', messages: [] });
    assert.equal(missing.warnings.length, 0);
  } finally {
    await missing.dispose();
  }
});
