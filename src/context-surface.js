/**
 * Model-visible surface selection for the context component.
 *
 * Both policies act on the Session surface: the list of log seqs the next
 * model request is built from. A reset hides the previous turn by replacing
 * that span with an empty developer node (invisible to the model); a
 * budget-driven compaction hands the answered-history span to DSH's own
 * summarizing compaction. Every cut must keep assistant tool calls paired with
 * their results, so the balance rule here mirrors the one DSH's compaction
 * applies.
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

function eventAt(session, seq) {
  const event = session.eventAt(seq);
  if (event === undefined) throw new Error(`dsh-loop/context: surface seq ${seq} has no log event`);
  return event;
}

function isSystemHead(session, seq) {
  return eventAt(session, seq).type === 'system/message';
}

function isAssistantReply(session, event) {
  return event.type === 'assistant/message' && session.deriveEventMessage(event) !== null;
}

function isCompactCheckpoint(event) {
  return event.type === 'user/message' && typeof event.data.source?.kind === 'string'
    && event.data.source.kind.startsWith('compaction');
}

/** Whether the event is this component's own reset replacement, old or new. */
export function isResetMarker(event) {
  if (event.type === 'user/message') return event.data.source?.kind === RESET_SOURCE_KIND;
  if (event.type === 'developer/message') return event.data.message?.source?.kind === RESET_SOURCE_KIND;
  return false;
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
function toolCallCounts(session, nodes) {
  const counts = new Array(nodes.length);
  let inProgress = 0;
  for (let index = 0; index < nodes.length; index += 1) {
    inProgress += toolCallDelta(eventAt(session, nodes[index]));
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
function firstContentIndex(session, nodes) {
  return nodes.length > 0 && isSystemHead(session, nodes[0]) ? 1 : 0;
}

/**
 * The span the reset policy hides when a new turn is about to open: everything
 * after the system head through the surface tail. At the first step of a turn
 * the claimed user input is not yet on the surface, so the tail is the previous
 * turn's last node, and the cut after it is balanced once that turn closed.
 * `null` when the surface holds no earlier content, or when everything after
 * the system head is already an invisible reset marker, so repeating a reset
 * writes nothing rather than replacing the marker with another copy of itself.
 * A legacy visible reset marker is not invisible and is therefore replaced
 * once, cleaning it out of the model view on the next reset.
 *
 * @param session - session whose current surface is inspected.
 * @returns inclusive positional index range with its shadowed seqs, or null.
 */
export function selectResetSpan(session) {
  const nodes = session.surface.nodes;
  const start = firstContentIndex(session, nodes);
  const end = nodes.length - 1;
  if (end < start) return null;
  const shadowedSeqs = nodes.slice(start, end + 1);
  if (shadowedSeqs.every(seq => isInvisibleResetMarker(eventAt(session, seq)))) return null;
  const counts = toolCallCounts(session, nodes);
  // The cut after the tail is balanced when no tool call is left open.
  if (counts[end] !== 0) return null;
  return { start, end, startSeq: nodes[start], endSeq: nodes[end], shadowedSeqs };
}

/**
 * The answered-history span a budget-driven compaction may summarize: from the
 * first non-system node through the last assistant reply, tool result, or
 * earlier checkpoint that no later assistant message left unread. Later nodes
 * are input no reply answered yet and stay behind the checkpoint. `null` when
 * no answered history exists.
 *
 * @param session - session whose current surface is inspected.
 * @returns inclusive positional index range, or null.
 */
export function selectAnsweredSpan(session) {
  const nodes = session.surface.nodes;
  const start = firstContentIndex(session, nodes);
  if (nodes.length <= start) return null;
  const counts = toolCallCounts(session, nodes);
  let keepFrom = nodes.length;
  while (keepFrom > start) {
    const event = eventAt(session, nodes[keepFrom - 1]);
    const answered = isAssistantReply(session, event) || event.type === 'tool/result'
      || isCompactCheckpoint(event);
    if (answered && cutBalancedBefore(counts, keepFrom)) break;
    keepFrom -= 1;
  }
  if (keepFrom <= start) return null;
  return { start, end: keepFrom - 1, startSeq: nodes[start], endSeq: nodes[keepFrom - 1] };
}
