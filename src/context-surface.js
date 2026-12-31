/**
 * Model-visible surface selection for the context component.
 *
 * Both policies act on the Session surface: the list of log seqs the next
 * model request is built from. A reset hides the previous turn by replacing
 * its non-system spans with empty developer nodes (invisible to the model)
 * while preserving system-prompt updates; a budget-driven compaction hands the
 * answered-history span to DSH's own summarizing compaction. Every cut must
 * keep assistant tool calls paired with their results, so the balance rule here
 * mirrors the one DSH's compaction applies. Production callers pass the map
 * from `readSurfaceEvents`, which uses the supported asynchronous Session read
 * instead of the deprecated synchronous `eventAt`.
 *
 * @module dsh-loop/context-surface
 */

import { RESET_SOURCE_KIND } from './context-policy.js';

/** How one surface event changes the count of tool calls still awaiting a result. */
function toolCallDelta(event) {
  if (event.type === 'assistant/message') {
    return event.data.message.content.filter(block => block.type === 'tool-call').length;
  }
  if (event.type === 'tool/result') return -1;
  return 0;
}

function eventAt(session, seq, events) {
  const event = events === undefined ? session.eventAt(seq) : events.get(seq);
  if (event === undefined) throw new Error(`dsh-loop/context: surface seq ${seq} has no log event`);
  return event;
}

/**
 * Read the surface's events through the supported asynchronous Session API.
 * Pure selectors accept the resulting map; the synchronous fallback exists only
 * for direct unit calls against a simple Session double.
 */
export async function readSurfaceEvents(session) {
  const events = await session.readEvents();
  return new Map(events.map(event => [event.seq, event]));
}

function isSystemMessage(session, seq, events) {
  return eventAt(session, seq, events).type === 'system/message';
}

function isAssistantReply(session, event) {
  return event.type === 'assistant/message' && session.deriveEventMessage(event) !== null;
}

function isCompactCheckpoint(event) {
  return event.type === 'user/message' && typeof event.data.source?.kind === 'string'
    && event.data.source.kind.startsWith('compaction');
}

/** Whether the event is the empty developer replacement that the model cannot see. */
export function isInvisibleResetMarker(event) {
  return event.type === 'developer/message'
    && event.data.message?.source?.kind === RESET_SOURCE_KIND
    && Array.isArray(event.data.message.content)
    && event.data.message.content.length === 0;
}

/**
 * Cumulative in-progress tool-call count after each surface node; index `i`
 * is the count after node `i`, so the cut before node `i` is balanced when
 * `counts[i - 1]` is zero (the leading cut always is).
 */
function toolCallCounts(session, nodes, events) {
  const counts = new Array(nodes.length);
  let inProgress = 0;
  for (let index = 0; index < nodes.length; index += 1) {
    inProgress += toolCallDelta(eventAt(session, nodes[index], events));
    if (inProgress < 0) throw new Error('dsh-loop/context: tool result without a matching tool call on the surface');
    counts[index] = inProgress;
  }
  return counts;
}

/** Whether the cut immediately before surface position `index` keeps every tool call with its result. */
function cutBalancedBefore(counts, index) {
  return index <= 0 || counts[index - 1] === 0;
}

/** Index of the first node after the system head, or 0 without one. */
function firstContentIndex(session, nodes, events) {
  return nodes.length > 0 && isSystemMessage(session, nodes[0], events) ? 1 : 0;
}

/**
 * The spans the reset policy hides when a new turn is about to open: every
 * balanced run of non-system surface nodes. System nodes are never shadowed:
 * DSH appends `system/message` updates for changed prompt sections (plan mode,
 * tool guidance, instructions), and its section projection treats those writes
 * as committed from the log. Hiding them would leave the model on the stale
 * first head because the system prompt service would not re-emit them.
 *
 * A surface with no prompt updates yields one span; with updates it yields one
 * span per gap between them, which `appendResetMarkers` replaces separately.
 * A run that is only this component's invisible replacement is skipped, so a
 * repeated reset writes nothing. A legacy visible marker is not invisible and
 * is replaced once. A run that would split an open tool call/result pair is
 * left untouched; the reset never corrupts tool pairing.
 *
 * @param session - session whose current surface is inspected.
 * @returns inclusive positional spans in surface order, each with its seqs.
 */
export function selectResetSpans(session, events) {
  const nodes = session.surface.nodes;
  const counts = toolCallCounts(session, nodes, events);
  const spans = [];
  let runStart = -1;
  const flush = endExclusive => {
    if (runStart === -1) return;
    const start = runStart;
    const end = endExclusive - 1;
    runStart = -1;
    const shadowedSeqs = nodes.slice(start, end + 1);
    if (shadowedSeqs.every(seq => isInvisibleResetMarker(eventAt(session, seq, events)))) return;
    if (!cutBalancedBefore(counts, start) || counts[end] !== 0) return;
    spans.push({ start, end, startSeq: nodes[start], endSeq: nodes[end], shadowedSeqs });
  };
  for (let index = 0; index < nodes.length; index += 1) {
    if (isSystemMessage(session, nodes[index], events)) flush(index);
    else if (runStart === -1) runStart = index;
  }
  flush(nodes.length);
  return spans;
}

/**
 * Single-span convenience for the common surface with no system additions.
 * Returns null when there is nothing to reset or when the content is split by
 * system updates; callers that write the reset use {@link selectResetSpans}.
 */
export function selectResetSpan(session, events) {
  const spans = selectResetSpans(session, events);
  return spans.length === 1 ? spans[0] : null;
}

/**
 * The answered-history span a budget-driven compaction may summarize, mirroring
 * DSH's automatic pressure range (`selectCompactableRange` with
 * `keepUnread: true`): from the first non-system node to the last assistant
 * reply/tool result such that no newer answer or unread step is crossed.
 *
 * Tool results that no later assistant message has followed are an unread step
 * and stay behind the checkpoint with their calling assistant message, as does
 * the input that step answered. A compaction checkpoint is never the range's
 * end: summarizing it again would add nothing to a new summary. Evidence of an
 * open tool call also blocks a cut, so the range never splits a pair.
 *
 * @param session - session whose current surface is inspected.
 * @returns inclusive positional index range, or null.
 */
export function selectAnsweredSpan(session, events) {
  const nodes = session.surface.nodes;
  const start = firstContentIndex(session, nodes, events);
  if (nodes.length <= start) return null;
  const counts = toolCallCounts(session, nodes, events);
  const surfaceEvents = nodes.map(seq => eventAt(session, seq, events));
  const isAssistant = surfaceEvents.map(event => isAssistantReply(session, event));
  let assistantIdx = -1;
  let resultIdx = -1;
  for (let index = 0; index < surfaceEvents.length; index += 1) {
    if (isAssistant[index]) assistantIdx = index;
    if (surfaceEvents[index].type === 'tool/result') resultIdx = index;
  }
  // A trailing assistant step whose tool results nothing has answered yet is
  // unread; keep it and the calling message out of the compacted range.
  const unreadIdx = assistantIdx >= 0 && resultIdx > assistantIdx && counts[resultIdx] === 0
    ? assistantIdx
    : undefined;
  let keepFrom = unreadIdx ?? nodes.length;
  while (keepFrom > start) {
    const index = keepFrom - 1;
    const event = surfaceEvents[index];
    // As in DSH, the node before an unread assistant message is treated as
    // answered whatever its type, except a compaction checkpoint, which holds
    // nothing a new summary could add to.
    const answered = isAssistant[index] || event.type === 'tool/result'
      || (keepFrom === unreadIdx && !(event.type === 'user/message' && isCompactCheckpoint(event)));
    if (answered && counts[index] === 0) break;
    keepFrom -= 1;
  }
  if (keepFrom <= start) return null;
  return { start, end: keepFrom - 1, startSeq: nodes[start], endSeq: nodes[keepFrom - 1] };
}
