/**
 * The `dsh-loop/context` component: a per-session context budget and reset
 * policy that apply to any session, loop-driven or not.
 *
 * Settings are plugin-owned rows in a `storageDomain` table keyed by Session
 * id, the sanctioned home for plugin state that is not a Session fact; nothing
 * is appended to the Session log except the surface replacement a reset
 * performs. An `agent/pre-step` listener enforces them: the budget triggers
 * DSH's own summarizing compaction once the projected next-request occupancy
 * reaches 90% of it, and the reset policy hides the previous turn before a
 * new one opens at zero cost.
 *
 * Two write surfaces reach the same store: the `/context` command for the
 * composer and the model, and two owner-only HTTP routes for the browser
 * controls, the channel dsh-tailnet uses for its own settings. The routes are
 * registered only when the composition mounts a `webServer`.
 *
 * @module dsh-loop/context
 */

import { randomUUID } from 'node:crypto';

import {
  CONTEXT_HELP_TEXT,
  RESET_SOURCE_KIND,
  budgetLabel,
  budgetTriggerTokens,
  contextSettingsEqual,
  applyContextChange,
  normalizeContextSettings,
  parseBudget,
  parseToggle,
} from './context-policy.js';
import { readSurfaceEvents, selectAnsweredSpan, selectResetSpans } from './context-surface.js';
import { errorText, failure, isRecord, success } from './util.js';

export const name = 'dsh-loop/context';
export const inject = ['commands', 'storageDomain', 'tokenMeter'];

/** Storage domain holding one row per Session that carries explicit settings.
 * Names follow the storage unit rule `/^[a-z][a-z0-9_]*$/`: no hyphens. */
export const CONTEXT_DOMAIN_NAME = 'dsh_loop';
const SETTINGS_TABLE = 'context';

/** HTTP routes the browser controls use; owner-only, same policy as dsh-tailnet. */
export const ROUTES = Object.freeze({
  read: '/__dsh_loop/context',
  write: '/__dsh_loop/context',
});

const CONTEXT_COMMAND_DESCRIPTION = 'Set this session\'s context budget or per-turn reset policy (DSH extension)';
const CONTEXT_COMMAND_HINT = 'budget <100K..1M|N|off> | reset <on|off> | --json';

const MAX_BODY_BYTES = 64 * 1024;
/** Consecutive unhelpful budget compactions before pausing for that route. */
const MAX_BUDGET_FAILURES = 2;

/** Normalize one stored settings row, or report why it is not one. */
function parseSettingsRow(value) {
  if (!isRecord(value)) throw new Error('context settings must be an object');
  return normalizeContextSettings(value) ?? {};
}

/**
 * The `dsh_loop` storage domain: one `context` table keyed by Session id.
 * The domain facility only needs a `parse` on each table's value schema, so
 * this stays free of any schema-library dependency.
 */
export const loopDomain = Object.freeze({
  name: CONTEXT_DOMAIN_NAME,
  version: 1,
  tables: {
    [SETTINGS_TABLE]: { valueSchema: { parse: parseSettingsRow } },
  },
});

/** Parse `/context` input into one mutation, a read, or help. */
export function parseContextCommand(rawInput) {
  const tokens = String(rawInput ?? '').trim().split(/\s+/).filter(token => token.length > 0);
  let json = false;
  const args = tokens.filter(token => {
    if (token === '--json') { json = true; return false; }
    return true;
  });
  if (args.length === 0) return { kind: 'show', json };
  const [head, ...rest] = args;
  const value = rest.join(' ').trim();
  switch (head.toLowerCase()) {
    case 'help':
    case '--help':
    case '-h':
    case '?':
      return { kind: 'help', json };
    case 'budget':
      if (value.length === 0) {
        throw new Error('Budget value is required; use /context budget off to clear the budget.');
      }
      return { kind: 'set', json, change: { budgetTokens: parseBudget(value) } };
    case 'reset':
      return { kind: 'set', json, change: { reset: parseToggle(value) } };
    case 'off':
    case 'clear':
    case 'default':
      return { kind: 'set', json, change: { budgetTokens: null, reset: null } };
    default:
      throw new Error(`Usage: /context ${CONTEXT_COMMAND_HINT}. Use /context help for details.`);
  }
}

/** Plain settings value a UI or a command reads. */
export function settingsView(settings, contextWindow) {
  return {
    budgetTokens: settings?.budgetTokens ?? null,
    budgetLabel: settings?.budgetTokens === undefined ? null : budgetLabel(settings.budgetTokens),
    triggerTokens: settings?.budgetTokens === undefined ? null : budgetTriggerTokens(settings),
    reset: settings?.reset === true,
    contextWindow: contextWindow ?? null,
  };
}

/** Human-readable description for the `/context` command output. */
export function describeSettings(settings, contextWindow) {
  const view = settingsView(settings, contextWindow);
  const lines = ['Context settings for this session:'];
  lines.push(view.budgetTokens === null
    ? `- Budget: model default${view.contextWindow === null ? '' : ` (${budgetLabel(view.contextWindow)})`}`
    : `- Budget: ${view.budgetLabel} (compacts at ~${budgetLabel(view.triggerTokens)})`);
  lines.push(`- Reset previous turn: ${view.reset ? 'on' : 'off'}`);
  return lines.join('\n');
}

/** Validate one route body into a settings change; `null` fields clear. */
export function parseRouteChange(body) {
  if (!isRecord(body)) throw new Error('body must be a JSON object');
  const change = {};
  if (body.budgetTokens !== undefined) {
    if (body.budgetTokens === null) change.budgetTokens = null;
    else if (Number.isSafeInteger(body.budgetTokens) && body.budgetTokens > 0) change.budgetTokens = body.budgetTokens;
    else throw new Error('budgetTokens must be a positive safe integer or null');
  }
  if (body.reset !== undefined) {
    if (typeof body.reset === 'boolean') change.reset = body.reset;
    else if (body.reset === null) change.reset = null;
    else throw new Error('reset must be a boolean or null');
  }
  if (Object.keys(change).length === 0) throw new Error('body must set budgetTokens or reset');
  return change;
}

/**
 * Replace the previous turn on the model-visible surface with empty developer
 * nodes. `deriveEventMessage` returns null for empty developer content, so the
 * model receives no hint that a reset happened: it simply sees the system
 * prompt and the new turn. A visible checkpoint would make the model aware of
 * the reset and tempt it to search the session log for the missing history,
 * which is exactly what the reset is meant to avoid.
 *
 * System nodes are preserved; when prompt updates split the old content into
 * several balanced runs, each run gets its own invisible marker. The human
 * transcript is append-origin history, so it still shows the previous turn;
 * only the model-visible surface shadows it. A surface replacement must name
 * every node it shadows in `sourceEventSeqs`, the same rule DSH's own
 * compaction checkpoint follows.
 *
 * @param session - session whose model surface is replaced.
 * @param position - current turn and step, required by the developer events.
 * @returns one marker record per replaced span; empty when there is nothing to reset.
 */
export function appendResetMarkers(session, { turn, step }, events) {
  const spans = selectResetSpans(session, events);
  const markers = [];
  for (const span of spans) {
    const message = {
      id: randomUUID(),
      role: 'developer',
      content: [],
      source: { kind: RESET_SOURCE_KIND },
    };
    const event = session.append('developer/message', { turn, step, message }, {
      surfaceOp: { op: 'replace', startSeq: span.startSeq, endSeq: span.endSeq },
      sourceEventSeqs: span.shadowedSeqs,
    });
    markers.push({ seq: event.seq, startSeq: span.startSeq, endSeq: span.endSeq, shadowedSeqs: span.shadowedSeqs });
  }
  return markers;
}

/**
 * Resolve the compactor that belongs to an Agent's isolated preset group.
 * `compaction` is composed inside the preset scope rather than the profile
 * root, so `ctx.get('compaction')` on the plugin context is undefined; the
 * preset registry's `serviceFor` is the supported lookup. A root provider is
 * kept as a fallback for compositions that mount compaction globally.
 */
export function resolveCompaction(ctx, agent) {
  const agentPresets = ctx.get?.('agentPresets');
  return agentPresets?.serviceFor?.(agent, 'compaction') ?? ctx.get?.('compaction');
}

/**
 * The request header a step on the captured selection will use. A switch
 * prices the destination route; with no switch, or no durable route yet, the
 * session's current header is the best available input.
 */
export function resolveRequestHeader(session, modelSelection) {
  const previous = session.requestHeader?.();
  if (previous === undefined) return undefined;
  if (modelSelection === undefined
    || (previous.config?.provider === modelSelection.provider
      && previous.config?.model === modelSelection.model)) {
    return previous;
  }
  if (previous.config?.provider === undefined || previous.config?.model === undefined) return previous;
  // Mirrors DSH's switched-header rule: the previous reasoning effort never
  // carries over, and an adapter-materialized output cap is not pinned.
  const config = { ...previous.config, ...modelSelection };
  if (modelSelection.reasoningEffort === undefined) delete config.reasoningEffort;
  if (previous.adapterDefaults?.maxTokens === true) delete config.maxTokens;
  const header = { ...previous, config };
  delete header.adapterDefaults;
  return header;
}

/**
 * Projected next-request occupancy, with the provider-anchored sample only as
 * a fallback when a full measurement is unavailable.
 */
export function measureBudgetUsage(ctx, agent, header) {
  try {
    const measured = ctx.tokenMeter.measure(agent.session, header);
    if (measured?.totalTokens !== undefined) return measured.totalTokens;
  } catch {
    // Fall back to the provider-anchored sample below.
  }
  try {
    return ctx.tokenMeter.contextPressure(agent.session).pressureTokens;
  } catch {
    return undefined;
  }
}

/** Run the budget-driven compaction over the answered history. */
export async function compactToBudget(ctx, agent, settings, signal, compaction, header, events) {
  const trigger = budgetTriggerTokens(settings);
  if (trigger === undefined || compaction === undefined) return null;
  // The meter's contextPressure helper exposes only the provider-anchored
  // sample. The next request can be larger than that sample by everything the
  // surface gained since it; measure().totalTokens is the projected next-request
  // cost, so the budget gates on that value.
  const usedTokens = measureBudgetUsage(ctx, agent, header);
  if (usedTokens === undefined || usedTokens < trigger) return null;
  const span = selectAnsweredSpan(agent.session, events);
  if (span === null) return null;
  return await compaction.compactRegion(span.startSeq, span.endSeq, agent, signal);
}

function sendJson(res, status, payload) {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.end(JSON.stringify(payload));
}

function sendRouteError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } });
}

/** Read a request body up to `maxBytes`; `null` when it exceeded the cap. */
async function readBoundedBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    if (tooLarge) continue;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > maxBytes) { tooLarge = true; chunks.length = 0; continue; }
    chunks.push(buffer);
  }
  return tooLarge ? null : Buffer.concat(chunks, size).toString('utf8');
}

function isOwner(peer) {
  return peer?.principal?.kind === 'owner';
}

/**
 * Owner-only HTTP routes for the browser controls:
 *   GET  /__dsh_loop/context?sessionId=…  -> settings view
 *   POST /__dsh_loop/context {sessionId, budgetTokens?, reset?} -> settings view
 */
export function registerRoutes(ctx, { read, write, ready, getOpenError }) {
  const handler = async (req, res, peer) => {
    try {
      if (!isOwner(peer)) {
        sendRouteError(res, 403, 'forbidden', 'Owner access required.');
        return;
      }
      const url = new URL(req.url, 'http://dsh.local');
      if (req.method === 'GET' || req.method === 'POST') {
        await ready;
        const openError = getOpenError();
        if (openError !== undefined) {
          sendRouteError(res, 503, 'unavailable', openError.message);
          return;
        }
      }
      if (req.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId');
        if (sessionId === null || sessionId.length === 0) {
          sendRouteError(res, 400, 'bad-request', 'sessionId is required.');
          return;
        }
        sendJson(res, 200, await read(sessionId));
        return;
      }
      if (req.method === 'POST') {
        const contentType = typeof req.headers?.['content-type'] === 'string' ? req.headers['content-type'] : '';
        if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
          sendRouteError(res, 415, 'unsupported-media-type', 'Content-Type must be application/json.');
          return;
        }
        const text = await readBoundedBody(req);
        if (text === null) {
          sendRouteError(res, 413, 'too-large', 'Body exceeds the 64 KiB limit.');
          return;
        }
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          sendRouteError(res, 400, 'bad-request', 'Body must be JSON.');
          return;
        }
        if (!isRecord(body) || typeof body.sessionId !== 'string' || body.sessionId.length === 0) {
          sendRouteError(res, 400, 'bad-request', 'sessionId is required.');
          return;
        }
        let change;
        try {
          change = parseRouteChange(body);
        } catch (error) {
          sendRouteError(res, 400, 'bad-request', errorText(error));
          return;
        }
        sendJson(res, 200, await write(body.sessionId, change));
        return;
      }
      res.setHeader('allow', 'GET, POST');
      sendRouteError(res, 405, 'method-not-allowed', 'Only GET and POST are allowed for this route.');
    } catch (error) {
      sendRouteError(res, 500, 'internal-error', errorText(error));
    }
  };
  // The route lives inside an optional `webServer` inject: the effect resolves
  // when that service appears and unwinds when it leaves.
  return ctx.inject(['webServer'], (scope) => scope.effect(
    () => scope.webServer.register({ kind: 'exact', path: ROUTES.read, auth: 'required', handler }),
    `dsh-loop/context: ${ROUTES.read}`,
  ));
}

/** Register the component on a Host Context. */
export function apply(ctx) {
  ctx.effect(() => {
    let table;
    let openError;
    let domain;
    // A storage failure degrades this component (commands report it, the
    // pre-step policy stays out of the way) instead of failing the profile.
    const ready = (async () => {
      try {
        const openOnce = () => ctx.storageDomain.open(loopDomain);
        try {
          domain = await openOnce();
        } catch (error) {
          // A previous version of this component threw while disposing its
          // routes, so its `close()` never ran and its domain stayed reserved
          // until the Host restarted; every later enable then failed with
          // `already-open`. The name belongs to this plugin alone, and
          // `Domain.close()` is idempotent, so reclaim a stale handle here.
          const alreadyOpen = error !== null && typeof error === 'object'
            && (error.code === 'already-open' || /already open/.test(String(error.message)));
          const stale = alreadyOpen ? ctx.storageDomain.get?.(loopDomain.name) : undefined;
          if (stale === undefined) throw error;
          ctx.logger?.warn?.('dsh-loop/context: closing a settings domain left open by a previous instance');
          await stale.close();
          domain = await openOnce();
        }
        table = domain.table(SETTINGS_TABLE);
        return domain;
      } catch (error) {
        openError = error instanceof Error ? error : new Error(String(error));
        ctx.logger?.warn?.(`dsh-loop/context: settings storage unavailable: ${errorText(error)}`);
        return undefined;
      }
    })();

    const settingsOf = sessionId => table?.get(sessionId) ?? undefined;

    /** Capacity of the model a Session routes to, for the "model default" line; `null` when unknown. */
    const contextWindowOf = async sessionId => {
      const llm = ctx.get('llm');
      if (llm === undefined) return null;
      const session = ctx.get('sessions')?.get(sessionId);
      const agent = ctx.get('agents')?.get(sessionId);
      const header = session?.requestHeader();
      const target = header?.config ?? (agent?.options.provider !== undefined && agent.options.model !== undefined
        ? agent.options
        : undefined);
      if (target === undefined) return null;
      try {
        const info = await llm.resolveModelInfo(target.provider, target.model);
        return info.context?.contextWindow ?? null;
      } catch {
        return null;
      }
    };

    /** One read path for the command and the route. */
    const read = async sessionId => settingsView(settingsOf(sessionId), await contextWindowOf(sessionId));

    /** One write path for the command and the route. */
    const write = async (sessionId, change) => {
      const current = settingsOf(sessionId);
      const next = applyContextChange(current, change);
      if (!contextSettingsEqual(current, next)) {
        if (next === undefined) await table.delete(sessionId);
        else await table.put(sessionId, next);
      }
      return { changed: !contextSettingsEqual(current, next), view: await read(sessionId) };
    };

    const disposeCommand = ctx.commands.register({
      name: 'context',
      description: CONTEXT_COMMAND_DESCRIPTION,
      input: { hint: CONTEXT_COMMAND_HINT },
      async handler(invocation) {
        await ready;
        if (openError !== undefined) {
          return failure(`Context settings are unavailable: ${openError.message}`);
        }
        const sessionId = invocation.agent.session.id;
        let parsed;
        try {
          parsed = parseContextCommand(invocation.rawInput);
        } catch (error) {
          return failure(errorText(error));
        }
        if (parsed.kind === 'help') return success(CONTEXT_HELP_TEXT);
        let result = { changed: false, view: await read(sessionId) };
        if (parsed.kind === 'set') {
          try {
            result = await write(sessionId, parsed.change);
          } catch (error) {
            return failure(`Could not save the context settings: ${errorText(error)}`);
          }
        }
        if (parsed.json) return success(JSON.stringify(result.view));
        return success(parsed.kind === 'set' && !result.changed
          ? `No change.\n${describeSettings(settingsOf(sessionId), result.view.contextWindow)}`
          : describeSettings(settingsOf(sessionId), result.view.contextWindow));
      },
    });

    // `webServer` is optional: mount the routes only in a composition that
    // serves a page, and wait for it through an optional inject so activation
    // order never decides whether the controls get their channel.
    const routeFiber = registerRoutes(ctx, { read, write, ready, getOpenError: () => openError });

    const budgetFailures = new WeakMap();

    const disposePreStep = ctx.on('agent/pre-step', async ({ agent, step, turn, signal, modelSelection }, next) => {
      await ready;
      if (openError !== undefined) return next();
      const settings = settingsOf(agent.session.id);
      if (settings === undefined) return next();
      try {
        // `appendResetMarkers` is already idempotent: the span selector skips
        // runs that are only invisible replacements, so a repeated pre-step
        // (retry, overflow recovery) writes nothing.
        let surfaceEvents;
        if (settings.reset === true && step === 1) {
          surfaceEvents = await readSurfaceEvents(agent.session);
          const markers = appendResetMarkers(agent.session, { turn, step }, surfaceEvents);
          if (markers.length > 0) surfaceEvents = undefined;
          // A new turn's reset starts a fresh budget epoch.
          budgetFailures.delete(agent);
        }
        if (settings.budgetTokens !== undefined) {
          // The compactor is mounted inside the Agent's isolated preset group,
          // not the profile root; ask the preset registry for that group's
          // service instance. This is the sanctioned lookup for preset-scoped
          // services and does not require the profile plugin to inject it.
          const compaction = resolveCompaction(ctx, agent);
          if (compaction !== undefined) {
            const events = surfaceEvents ?? await readSurfaceEvents(agent.session);
            const header = resolveRequestHeader(agent.session, modelSelection);
            const target = header?.config?.provider !== undefined && header?.config?.model !== undefined
              ? `${header.config.provider}/${header.config.model}`
              : undefined;
            const trigger = budgetTriggerTokens(settings);
            const recorded = budgetFailures.get(agent);
            let failures = recorded !== undefined && recorded.target === target && recorded.budget === settings.budgetTokens
              ? recorded.count
              : 0;
            if (failures >= MAX_BUDGET_FAILURES) {
              // If occupancy fell below the trigger through another compaction,
              // or the route/budget changed, the pause is over.
              const current = measureBudgetUsage(ctx, agent, header);
              if (current !== undefined && trigger !== undefined && current < trigger) {
                budgetFailures.delete(agent);
                failures = 0;
              }
            }
            if (failures < MAX_BUDGET_FAILURES) {
              let result;
              try {
                result = await compactToBudget(ctx, agent, settings, signal, compaction, header, events);
              } catch (error) {
                budgetFailures.set(agent, { target, budget: settings.budgetTokens, count: failures + 1 });
                throw error;
              }
              if (result !== null) {
                // A committed checkpoint ends a pause, like DSH's own pressure
                // policy; re-measure to detect a summary that did not bring the
                // projected request below the budget.
                budgetFailures.delete(agent);
                const remaining = measureBudgetUsage(ctx, agent, header);
                if (remaining !== undefined && trigger !== undefined && remaining >= trigger) {
                  const count = failures + 1;
                  budgetFailures.set(agent, { target, budget: settings.budgetTokens, count });
                  ctx.logger?.warn?.(
                    `dsh-loop/context: budget compaction committed but projected usage is still ${remaining} >= ${trigger}; pausing after ${count}/${MAX_BUDGET_FAILURES} attempts on this route`,
                  );
                }
              }
            }
          }
        }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-loop/context: pre-step policy failed: ${errorText(error)}; continuing the turn`);
      }
      return next();
    });

    // Settings are keyed by Session id, so a permanent Session deletion is the
    // owner's cue to remove its row. The event may fire while the plugin is
    // still opening its domain; `ready` resolves either way.
    const disposeSessionDeleted = ctx.on('workspace/session-deleted', async request => {
      await ready;
      if (openError !== undefined || table === undefined) return;
      for (const sessionId of request?.sessionIds ?? []) {
        try {
          if (table.get(sessionId) !== undefined) await table.delete(sessionId);
        } catch (error) {
          ctx.logger?.warn?.(`dsh-loop/context: could not remove settings for deleted session ${sessionId}: ${errorText(error)}`);
        }
      }
    });

    return async () => {
      disposePreStep();
      disposeSessionDeleted();
      disposeCommand();
      // `ctx.inject` returns a Fiber, not a disposer function. Its own effect
      // teardown removes the routes; disposing it explicitly keeps the order
      // deterministic before the storage domain is released.
      await routeFiber?.dispose?.();
      // Cordis awaits a returned disposer promise before the Loader starts the
      // replacement entry. The storage facility reserves a domain name until
      // its asynchronous close finishes, so this close must be awaited here;
      // otherwise a quick disable/enable lands on `already-open` and the re-
      // enabled component serves 503 until the Host is restarted.
      try {
        await ready;
      } catch {
        // `ready` already records its failure in openError.
      }
      try {
        await domain?.close();
      } catch (error) {
        ctx.logger?.warn?.(`dsh-loop/context: closing settings storage failed: ${errorText(error)}`);
      }
    };
  });
}

export { CONTEXT_HELP_TEXT, RESET_SOURCE_KIND };
