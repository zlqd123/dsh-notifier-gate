import test from 'node:test'
import assert from 'node:assert/strict'
import { createNotifier } from '../src/notify.mjs'
import { resolve, send, signHeaders } from '../src/adapters/qq-bot.mjs'

const config = resolve({ gatewayUrl: 'https://gateway.example', gatewaySecret: 'offline-fixture-secret', gatewaySource: 'dsh' })
function harness(t, acknowledgement, status = 202, raw = false) {
  const requests = []
  t.mock.method(console, 'error', () => {})
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, ...init })
    return new Response(raw ? acknowledgement : JSON.stringify(acknowledgement), { status })
  })
  const notifier = createNotifier({ logger: { warn() {} } }, [{ type: 'qq-bot', config }], {
    routing: { active: [{ channel: 'qq-bot' }] }, retry: { attempts: 4, backoffMs: 0 },
  })
  return { requests, notifier }
}

for (const status of [200, 202]) {
  test(`HTTP ${status} queue acknowledgement is accepted without claiming confirmed delivery`, async (t) => {
    const h = harness(t, { queued: true, event_id: 'offline-event' }, status)
    const result = await h.notifier.notifyAll({ title: '任务完成', content: 'done', level: 'active' })
    assert.equal(h.requests.length, 1)
    assert.equal(result.ok, true)
    assert.deepEqual(result.accepted, ['qq-bot'])
    assert.deepEqual(result.confirmed, [])
    assert.deepEqual(result.failed, [])
  })
}

for (const [name, acknowledgement, message] of [
  ['quiet-period drop', { queued: false, dropped: true }, /过滤/],
  ['dedup suppression', { queued: false, suppressed: true }, /去重/],
  ['synchronous failure', { queued: false, ok: false }, /投递失败/],
  ['failed target', { queued: false, ok: true, results: { qq: { ok: false } } }, /投递失败/],
  ['contradictory queue and drop', { queued: true, dropped: true }, /过滤/],
  ['contradictory queue and suppression', { queued: true, suppressed: true }, /去重/],
  ['contradictory queue and failed target', { queued: true, results: [{ ok: false }] }, /投递失败/],
]) {
  test(`${name} is never reported accepted and never retried`, async (t) => {
    const h = harness(t, { ...acknowledgement, reason: 'PRIVATE_RESPONSE_DETAIL' }, 200)
    const result = await h.notifier.notifyAll({ title: '任务完成', content: 'done', level: 'active' })
    assert.equal(h.requests.length, 1, 'a configured retry policy must respect terminal gateway outcomes')
    assert.equal(result.ok, false)
    assert.deepEqual(result.accepted, [])
    assert.deepEqual(result.confirmed, [])
    assert.match(result.failed[0].error, message)
    assert.doesNotMatch(result.failed[0].error, /PRIVATE_RESPONSE_DETAIL/)
  })
}

for (const body of ['', 'not JSON', 'null', 'true', '[]', '{}', '{"queued":false}', '{"queued":"true"}', '{"ok":true}', '{"ok":true,"results":{}}', '{"ok":true,"results":{"qq":{"ok":"true"}}}']) {
  test(`invalid or ambiguous acknowledgement ${JSON.stringify(body)} is not assumed successful`, async (t) => {
    const h = harness(t, body, 200, true)
    const result = await h.notifier.notifyAll({ title: 'done', content: 'done' })
    assert.equal(result.ok, false)
    assert.deepEqual(result.accepted, [])
    assert.match(result.failed[0].error, /状态未知/)
    assert.equal(h.requests.length, 1)
  })
}

test('synchronous positive outcome remains conservative and string flags are not booleans', async (t) => {
  const h = harness(t, { queued: false, ok: true, results: { qq: { ok: true } }, dropped: 'false', suppressed: 'false' }, 200)
  const result = await h.notifier.notifyAll({ title: 'done', content: 'done' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.accepted, ['qq-bot'])
  assert.deepEqual(result.confirmed, [])
})

test('the outgoing QQ payload removes local destinations and preserves external links', async (t) => {
  const h = harness(t, { queued: true })
  await h.notifier.notifyAll({ title: '任务完成', content: '[压缩包](<D:/private/work path/archive.zip>) · [说明](https://example.com/guide)', level: 'active' })
  const payload = JSON.parse(h.requests[0].body)
  assert.equal(payload.body, '压缩包 · [说明](https://example.com/guide)')
  assert.doesNotMatch(payload.body, /D:|private|archive\.zip|>\)/)
})

test('DSH attention levels map to gateway levels and HMAC covers the actual payload', async (t) => {
  const h = harness(t, { queued: true })
  for (const [level, expected] of [['timeSensitive', 'warn'], ['active', 'info'], ['passive', 'info'], ['unknown', 'info']]) {
    await send(config, { title: '通知', content: '正文', level })
    const request = h.requests.at(-1)
    assert.equal(JSON.parse(request.body).level, expected)
    const headers = request.headers
    const expectedHeaders = signHeaders(config.gatewaySecret, config.gatewayKeyId, {
      method: 'POST', path: '/n/dsh', body: request.body,
      ts: headers['x-noti-timestamp'], nonce: headers['x-noti-nonce'],
    })
    assert.equal(headers['x-noti-signature'], expectedHeaders['x-noti-signature'])
  }
})

test('an incomplete gateway response body times out and cancels its reader', async (t) => {
  let cancelled = false
  t.mock.method(console, 'error', () => {})
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    cancel() { cancelled = true },
  }), { status: 202 }))
  await assert.rejects(send({ ...config, timeoutMs: 15 }, { title: 'done', content: 'done' }), (error) => {
    assert.equal(error.code, 'TIMEOUT')
    assert.equal(error.noRetry, true)
    assert.match(error.message, /超时.*状态未知/)
    return true
  })
  assert.equal(cancelled, true, 'a deadline must release the body reader, not merely abandon its promise')
})

test('rich media passes through without exposing a local text link', async (t) => {
  const h = harness(t, { queued: true })
  const image = { ref: 'upload-reference' }
  const result = await send(config, { title: '', content: '[图片](./local.png)', image })
  const payload = JSON.parse(h.requests[0].body)
  assert.deepEqual(payload.image, image)
  assert.equal(payload.title, '图片')
  assert.equal(result.accepted, true)
  assert.equal(result.confirmed, undefined)
})
