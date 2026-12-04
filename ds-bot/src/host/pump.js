// The single-flight pump the engine adapter runs on. A wake from any source (an
// appended event, a task event, a restart, a deadline) merges into the one loop that
// is already running; `step` is called again until it reports no progress and no wake
// arrived meanwhile. A caller that wakes a running pump waits for that run to settle,
// so "pump, then assert" works no matter which entry woke it.
// A step that keeps reporting progress without ever settling used to spin one core and
// grow the heap until the host died: one finished run adopting a slot in the same pass it
// released it was enough. One round is capped; a later wake starts a fresh one.
export const MAX_STEP_STREAK = 1000

export function createPump({
  step,
  onError,
  onStuck,
  maxConsecutiveProgress = MAX_STEP_STREAK,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = handle => clearTimeout(handle),
} = {}) {
  if (typeof step !== 'function') throw new TypeError('createPump needs a step function')
  let running = false
  let again = false
  let disposed = false
  let current = null
  let timer = null
  let deadline = null

  async function run() {
    try {
      let progress = true
      let streak = 0
      while (!disposed && (again || progress)) {
        again = false
        progress = (await step()) === true
        streak = progress ? streak + 1 : 0
        if (progress && maxConsecutiveProgress > 0 && streak >= maxConsecutiveProgress) {
          const info = { streak, max: maxConsecutiveProgress, deadline }
          if (onStuck !== undefined) {
            try {
              onStuck(info)
            } catch {
              // a broken reporter must not keep the loop alive
            }
          } else {
            throw new Error(`pump step reported progress ${streak} times in a row without settling`)
          }
          break
        }
      }
    } catch (error) {
      if (onError !== undefined) onError(error)
      else throw error
    } finally {
      running = false
      again = false
      current = null
    }
  }

  function pump() {
    if (disposed) return Promise.resolve()
    if (running) {
      // A wake during a run is not lost: the loop reads this flag after the step.
      again = true
      return current
    }
    running = true
    current = run()
    return current
  }

  // One timer to the nearest deadline. Re-arming a later deadline keeps the earlier
  // one; a deadline already passed fires now.
  function arm(at) {
    if (disposed || !Number.isFinite(at)) return
    if (deadline !== null && at >= deadline) return
    deadline = at
    if (timer !== null) clearTimer(timer)
    timer = setTimer(() => {
      timer = null
      deadline = null
      void pump()
    }, Math.max(0, at - now()))
    timer?.unref?.()
  }

  function disarm() {
    if (timer !== null) clearTimer(timer)
    timer = null
    deadline = null
  }

  function dispose() {
    disposed = true
    disarm()
  }

  return {
    pump,
    wake: pump,
    arm,
    disarm,
    dispose,
    isRunning: () => running,
    deadline: () => deadline,
  }
}
