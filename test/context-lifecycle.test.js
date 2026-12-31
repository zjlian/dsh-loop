import test from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../src/context.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * Host Context double with the two optional services `dsh-loop/context` uses.
 * The route fiber is deliberately not callable, matching Cordis's `ctx.inject`
 * result (a Fiber, whose cleanup is `dispose()`), so calling it as a disposer
 * would throw and is caught by the disposal tests below.
 */
function createHarness({ open, stale } = {}) {
  const events = [];
  const tables = new Map();
  const routes = [];
  const listeners = new Map();
  let openCalls = 0;
  let routeDisposed = false;

  const table = {
    get: key => tables.get(key),
    put: async (key, value) => { tables.set(key, value); },
    delete: async key => { tables.delete(key); },
  };

  const routeFiber = {
    async dispose() {
      events.push('route-dispose');
      routeDisposed = true;
    },
  };

  const storageDomain = {
    async open() {
      openCalls += 1;
      events.push(`open:${openCalls}`);
      return await open(openCalls);
    },
    get: name => (name === 'dsh_loop' ? stale : undefined),
  };

  const cleanups = [];
  const ctx = {
    storageDomain,
    logger: { warn: message => events.push(`warn:${message}`) },
    get: () => undefined,
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    inject(deps, callback) {
      events.push(`inject:${deps.join(',')}`);
      callback({
        effect: fn => fn(),
        webServer: {
          register(route) {
            routes.push(route);
            events.push('route-register');
            return () => { events.push('route-unregister'); };
          },
        },
      });
      return routeFiber;
    },
    commands: {
      register(definition) {
        events.push(`command:${definition.name}`);
        return () => {};
      },
    },
    on(event, listener) {
      events.push(`on:${event}`);
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return () => { set.delete(listener); };
    },
  };

  return {
    ctx,
    events,
    tables,
    routes,
    listeners,
    cleanups,
    openCalls: () => openCalls,
    routeDisposed: () => routeDisposed,
  };
}

/** Invoke the registered owner route with a minimal request/response pair. */
async function callRoute(route, { method = 'GET', url = '/__dsh_loop/context?sessionId=session-1', body, peer } = {}) {
  const headers = new Map();
  const res = {
    headersSent: false,
    statusCode: 0,
    payload: '',
    setHeader(name, value) { headers.set(name.toLowerCase(), value); },
    end(chunk) { this.payload += chunk ?? ''; this.headersSent = true; },
  };
  const req = {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body);
    },
  };
  await route.handler(req, res, peer ?? { principal: { kind: 'owner' } });
  return res;
}

test('unload waits for the route fiber to dispose and the storage domain to close', async () => {
  const gate = deferred();
  const events = [];
  const harness = createHarness({
    open: async () => ({
      table: () => ({ get: () => undefined }),
      async close() {
        events.push('close-start');
        await gate.promise;
        events.push('close-end');
      },
    }),
  });
  apply(harness.ctx);
  const cleanup = harness.cleanups.at(-1);
  assert.equal(typeof cleanup, 'function');

  const disposal = cleanup();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.routeDisposed(), true);
  assert.deepEqual(events, ['close-start']);
  let settled = false;
  disposal.then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(settled, false, 'unload must not settle while domain.close() is pending');

  gate.resolve();
  await disposal;
  assert.equal(settled, true);
  assert.deepEqual(events, ['close-start', 'close-end']);
});

test('a stale already-open domain is closed and reopened instead of leaving the component at 503', async () => {
  let staleClosed = false;
  const freshTable = new Map([['session-1', { budgetTokens: 200_000 }]]);
  const harness = createHarness({
    stale: {
      async close() { staleClosed = true; },
    },
    open: async call => {
      if (call === 1) {
        throw Object.assign(new Error("domain 'dsh_loop' is already open"), { code: 'already-open' });
      }
      return {
        table: () => ({
          get: key => freshTable.get(key),
          put: async (key, value) => { freshTable.set(key, value); },
          delete: async key => { freshTable.delete(key); },
        }),
        async close() {},
      };
    },
  });
  apply(harness.ctx);
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(staleClosed, true);
  assert.equal(harness.openCalls(), 2);
  assert.equal(harness.routes.length, 1);

  const response = await callRoute(harness.routes[0]);
  assert.equal(response.statusCode, 200);
  const view = JSON.parse(response.payload);
  assert.equal(view.budgetTokens, 200_000);
  // No stored `reset` is the default, and the view must say false.
  assert.equal(view.reset, false);

  await harness.cleanups.at(-1)();
  assert.equal(harness.routeDisposed(), true);
});

test('the route reports a required owner and read settings through to the view', async () => {
  const harness = createHarness({
    open: async () => ({
      table: () => new Map([['session-1', { reset: true }]]),
      async close() {},
    }),
  });
  apply(harness.ctx);
  await new Promise(resolve => setTimeout(resolve, 10));

  const anonymous = await callRoute(harness.routes[0], { peer: {} });
  assert.equal(anonymous.statusCode, 403);

  const owner = await callRoute(harness.routes[0]);
  assert.equal(owner.statusCode, 200);
  assert.equal(JSON.parse(owner.payload).reset, true);

  await harness.cleanups.at(-1)();
});

test('the write route requires a JSON content type', async () => {
  const harness = createHarness({
    open: async () => ({
      table: () => new Map(),
      async close() {},
    }),
  });
  apply(harness.ctx);
  await new Promise(resolve => setTimeout(resolve, 10));

  const response = await callRoute(harness.routes[0], {
    method: 'POST',
    url: '/__dsh_loop/context',
    body: JSON.stringify({ sessionId: 'session-1', budgetTokens: 100_000 }),
  });
  assert.equal(response.statusCode, 415);
  assert.match(JSON.parse(response.payload).error.message, /Content-Type must be application\/json/);
  await harness.cleanups.at(-1)();
});

test('permanent session deletion removes its stored context settings', async () => {
  const rows = new Map([
    ['session-1', { budgetTokens: 100_000 }],
    ['session-2', { reset: true }],
  ]);
  const harness = createHarness({
    open: async () => ({
      table: () => ({
        get: key => rows.get(key),
        put: async (key, value) => { rows.set(key, value); },
        delete: async key => { rows.delete(key); },
      }),
      async close() {},
    }),
  });
  apply(harness.ctx);
  await new Promise(resolve => setTimeout(resolve, 10));

  const listeners = harness.listeners.get('workspace/session-deleted');
  assert.equal(listeners?.size, 1);
  await [...listeners][0]({ sessionIds: ['session-1', 'already-gone'] });
  assert.equal(rows.has('session-1'), false);
  assert.equal(rows.has('session-2'), true, 'other sessions keep their settings');

  await harness.cleanups.at(-1)();
  assert.equal(listeners.size, 0);
});
