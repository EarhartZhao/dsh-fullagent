// The host-wide run overview as the user sees it. `engineRuns()` in `engine-host.js`
// builds it from each room's own panel; this module only puts it behind an answer, so the
// chat answer and the room panels can never disagree about what is running.
//
// It imports no DSH package on purpose: the integration suite runs without a harness, and
// the assertions about the overview belong next to the engine, not next to `tools.js`.
const EMPTY = '没有进行中的 run'
export const OVERVIEW_TOOL = 'engine_overview'
export const MAIN_ONLY = 'Only a Main Bot can read the host-wide run overview. Each room shows its own run; ask a Main Bot for the whole host.'

// The host's own view. A host without the engine (a seam harness, an early boot) has
// nothing to report, which is an empty overview rather than an error.
export function overviewOf(rt) {
  const view = typeof rt?.engineRuns === 'function' ? rt.engineRuns() : undefined
  if (view === undefined || view === null) return { text: EMPTY, rows: [] }
  return {
    text: typeof view.text === 'string' ? view.text : EMPTY,
    rows: Array.isArray(view.rows) ? view.rows : [],
  }
}

// What the tool answers: the same text a room panel would render for the same runs, one
// line per run, plus those rows as data. Read-only — nothing here touches a run.
export function answerOverview(rt, exec, options = {}) {
  if (!rt?.isMain?.(rt?.selfOf?.(exec?.agent?.id))) return MAIN_ONLY
  const view = overviewOf(rt)
  // `inventory` answers "what could be cleaned" from the same host state the rows come
  // from: one reader, so the list and the counts can never disagree.
  const inventory = options.inventory === true && typeof rt?.engineInventory === 'function' ? rt.engineInventory() : undefined
  return JSON.stringify({ text: view.text, rows: view.rows, ...(inventory === undefined ? {} : { inventory }) })
}
