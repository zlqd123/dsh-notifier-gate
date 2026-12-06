import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { createIdleUnfinishedTracker, FAILURE_EPISODES_KEY } from '../src/status/idle-unfinished.mjs'
import { createEventListener } from '../src/event-listener.mjs'

function clock() {
  let time = 0
  let serial = 0
  const pending = new Map()
  const all = []
  return {
    now: () => time,
    setTimeoutFn(callback, delay) {
      const handle = { id: ++serial, unref() {} }
      const task = { handle, at: time + delay, callback }
      pending.set(handle, task)
      all.push(task)
      return handle
    },
    clearTimeoutFn: (handle) => pending.delete(handle),
    advance(ms) {
      const target = time + ms
      for (;;) {
        const task = [...pending.values()].filter((item) => item.at <= target).sort((a, b) => a.at - b.at)[0]
        if (task === undefined) break
        time = task.at
        pending.delete(task.handle)
        task.callback()
      }
      time = target
    },
    pending: () => pending.size,
    lastCallback: () => all.at(-1)?.callback,
  }
}

function agentOf(id = 'a', origin = 'user') {
  return {
    id, status: 'running',
    session: { id, header: { title: `Task ${id}`, origin, cwd: 'D:/work/demo' } },
    inbox: { nextTurn: [], nextStep: [] },
  }
}

function unit(options = {}) {
  const time = clock()
  const agents = new Map()
  const sent = []
  const errors = []
  const tracker = createIdleUnfinishedTracker({
    ...time, readAgent: (id) => agents.get(id),
    onUnfinished: (session, detail) => sent.push({ session, detail }),
    onError: (error) => errors.push(error), ...options,
  })
  const add = (id) => { const agent = agentOf(id); agents.set(agent.id, agent); return agent }
  const event = (agent, type, data = {}) => tracker.observe(agent.session, { type, data })
  const start = (agent, turn = 1) => { agent.status = 'running'; event(agent, 'turn/start', { turn }) }
  const status = (agent, value) => { agent.status = value; tracker.observeStatus(agent, value) }
  const end = (agent, kind, turn = 1) => event(agent, 'turn/end', { turn, reason: { kind } })
  return { time, agents, sent, errors, tracker, add, event, start, status, end }
}

test('only a full continuous 10 seconds of real idle can notify, once per failure episode', () => {
  const h = unit(); const a = h.add('a'); h.start(a)
  h.end(a, 'error')
  h.time.advance(60_000)
  assert.equal(h.sent.length, 0, 'even an error cannot notify while running')
  h.status(a, 'idle'); h.time.advance(9_999)
  assert.equal(h.sent.length, 0)
  h.status(a, 'idle'); h.time.advance(1)
  assert.equal(h.sent.length, 1, 'duplicate idle does not reset the deadline')
  assert.equal(h.sent[0].detail.idleMs, 10_000)
  h.status(a, 'running'); h.status(a, 'idle'); h.time.advance(50_000)
  assert.equal(h.sent.length, 1, 'a resumed same turn does not repeat an already sent reminder')
  h.start(a, 2); h.status(a, 'idle'); h.time.advance(10_000)
  assert.equal(h.sent.length, 1, 'retry turns remain in the same failure episode')
  h.end(a, 'completed', 2)
  h.start(a, 3); h.status(a, 'idle'); h.time.advance(10_000)
  assert.equal(h.sent.length, 2, 'normal completion permits the next failure episode')
})

test('resume cancels old callbacks and subsequent idle gets a fresh 10 seconds', () => {
  const h = unit(); const a = h.add('a'); h.start(a); h.status(a, 'idle')
  const stale = h.time.lastCallback()
  h.time.advance(9_000); h.status(a, 'running'); stale()
  h.time.advance(30_000); assert.equal(h.sent.length, 0)
  h.status(a, 'idle'); h.time.advance(9_999); assert.equal(h.sent.length, 0)
  h.time.advance(1); assert.equal(h.sent.length, 1)
})

for (const kind of ['completed', 'aborted']) {
  test(`${kind} settles before any possible notification delivery`, () => {
    const h = unit(); const a = h.add('a'); h.start(a); h.status(a, 'idle')
    const stale = h.time.lastCallback()
    h.time.advance(2_000); h.end(a, kind); stale(); h.time.advance(60_000)
    assert.equal(h.sent.length, 0); assert.equal(h.tracker.size(), 0)
    h.start(a, 2); h.status(a, 'idle'); h.time.advance(10_000)
    assert.equal(h.sent.length, 1, 'past success/stop must not disable future tasks')
  })
}

for (const kind of ['error', 'blocked', 'max-tokens', 'interrupted', 'unknown']) {
  test(`${kind} never pushes directly and leaves only the idle observation`, () => {
    const h = unit(); const a = h.add('a'); h.start(a); h.end(a, kind)
    assert.equal(h.sent.length, 0)
    h.status(a, 'idle'); h.time.advance(10_000); assert.equal(h.sent.length, 1)
  })
}

test('long model/tool silence, historical idle, and unseen agents do not alert', () => {
  const h = unit(); const a = h.add('a'); const b = h.add('b')
  h.start(a); h.event(a, 'tool/call', { turn: 1, callId: 'slow', name: 'ops_bash' })
  h.status(b, 'idle'); h.time.advance(300_000)
  assert.equal(h.sent.length, 0); assert.equal(h.time.pending(), 0)
})

test('stale turn events cannot settle or postpone a newer observation', () => {
  const h = unit(); const a = h.add('a'); h.start(a, 2); h.status(a, 'idle')
  h.time.advance(5_000); h.event(a, 'turn/start', { turn: 1 }); h.end(a, 'completed', 1)
  h.time.advance(5_000); assert.equal(h.sent.length, 1)
})

test('sessions are isolated and new input supersedes only its idle task', () => {
  const h = unit(); const a = h.add('a'); const b = h.add('b')
  h.start(a); h.start(b); h.status(a, 'idle'); h.status(b, 'idle')
  h.time.advance(5_000); h.tracker.observeInbox(a)
  h.time.advance(5_000); assert.deepEqual(h.sent.map((s) => s.session.id), ['b'])
  h.status(a, 'idle'); h.time.advance(10_000)
  assert.equal(h.sent.length, 1, 'discarding the new input must not revive the previous task')
  h.start(a, 2); h.status(a, 'idle'); h.time.advance(10_000)
  assert.equal(h.sent.length, 2)
})

test('pending inbox is rechecked at deadline even without an inserted event', () => {
  for (const target of ['nextTurn', 'nextStep']) {
    const h = unit(); const a = h.add('a'); h.start(a); h.status(a, 'idle')
    a.inbox[target].push({ role: 'user', content: 'queued' })
    h.time.advance(10_000); assert.equal(h.sent.length, 0)
  }
})

test('deadline rechecks running status and live agent identity', () => {
  for (const change of ['running', 'replacement', 'missing']) {
    const h = unit(); const a = h.add('a'); h.start(a); h.status(a, 'idle')
    if (change === 'running') a.status = 'running'
    if (change === 'replacement') h.agents.set('a', { ...a, status: 'idle' })
    if (change === 'missing') h.agents.delete('a')
    h.time.advance(10_000); assert.equal(h.sent.length, 0)
  }
})

test('unanswered question waits, current source.callId resolves only its own question', () => {
  const h = unit(); const a = h.add('a'); h.start(a)
  h.event(a, 'tool/call', { turn: 1, callId: 'q1', name: 'functions.ask_user_question' })
  h.status(a, 'idle'); h.time.advance(30_000); assert.equal(h.sent.length, 0)
  h.event(a, 'tool/result', { turn: 1, message: { source: { callId: 'other' } } })
  h.time.advance(10_000); assert.equal(h.sent.length, 0)
  h.event(a, 'tool/result', { turn: 1, message: { source: { callId: 'q1' } } })
  h.time.advance(9_999); assert.equal(h.sent.length, 0)
  h.time.advance(1); assert.equal(h.sent.length, 1)
})

test('legacy ask_user result field also clears waiting', () => {
  const h = unit(); const a = h.add('a'); h.start(a)
  h.event(a, 'tool/call', { turn: 1, callId: 'q1', name: 'ask_user' })
  h.event(a, 'tool/result', { turn: 1, message: { toolCallId: 'q1' } })
  h.status(a, 'idle'); h.time.advance(10_000); assert.equal(h.sent.length, 1)
})

test('an unrelated parallel tool result cannot clear a pending approval', () => {
  const h = unit(); const a = h.add('a'); h.start(a)
  h.event(a, 'approval/asked', { turn: 1, callId: 'approve' })
  h.status(a, 'idle')
  h.event(a, 'tool/result', { turn: 1, message: { source: { callId: 'other' } } })
  h.time.advance(30_000); assert.equal(h.sent.length, 0)
  h.event(a, 'tool/result', { turn: 1, message: { source: { callId: 'approve' } } })
  h.time.advance(10_000); assert.equal(h.sent.length, 1)
})

test('disposal, user intervention and HMR cancel, never flush an early reminder', () => {
  for (const stop of ['agent', 'user', 'plugin']) {
    const h = unit(); const a = h.add('a'); h.start(a); h.status(a, 'idle')
    const stale = h.time.lastCallback(); h.time.advance(2_000)
    if (stop === 'agent') h.tracker.forget(a)
    if (stop === 'user') h.event(a, 'user/message', { message: { content: 'continue' } })
    if (stop === 'plugin') h.tracker.dispose()
    stale(); h.time.advance(30_000)
    assert.equal(h.sent.length, 0); assert.equal(h.time.pending(), 0)
  }
})

test('maintenance quiescence gates delivery and stale waiters cannot notify', async () => {
  for (const change of ['none', 'resume', 'complete', 'dispose']) {
    const h = unit(); const a = h.add('a'); h.start(a)
    let settle
    a.whenIdle = () => new Promise((resolve) => { settle = resolve })
    h.status(a, 'idle'); h.time.advance(10_000)
    assert.equal(h.sent.length, 0, 'an idle-status maintenance task is still active')
    if (change === 'resume') { h.status(a, 'running'); h.status(a, 'idle') }
    if (change === 'complete') h.end(a, 'completed')
    if (change === 'dispose') h.tracker.dispose()
    settle(); await Promise.resolve()
    assert.equal(h.sent.length, change === 'none' ? 1 : 0)
    if (change === 'resume') {
      h.time.advance(10_000); settle(); await Promise.resolve()
      assert.equal(h.sent.length, 1, 'resumption requires its own full idle window')
    }
  }
})

test('bounded capacity cancels the oldest timer without sending it early', () => {
  const h = unit({ maxEntries: 2 })
  for (const id of ['a', 'b', 'c']) { const a = h.add(id); h.start(a); h.status(a, 'idle') }
  assert.equal(h.tracker.size(), 2); assert.equal(h.sent.length, 0)
  h.time.advance(10_000); assert.deepEqual(h.sent.map((s) => s.session.id), ['b', 'c'])
  assert.equal(h.errors.length, 1)
})

test('repeated failed turns and explicit abort stay silent until a normal completion', () => {
  const h = unit(); const a = h.add('a')
  for (let turn = 1; turn <= 6; turn++) {
    h.start(a, turn); h.end(a, turn === 4 ? 'aborted' : 'error', turn)
    h.status(a, 'idle'); h.time.advance(20_000)
    assert.equal(h.sent.length, 1, `failure streak turn ${turn}`)
  }
  h.end(a, 'completed', 6)
  h.start(a, 7); h.end(a, 'error', 7); h.status(a, 'idle'); h.time.advance(10_000)
  assert.equal(h.sent.length, 2)
})

test('new input, Agent disposal and session replacement do not reopen an unfinished episode', () => {
  const h = unit(); let a = h.add('a'); h.start(a); h.status(a, 'idle'); h.time.advance(10_000)
  h.tracker.observeInbox(a)
  h.tracker.forget(a)
  a = h.add('a'); h.start(a, 2); h.status(a, 'idle'); h.time.advance(10_000)
  assert.equal(h.sent.length, 1)
  h.start(a, 3); h.end(a, 'completed', 1); h.status(a, 'idle'); h.time.advance(10_000)
  assert.equal(h.sent.length, 1, 'stale completion must not reopen the episode')
  h.end(a, 'completed', 3); h.start(a, 4); h.status(a, 'idle'); h.time.advance(10_000)
  assert.equal(h.sent.length, 2)
})

test('failure episodes persist across reload and a live completion can settle without an observed start', () => {
  const values = new Map()
  const stateStore = { get: (key) => values.get(key), set: (key, value) => { values.set(key, structuredClone(value)); return true } }
  const h = unit({ stateStore }); const a = h.add('a'); h.start(a); h.status(a, 'idle'); h.time.advance(10_000)
  assert.equal(h.sent.length, 1); h.tracker.dispose()
  const resumed = unit({ stateStore }); const b = resumed.add('a')
  resumed.start(b, 2); resumed.status(b, 'idle'); resumed.time.advance(10_000)
  assert.equal(resumed.sent.length, 0)
  resumed.tracker.dispose()
  const reloaded = unit({ stateStore }); const c = reloaded.add('a')
  reloaded.end(c, 'completed', 2)
  reloaded.start(c, 3); reloaded.status(c, 'idle'); reloaded.time.advance(10_000)
  assert.equal(reloaded.sent.length, 1)
})

test('episode capacity defers new reminders without reopening older unfinished sessions', () => {
  let saved = Array.from({ length: 1024 }, (_, n) => ({ id: `old-${n}`, turn: 1 }))
  const stateStore = {
    get: (key) => key === FAILURE_EPISODES_KEY ? saved : undefined,
    set: (key, value) => { saved = value; return true },
  }
  const h = unit({ stateStore }); const a = h.add('new')
  h.start(a); h.status(a, 'idle'); h.time.advance(10_000)
  assert.equal(h.sent.length, 0); assert.equal(h.errors.length, 1)
  const older = h.add('old-1'); h.start(older, 2); h.status(older, 'idle'); h.time.advance(10_000)
  assert.equal(h.sent.length, 0, 'old latches must not be evicted just to admit new ones')
  const settled = h.add('old-0'); h.end(settled, 'completed', 2)
  h.start(a, 2); h.status(a, 'idle'); h.time.advance(10_000)
  assert.equal(h.sent.length, 1)
  assert.equal(saved.length, 1024)
})

test('a failed reminder delivery still cannot create repeated failure notifications', async () => {
  const h = unit({ onUnfinished() { throw new Error('delivery failed') } }); const a = h.add('a')
  h.start(a); h.status(a, 'idle'); h.time.advance(10_000)
  h.start(a, 2); h.status(a, 'idle'); h.time.advance(10_000)
  assert.equal(h.errors.length, 1)
  h.end(a, 'completed', 2); h.start(a, 3); h.status(a, 'idle'); h.time.advance(10_000)
  assert.equal(h.errors.length, 2)
})

function integration(config = {}, wiring = {}) {
  const time = clock(); const agents = new Map(); const listeners = new Map(); const sent = []; const attempts = []
  const ctx = {
    agents: { get: (id) => agents.get(id) },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(fn)
      return () => listeners.get(name).delete(fn)
    },
  }
  const emit = (name, ...args) => { for (const fn of [...(listeners.get(name) ?? [])]) fn(...args) }
  const notifier = {
    channels: ['qq-bot'],
    async notifyAll(message, options) {
      attempts.push({ message, options })
      if (config.failDelivery) throw new Error('fake delivery failure')
      if (!options.quiet && options.channelTypes?.length !== 0) sent.push({ message, options })
    },
    async flush() {},
  }
  const dispose = createEventListener(ctx, notifier, {
    lang: 'zh', debounceMs: 0,
    events: {
      turnEnd: { enabled: true, kinds: {} }, approval: false, agentError: true,
      turnStart: { enabled: false }, longRunning: { enabled: false }, stall: { enabled: false },
      ...config.events,
    }, ...config,
  }, { idleClock: time, ...wiring })
  let seq = 0
  const add = (id, origin) => { const a = agentOf(id, origin); agents.set(id, a); return a }
  const event = (a, type, data = {}, envelope = false) => {
    const event = { type, data, seq: ++seq }
    if (envelope) emit('session/event', { session: a.session, event })
    else emit('session/event', a.session, event)
  }
  const start = (a, turn = 1) => { a.status = 'running'; emit('agent/status', { agent: a, status: 'running' }); event(a, 'turn/start', { turn }) }
  const idle = (a) => { a.status = 'idle'; emit('agent/status', { agent: a, status: 'idle' }) }
  return { time, ctx, agents, listeners, emit, sent, attempts, dispose, add, event, start, idle }
}

test('completion arrives on natural debounce expiry with local links removed before excerpting', async () => {
  const h = integration({ debounceMs: 10 }); const a = h.add('a')
  h.start(a)
  h.event(a, 'assistant/message', { message: { content: [{ type: 'text', text: `下载 [压缩包](<D:/work/${'long-folder/'.repeat(20)}archive-20261206.zip>) · 查看使用说明` }] } })
  h.event(a, 'turn/end', { turn: 1, reason: { kind: 'completed' } }); h.idle(a)
  await wait(35)
  assert.equal(h.sent.length, 1, 'completion must send before dispose, not only when flushed')
  assert.match(h.sent[0].message.title, /任务完成/)
  assert.match(h.sent[0].message.content, /压缩包/)
  assert.doesNotMatch(h.sent[0].message.content, /D:|long-folder|20261206\.zip|>\)/)
  h.time.advance(60_000); assert.equal(h.sent.length, 1)
  await h.dispose()
})

test('listener shares one failure latch across turns and completion reopens it', async () => {
  const h = integration(); const a = h.add('a')
  for (let turn = 1; turn <= 3; turn++) {
    h.start(a, turn); h.event(a, 'turn/end', { turn, reason: { kind: 'error' } })
    h.idle(a); h.time.advance(10_000)
    assert.equal(h.sent.length, 1)
  }
  h.event(a, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  h.start(a, 4); h.event(a, 'turn/end', { turn: 4, reason: { kind: 'error' } })
  h.idle(a); h.time.advance(10_000)
  assert.equal(h.sent.length, 2, 'a new failure after completion can alert again')
  await h.dispose()
})

test('listener suppresses immediate errors and preserves routing/title/redaction on idle warning', async () => {
  const h = integration({ titlePrefix: '[DSH]' }, {
    router: { resolveOutbound: () => ({ channelTypes: ['qq-bot'], quiet: false }) },
  })
  const a = h.add('a'); h.start(a)
  h.emit('agent/error', { agent: a, error: new Error('do not push secret'), turn: 1, step: 2 })
  h.event(a, 'turn/end', { turn: 1, reason: { kind: 'error' } }, true)
  assert.equal(h.attempts.length, 0)
  assert.equal(h.listeners.has('agent/error'), false)
  h.idle(a); h.time.advance(9_999); assert.equal(h.attempts.length, 0)
  h.time.advance(1); assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].message.title, '[DSH] ⚠️ 会话未完成')
  assert.match(h.sent[0].message.content, /^Task a\n\n会话已空闲超过 10 秒/)
  assert.doesNotMatch(h.sent[0].message.content, /secret|失败|重试耗尽/)
  assert.deepEqual(h.sent[0].options.channelTypes, ['qq-bot'])
  await h.dispose()
})

test('completion notification delivery can fail without creating a task failure', async () => {
  const h = integration({ failDelivery: true }); const a = h.add('a'); h.start(a)
  h.event(a, 'turn/end', { turn: 1, reason: { kind: 'completed' } }); h.idle(a)
  await h.dispose() // flushes the normal completion, never the idle observer
  h.time.advance(60_000)
  assert.equal(h.attempts.length, 1); assert.match(h.attempts[0].message.title, /任务完成/)
})

test('disabled completion pushes still settle and previous success does not mute the next task', async () => {
  const h = integration({ events: { turnEnd: false, agentError: false } }); const a = h.add('a')
  h.start(a); h.event(a, 'turn/end', { turn: 1, reason: { kind: 'completed' } }); h.idle(a)
  h.time.advance(10_000); assert.equal(h.sent.length, 0)
  h.start(a, 2); h.event(a, 'turn/end', { turn: 2, reason: { kind: 'error' } }); h.idle(a)
  h.time.advance(10_000); assert.equal(h.sent.length, 1)
  await h.dispose()
})

test('subagents remain silent by default and obey the explicit opt-in', async () => {
  for (const allowed of [false, true]) {
    const h = integration({ events: { subagent: allowed, stall: false, longRunning: false } })
    const a = h.add('child', 'subagent'); h.start(a); h.idle(a); h.time.advance(10_000)
    assert.equal(h.sent.length, allowed ? 1 : 0); await h.dispose()
  }
})

test('idle warning uses live session/project mute rules', async () => {
  let rules = { a: true }
  const h = integration({}, { muteRules: { get: () => rules } }); const a = h.add('a')
  h.start(a); h.idle(a); h.time.advance(10_000)
  assert.equal(h.sent.length, 0); assert.equal(h.attempts[0].options.quiet, true)
  rules = { a: false }; h.start(a, 2); h.idle(a); h.time.advance(10_000)
  assert.equal(h.sent.length, 0, 'unmuting cannot reopen an already handled failure episode')
  h.event(a, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  h.start(a, 3); h.idle(a); h.time.advance(10_000)
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0].options.quiet, false)
  await h.dispose()
})

test('listener unload/disposed/inbox events cancel candidates without early pushes', async () => {
  for (const stop of ['unload', 'disposed', 'inbox']) {
    const h = integration(); const a = h.add('a'); h.start(a); h.idle(a); h.time.advance(2_000)
    if (stop === 'unload') await h.dispose()
    if (stop === 'disposed') h.emit('agent/disposed', { agent: a })
    if (stop === 'inbox') h.emit('agent/inbox/inserted', { agent: a, message: { role: 'user', content: 'continue' } })
    h.time.advance(60_000); assert.equal(h.sent.length, 0)
    if (stop !== 'unload') await h.dispose()
    assert.equal([...h.listeners.values()].reduce((n, set) => n + set.size, 0), 0)
  }
})

test('English locale and disabled Gate', async () => {
  const en = integration({ lang: 'en' }); const a = en.add('a'); en.start(a); en.idle(a); en.time.advance(10_000)
  assert.match(en.sent[0].message.title, /Session unfinished/); await en.dispose()
  const off = integration({ enabled: false }); const b = off.add('b'); off.start(b); off.idle(b); off.time.advance(10_000)
  assert.equal(off.sent.length, 0); await off.dispose()
})
