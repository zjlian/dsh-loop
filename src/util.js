/** Small shared shapes used by the Host components and the context policy. */

/** Whether a value is a plain JSON-style object. */
export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Message of an unknown thrown value. */
export function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Successful command result. */
export function success(text) {
  return { kind: 'success', text };
}

/** Failed command result. */
export function failure(text) {
  return { kind: 'error', text };
}
