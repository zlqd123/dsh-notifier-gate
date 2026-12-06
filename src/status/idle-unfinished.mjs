// Gate-only reminder. Do not replay old idle sessions or flush timers on reload.
export const IDLE_UNFINISHED_MS = 10_000
export const FAILURE_EPISODES_KEY = 'reminder:unfinished-episodes'

const idOf = (session) => typeof session?.id === 'string' ? session.id : ''
const turnOf = (event) => Number.isInteger(event?.data?.turn) ? event.data.turn : undefined
const questionTool = (name) => /^(?:functions\.)?(?:ask_user|ask_user_question)$/.test(String(name ?? ''))

/** Observe turn/status transitions, not text silence or provider errors. */
export function createIdleUnfinishedTracker(options = {}) {
  const readAgent = options.readAgent ?? (() => undefined)
  const onUnfinished = options.onUnfinished ?? (() => {})
  const onError = options.onError ?? (() => {})
  const now = options.now ?? Date.now
  const setTimer = options.setTimeoutFn ?? globalThis.setTimeout.bind(globalThis)
  const clearTimer = options.clearTimeoutFn ?? globalThis.clearTimeout.bind(globalThis)
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || IDLE_UNFINISHED_MS)
  const maxEntries = Math.max(1, Math.trunc(Number(options.maxEntries)) || 256)
  const entries = new Map()
  // A failure episode belongs to the session, not one retry/turn. Keep its latch
  // across new input, aborts, Agent replacement and plugin reload; only a real
  // completed turn settles it. No historical idle observation is reconstructed.
  const episodes = new Map()
  const maxEpisodes = Math.max(maxEntries, 1024)
  const stateStore = options.stateStore
  let disposed = false

  const reportError = (error) => {
    try { onError(error) } catch { /* diagnostics must not escape */ }
  }
  try {
    const saved = stateStore?.get?.(FAILURE_EPISODES_KEY)
    if (Array.isArray(saved)) {
      for (const record of saved.slice(-maxEpisodes)) {
        if (typeof record?.id === 'string' && record.id !== '' && Number.isInteger(record.turn)) {
          episodes.set(record.id, record.turn)
        }
      }
    }
  } catch (error) { reportError(error) }
  const saveEpisodes = () => {
    try {
      if (stateStore?.set?.(FAILURE_EPISODES_KEY, [...episodes].map(([id, turn]) => ({ id, turn }))) === false) {
        reportError(new Error('Could not persist unfinished reminder episodes'))
      }
    } catch (error) { reportError(error) }
  }
  const markEpisode = (entry) => {
    if (!episodes.has(entry.id) && episodes.size >= maxEpisodes) {
      reportError(new Error('Unfinished reminder episode capacity reached; new reminder deferred without clearing existing latches'))
      return false
    }
    episodes.set(entry.id, entry.turn ?? 0)
    saveEpisodes()
    return true
  }
  const settleEpisode = (id, turn) => {
    const notifiedTurn = episodes.get(id)
    if (notifiedTurn === undefined || turn !== undefined && turn < notifiedTurn) return
    episodes.delete(id)
    saveEpisodes()
  }
  const cancelTimer = (entry) => {
    entry.version = (entry.version ?? 0) + 1
    if (entry.timer !== undefined) clearTimer(entry.timer)
    entry.timer = undefined
    entry.idleSince = undefined
  }
  const drop = (id) => {
    const entry = entries.get(id)
    if (entry !== undefined) cancelTimer(entry)
    entries.delete(id)
  }
  const lookup = (id) => {
    try { return readAgent(id) } catch (error) { reportError(error); return undefined }
  }
  const arm = (entry) => {
    if (disposed || entry.notified || entry.timer !== undefined || entry.status !== 'idle') return
    if (entry.questions.size > 0 || entry.approvals.size > 0) return
    entry.idleSince = now()
    const version = entry.version = (entry.version ?? 0) + 1
    const timer = setTimer(() => {
      if (disposed || entries.get(entry.id) !== entry || entry.timer !== timer) return
      entry.timer = undefined
      const current = () => {
        if (disposed || entries.get(entry.id) !== entry || entry.version !== version || entry.notified) return undefined
        const agent = lookup(entry.id)
        if (agent == null || agent !== entry.agent) return undefined
        if (agent.status !== 'idle' || entry.status !== 'idle') return undefined
        if ((agent.inbox?.nextTurn?.length ?? 0) > 0 || (agent.inbox?.nextStep?.length ?? 0) > 0) return undefined
        if (entry.questions.size > 0 || entry.approvals.size > 0) return undefined
        if (entry.idleSince === undefined || now() - entry.idleSince < timeoutMs) return undefined
        return agent
      }
      const deliver = () => {
        try {
          if (current() === undefined) return
          entry.notified = true
          if (!markEpisode(entry)) return
          Promise.resolve(onUnfinished(entry.session, {
            turn: entry.turn, idleMs: now() - entry.idleSince,
          })).catch(reportError)
        } catch (error) { reportError(error) }
      }
      try {
        const agent = current()
        if (agent === undefined) return
        // Public status can stay idle while a maintenance task is active. Its
        // public quiescence promise gates delivery without polling or blocking
        // the event listener. Recheck the candidate after that promise settles.
        if (typeof agent.whenIdle === 'function') Promise.resolve(agent.whenIdle()).then(deliver, reportError)
        else deliver()
      } catch (error) { reportError(error) }
    }, timeoutMs)
    entry.timer = timer
    timer?.unref?.()
  }

  return {
    observe(session, event) {
      if (disposed || session == null || event == null) return
      const id = idOf(session)
      if (id === '') return
      let entry = entries.get(id)
      const turn = turnOf(event)
      if (event.type === 'turn/start') {
        if (entry !== undefined && turn !== undefined && entry.turn !== undefined && turn <= entry.turn) return
        drop(id)
        if (entries.size >= maxEntries) {
          drop(entries.keys().next().value)
          reportError(new Error('Idle reminder capacity reached; oldest observation discarded without sending'))
        }
        entry = {
          id, session, turn, agent: lookup(id), status: 'running', timer: undefined,
          idleSince: undefined, notified: episodes.has(id), questions: new Set(), approvals: new Set(),
        }
        entries.set(id, entry)
        return
      }
      if (entry !== undefined && turn !== undefined && entry.turn !== undefined && turn !== entry.turn) return
      // A reload may have missed this turn's start. Its live completion still
      // clears a persisted episode, independently of push filters or delivery.
      if (event.type === 'turn/end' && event.data?.reason?.kind === 'completed') {
        settleEpisode(id, turn)
        drop(id)
        return
      }
      if (entry === undefined) return
      entry.session = session
      if (event.type === 'turn/end') {
        if (event.data?.reason?.kind === 'aborted') drop(id)
      } else if (event.type === 'tool/call' && questionTool(event.data?.name)) {
        entry.questions.add(event.data?.callId ?? '(question)')
        cancelTimer(entry)
      } else if (event.type === 'tool/result') {
        const callId = event.data?.message?.source?.callId ?? event.data?.message?.toolCallId
        entry.questions.delete(callId)
        entry.approvals.delete(callId)
        arm(entry)
      } else if (event.type === 'approval/asked') {
        entry.approvals.add(event.data?.callId ?? event.data?.id ?? '(approval)')
        cancelTimer(entry)
      } else if (event.type === 'user/message') {
        // New input supersedes an idle task; observe the next actual turn instead.
        if (entry.status === 'idle') drop(id)
        else cancelTimer(entry)
      }
    },
    observeStatus(agent, status) {
      if (disposed || agent == null || (status !== 'running' && status !== 'idle')) return
      const id = idOf(agent.session) || String(agent.id ?? '')
      const entry = entries.get(id)
      if (entry === undefined) return
      if (entry.agent !== undefined && entry.agent !== agent) return
      entry.agent = agent
      entry.session = agent.session ?? entry.session
      if (status === 'running') {
        cancelTimer(entry)
        entry.status = 'running'
      } else if (entry.status !== 'idle') {
        entry.status = 'idle'
        arm(entry)
      }
    },
    observeInbox(agent) {
      const id = idOf(agent?.session) || String(agent?.id ?? '')
      const entry = entries.get(id)
      if (entry === undefined || entry.agent !== undefined && entry.agent !== agent) return
      // Queued input is a new task, even if it is later discarded before running.
      if (entry.status === 'idle') drop(id)
      else cancelTimer(entry)
    },
    forget(agent) {
      const id = typeof agent === 'string' ? agent : idOf(agent?.session) || String(agent?.id ?? '')
      const entry = entries.get(id)
      if (entry !== undefined && typeof agent !== 'string' && entry.agent !== undefined && entry.agent !== agent) return
      drop(id)
    },
    size() { return entries.size },
    dispose() {
      disposed = true
      for (const id of entries.keys()) drop(id)
    },
  }
}
