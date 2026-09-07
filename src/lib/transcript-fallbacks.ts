/** Renderer and session-file fallbacks for turns that produced no visible reply. */

export const EMPTY_TURN_FALLBACK = 'Completed without a text response.'
export const DISCARDED_RETRY_FALLBACK = 'The model discarded a failed attempt before finishing this turn.'
export const RETRY_EXHAUSTED_FALLBACK = 'The model failed after automatic retries.'
