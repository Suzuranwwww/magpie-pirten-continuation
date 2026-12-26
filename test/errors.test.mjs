import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyPirtenError, detectSessionLimit } from '../lib/errors.mjs'
import { createRelay } from '../lib/relay.mjs'

test('detectSessionLimit handles legacy, new 100-turn, rephrased, English, and code variants', () => {
  const cases = [
    [
      'Pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）',
      { matched: true, kind: 'call_limit', limit: 100, signal: 'zh_numeric' },
    ],
    [
      'Pirten: 当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）',
      { matched: true, kind: 'turn_limit', limit: 100, signal: 'zh_numeric' },
    ],
    [
      '该会话对话轮次超过 80 轮限制，请新建会话',
      { matched: true, kind: 'turn_limit', limit: 80, signal: 'zh_numeric' },
    ],
    [
      '单会话总计请求已满 120 次上限',
      { matched: true, kind: 'call_limit', limit: 120, signal: 'zh_numeric' },
    ],
    [
      '当前会话上限为 100 轮',
      { matched: true, kind: 'turn_limit', limit: 100, signal: 'zh_reversed' },
    ],
    [
      '对话已达上限，请新建会话继续',
      { matched: true, kind: 'session_limit', limit: null, signal: 'zh_new_session' },
    ],
    [
      'This session has reached the 100 turns limit. Please start a new session.',
      { matched: true, kind: 'turn_limit', limit: 100, signal: 'en_limit' },
    ],
    [
      { error: { message: 'Limit hit', code: 'session_turn_limit' } },
      { matched: true, kind: 'turn_limit', limit: null, signal: 'code' },
    ],
    [
      { error: { message: 'Too many turns', type: 'max_turns' } },
      { matched: true, kind: 'turn_limit', limit: null, signal: 'code' },
    ],
  ]

  for (const [input, expected] of cases) {
    const res = detectSessionLimit(input)
    assert.equal(res.matched, expected.matched, `expected match for ${JSON.stringify(input)}`)
    assert.equal(res.kind, expected.kind, `wrong kind for ${JSON.stringify(input)}`)
    assert.equal(res.limit, expected.limit, `wrong limit for ${JSON.stringify(input)}`)
    if (expected.signal === 'zh_reversed') {
      assert.equal(res.signal, 'zh_numeric')
    } else {
      assert.equal(res.signal, expected.signal)
    }
  }
})

test('detectSessionLimit and classifyPirtenError reject false positives', () => {
  const nonLimits = [
    { error: { message: 'invalid field', code: 'invalid_request_error' }, echoed_prompt: '当前会话已达 100 轮上限' },
    { error: { message: 'invalid parameter "当前会话已达 100 轮上限"' } },
    { error: { message: 'invalid parameter 「本会话累计调用已达 100 次上限」' } },
    'Pirten: 本站只收文本，请去掉图片、音频、文件等非文本内容',
    'Pirten: Service temporarily unavailable',
    { error: { message: 'rate limit exceeded', code: 'rate_limit_exceeded' } },
  ]
  for (const sample of nonLimits) {
    assert.equal(detectSessionLimit(sample).matched, false, `unexpected match for ${JSON.stringify(sample)}`)
  }
  assert.equal(classifyPirtenError(400, 'Pirten: 当前会话已达 100 轮上限，请新开会话继续'), 'session_100')
  assert.equal(classifyPirtenError(400, 'Pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）'), 'context_limit')
  assert.equal(classifyPirtenError(400, 'Pirten: 本站不支持上下文压缩，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）'), 'compaction_unsupported')
  assert.equal(classifyPirtenError(400, { error: { message: 'invalid field "本站不支持上下文压缩"' } }), 'other_err')
  assert.equal(classifyPirtenError(400, { error: { message: 'This model maximum context length is 250000 tokens.' } }), 'context_limit')
  assert.equal(classifyPirtenError(400, { error: { message: 'invalid param "上下文已接近 250K 上限"' } }), 'other_err')
  assert.equal(classifyPirtenError(400, 'Pirten: 本站只收文本'), 'image_blocked')
  assert.equal(classifyPirtenError(429, '当前会话已达 100 轮上限'), 'other_err')
  assert.equal(classifyPirtenError(403, 'no subscription'), 'no_subscription')
  assert.equal(classifyPirtenError(499, 'cancelled'), 'cancelled')
})

test('relay classifies turn_limit without rotating shared alias, retries new call_limit once, and ignores GET /v1/models in failed counter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-err-'))
  const seenSessions = []
  let mode = 'turn_limit'
  const upstream = http.createServer((req, res) => {
    seenSessions.push(req.headers['x-session-id'])
    res.writeHead(400, { 'content-type': 'application/json' })
    const message = mode === 'turn_limit'
      ? 'Pirten: 当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）'
      : 'Pirten: 当前会话已达 100 次上限，请新开会话继续'
    res.end(JSON.stringify({ error: { message, type: 'invalid_request_error' } }))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const relay = createRelay({
    upstreamBase: `http://127.0.0.1:${upstream.address().port}/v1`,
    port: 0,
    stateFile: join(dir, 'sessions.json'),
  })
  const addr = await relay.start()
  try {
    const modelsRes = await fetch(`http://127.0.0.1:${addr.port}/v1/models`)
    assert.equal(modelsRes.status, 404)

    const turnRes = await fetch(`http://127.0.0.1:${addr.port}/v1/responses`, {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'orig-turn-limit', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(turnRes.status, 400)
    assert.equal(seenSessions.length, 1, 'turn_limit must not rotate shared alias and retry')

    let health = await fetch(`http://127.0.0.1:${addr.port}/health`).then(res => res.json())
    assert.equal(health.failed, 0)
    assert.equal(health.retries, 0)
    assert.equal(health.recentEvents[0].category, 'session_100')
    assert.equal(health.recentEvents[0].limitKind, 'turn_limit')
    assert.equal(health.recentEvents[0].errorCode, 'invalid_request_error')

    mode = 'call_limit'
    const callRes = await fetch(`http://127.0.0.1:${addr.port}/v1/responses`, {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'orig-call-limit', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(callRes.status, 400)
    assert.equal(seenSessions.length, 3, 'call_limit must retry once with a fresh alias')
    assert.notEqual(seenSessions[1], seenSessions[2])

    health = await fetch(`http://127.0.0.1:${addr.port}/health`).then(res => res.json())
    assert.equal(health.retries, 1)
    assert.equal(health.recentEvents[0].category, 'session_100')
    assert.equal(health.recentEvents[0].limitKind, 'call_limit')
  } finally {
    await relay.close()
    await new Promise(resolve => upstream.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})
