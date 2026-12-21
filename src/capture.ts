/**
 * Opt-in dataset capture (`captureDatasetPushes`).
 *
 * Every handler-time push on Crawlee 3 (`context.pushData`, the static
 * `Dataset.pushData`, `Actor.pushData`, `crawler.pushData`, `Dataset.open()`)
 * reaches `Dataset.prototype.pushData`. One patch on that prototype collects the
 * records a request handler pushes into its request context, so they are learned
 * with the page like `context.pushData` records.
 *
 * The patch never changes the push: the original runs exactly once with the
 * original `this` and arguments and its result is returned untouched; any error
 * in the capture logic is swallowed (debug log).
 */
import { getCurrentContext } from "./enhance";
import { createLogger } from "./logger";

type PushFn = (this: unknown, ...args: unknown[]) => unknown;
type DatasetProto = { pushData: (...args: never[]) => unknown };

/** Marks a patched pushData and holds the state shared by every install on that prototype. */
const PATCH = Symbol.for("fetchbrain.datasetCapture");

interface PatchState {
  original: PushFn;
  /** Whether `original` was the prototype's own property (else it was inherited). */
  own: boolean;
  predicates: Set<(dataset: unknown) => boolean>;
}

const debugLog = createLogger("debug", true);
let debugOn = false;

/** Debug logging for capture failures (turned on by any enhanced crawler with `debug: true`). */
export function setCaptureDebug(on: boolean): void {
  if (on) debugOn = true;
}

function stateOf(fn: unknown): PatchState | undefined {
  return typeof fn === "function" ? (fn as unknown as Record<symbol, PatchState>)[PATCH] : undefined;
}

/** Collect a push into the current request context. Never throws. */
function collect(dataset: unknown, data: unknown, state: PatchState): void {
  try {
    const ctx = getCurrentContext();
    // No context: outside a request handler (after run(), failedRequestHandler).
    // inWrapperPush: context.pushData / the pushData() export already collected it.
    // servedFromMemory: recalled data, never relearned or profiled.
    if (!ctx || ctx.inWrapperPush || ctx.servedFromMemory) return;
    let captured = false;
    for (const p of state.predicates) {
      if (p(dataset)) {
        captured = true;
        break;
      }
    }
    if (!captured) return;
    const items = (Array.isArray(data) ? data : [data]) as Record<string, unknown>[];
    if (ctx.learning && (!ctx.aiKnown || ctx.relearn)) ctx.items.push(...items);
    ctx.pushed.push(...items);
  } catch (err) {
    if (debugOn) debugLog.debug(`Dataset capture skipped: ${err}`);
  }
}

/**
 * Patch `datasetProto.pushData` so pushes to a dataset `isCaptured` accepts, made
 * inside an enhanced request handler, are collected for learning. Reference
 * counted per prototype: several installs share one patch, and the last
 * uninstall restores the original. Returns an idempotent uninstall.
 */
export function installDatasetCapture(
  datasetProto: DatasetProto,
  isCaptured: (dataset: unknown) => boolean,
): () => void {
  let state = stateOf(datasetProto.pushData);
  if (!state) {
    const s: PatchState = {
      original: datasetProto.pushData as unknown as PushFn,
      own: Object.prototype.hasOwnProperty.call(datasetProto, "pushData"),
      predicates: new Set(),
    };
    const patched = function (this: unknown, ...args: unknown[]) {
      collect(this, args[0], s);
      return s.original.apply(this, args);
    };
    Object.defineProperty(patched, PATCH, { value: s });
    datasetProto.pushData = patched;
    state = s;
  }
  // A distinct entry per install, so the same predicate installed twice counts twice.
  const entry = (dataset: unknown) => isCaptured(dataset);
  state.predicates.add(entry);
  const installed = state;
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    installed.predicates.delete(entry);
    if (installed.predicates.size > 0) return;
    // Someone patched over ours since: leave the chain alone (ours is inert with no predicates).
    if (stateOf(datasetProto.pushData) !== installed) return;
    if (installed.own) datasetProto.pushData = installed.original;
    else delete (datasetProto as { pushData?: unknown }).pushData;
  };
}
