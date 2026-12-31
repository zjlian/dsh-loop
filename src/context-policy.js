/**
 * Session context settings: token budget steps and the per-turn reset policy.
 *
 * A budget is an upper bound on the conversation pressure at which DSH's own
 * summarizing compaction is triggered early, so a session never pays for a
 * larger window than its task needs. The reset policy drops the previous
 * turn from the model-visible surface before a new user turn starts, which
 * is the zero-cost alternative for work whose earlier turns carry no value.
 *
 * @module dsh-loop/context-policy
 */

export const CONTEXT_EVENT_TYPE = 'dsh-loop/context';
export const CONTEXT_PROJECTION_KEY = 'loopContext';

/** Message source recorded on the empty reset replacement node (and on legacy visible markers). */
export const RESET_SOURCE_KIND = 'dsh-loop/reset';

/** Token counts of the ten selectable budget steps, in tokens. */
export const BUDGET_STEPS = Object.freeze([100_000, 200_000, 300_000, 400_000, 500_000, 600_000, 700_000, 800_000, 900_000, 1_000_000]);

/** Fraction of the budget at which compaction is triggered. */
export const BUDGET_TRIGGER_RATIO = 0.9;

/** Empty settings: DSH's native behavior for both budget and reset. */
export const EMPTY_CONTEXT_SETTINGS = Object.freeze({});

const STEP_LABELS = new Map(BUDGET_STEPS.map((tokens, index) => [tokens, `${(index + 1) * 100}K`]));

export class ContextInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ContextInputError';
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate one durable settings value; `undefined` when it carries nothing. */
export function normalizeContextSettings(value) {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error('dsh-loop/context payload must be an object');
  const settings = {};
  if (value.budgetTokens !== undefined) {
    if (!Number.isSafeInteger(value.budgetTokens) || value.budgetTokens <= 0) {
      throw new Error('dsh-loop/context budgetTokens must be a positive safe integer');
    }
    settings.budgetTokens = value.budgetTokens;
  }
  if (value.reset !== undefined) {
    if (typeof value.reset !== 'boolean') throw new Error('dsh-loop/context reset must be a boolean');
    settings.reset = value.reset;
  }
  return Object.keys(settings).length === 0 ? undefined : settings;
}

/** Whether two settings values agree on every field. */
export function contextSettingsEqual(left, right) {
  return left?.budgetTokens === right?.budgetTokens && left?.reset === right?.reset;
}

/** Merge one partial change into the current settings; `null` clears a field. */
export function applyContextChange(current, change) {
  const next = { ...current };
  if (change.budgetTokens === null) delete next.budgetTokens;
  else if (change.budgetTokens !== undefined) next.budgetTokens = change.budgetTokens;
  if (change.reset === null) delete next.reset;
  else if (change.reset === true) next.reset = true;
  // `reset: false` is the default, so it never needs a stored row.
  else if (change.reset === false) delete next.reset;
  return Object.keys(next).length === 0 ? undefined : next;
}

/** Human label of one budget step, such as `300K`. */
export function budgetLabel(tokens) {
  return STEP_LABELS.get(tokens) ?? `${Math.round(tokens / 1000)}K`;
}

/** Parse a budget written as `300K`, `1M`, `300000`, or `off`. */
export function parseBudget(input) {
  const raw = String(input ?? '').trim().toLowerCase();
  if (raw.length === 0 || raw === 'off' || raw === 'default' || raw === 'none') return null;
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(raw);
  if (match === null) throw new ContextInputError('Budget must look like 300K, 1M, or a token count such as 300000.');
  const amount = Number(match[1]);
  const unit = match[2];
  const tokens = unit === 'm' ? amount * 1_000_000 : unit === 'k' ? amount * 1000 : amount;
  if (!Number.isSafeInteger(tokens) || tokens <= 0) {
    throw new ContextInputError('Budget must be a positive whole number of tokens.');
  }
  return tokens;
}

/** Parse `on|off|true|false|yes|no` as a boolean. */
export function parseToggle(input) {
  const raw = String(input ?? '').trim().toLowerCase();
  if (raw === 'on' || raw === 'true' || raw === 'yes') return true;
  if (raw === 'off' || raw === 'false' || raw === 'no') return false;
  throw new ContextInputError('Value must be on or off.');
}

/** Whether the budget should drive compaction ahead of DSH's own threshold. */
export function budgetTriggerTokens(settings) {
  if (settings?.budgetTokens === undefined) return undefined;
  return Math.floor(settings.budgetTokens * BUDGET_TRIGGER_RATIO);
}

/** One line of help text per `/context` form. */
export const CONTEXT_HELP_TEXT = [
  '/context — per-session context budget and reset policy (DSH extension)',
  '',
  'Usage:',
  '  /context                       Show this session\'s settings',
  '  /context budget <100K..1M|off> Set or clear the context budget',
  '  /context reset <on|off>        Drop the previous turn before a new user turn',
  '',
  'Budget: compaction starts once the conversation reaches 90% of the budget instead of the model\'s full window.',
  'Reset: each new user turn starts from the system prompt only; the earlier turn stays in the log but leaves the model view.',
].join('\n');
