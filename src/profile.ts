/**
 * Record helpers shared by learning and the run report.
 */

/** Run-report error keys: at most 50 (49 distinct plus "other"), each at most 64 characters. */
export const ERROR_KEY_MAX = 64;
export const ERROR_KEYS_MAX = 50;
const OTHER_KEY = "other";

export interface ErrorConfig {
  isError?: (record: Record<string, unknown>) => boolean;
  errorKey?: (record: Record<string, unknown>) => string;
}

/** Add `key` to `counts`; past the key cap a new key counts as "other". */
function addError(counts: Map<string, number>, key: string, n: number): void {
  let k = key.slice(0, ERROR_KEY_MAX);
  if (!counts.has(k) && counts.size >= ERROR_KEYS_MAX - 1 && k !== OTHER_KEY) k = OTHER_KEY;
  counts.set(k, (counts.get(k) ?? 0) + n);
}

/** Merge one page's error counts into the run total, keeping the key cap. */
export function mergeErrorCounts(total: Map<string, number>, page: Map<string, number>): void {
  for (const [key, n] of page) addError(total, key, n);
}

/**
 * Split records into those to learn and error records (counted per key).
 * A throwing `isError` treats the record as not-an-error; a throwing or
 * non-string `errorKey` uses "error". Never throws.
 */
export function splitErrors(
  items: Record<string, unknown>[],
  cfg: ErrorConfig,
  logger: { debug(message: string): void } = { debug() {} },
): { ok: Record<string, unknown>[]; errors: Map<string, number> } {
  const errors = new Map<string, number>();
  if (typeof cfg.isError !== "function") return { ok: items, errors };
  const ok: Record<string, unknown>[] = [];
  for (const item of items) {
    let isErr = false;
    try {
      isErr = item !== null && typeof item === "object" && cfg.isError(item) === true;
    } catch (err) {
      logger.debug(`isError threw; record kept: ${err}`);
    }
    if (!isErr) {
      ok.push(item);
      continue;
    }
    let key = "error";
    try {
      const k = cfg.errorKey ? cfg.errorKey(item) : "error";
      if (typeof k === "string" && k.length > 0) key = k;
    } catch (err) {
      logger.debug(`errorKey threw; using "error": ${err}`);
    }
    addError(errors, key, 1);
  }
  return { ok, errors };
}
