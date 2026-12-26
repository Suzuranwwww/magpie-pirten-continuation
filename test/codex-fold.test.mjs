import test from 'node:test'
import assert from 'node:assert/strict'
import { foldResponsesInput, onProvider } from '../pirten-continuation.middleware.js'

function makeTurn(i) {
  return [
    { type: 'reasoning', summary: [], encrypted_content: `enc-${i}` },
    { type: 'function_call', call_id: `call-${i}`, name: 'shell', arguments: '{}' },
    { type: 'function_call_output', call_id: `call-${i}`, output: `ok-${i}` },
  ]
}

test('folds Codex agent_message with encrypted_content and crosses notice developer messages', () => {
  const input = [
    { type: 'additional_tools', role: 'developer', id: 'at-0', tools: [{ name: 't' }] },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex.' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'start task' }] },
  ]
  for (let i = 0; i < 82; i++) {
    input.push(...makeTurn(i))
    if (i === 20) {
      input.push({
        type: 'agent_message',
        id: 'am-20',
        author: 'sub-1',
        recipient: 'main',
        content: [
          { type: 'input_text', text: 'subagent done' },
          { type: 'encrypted_content', data: 'opaque' },
        ],
        internal_chat_message_metadata_passthrough: {},
      })
    }
    if (i === 30) {
      input.push({
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: '<command_sessions>\nactive: 1\n</command_sessions>' }],
      })
    }
    if (i === 45) {
      input.push({
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: '<image_resize_notice>\nresized\n</image_resize_notice>' }],
      })
    }
  }

  const folded = foldResponsesInput(input, { triggerTurns: 80, maxRetainedTurns: 14, crossNoticeDeveloperBarriers: true })
  assert.ok(folded, 'expected Codex history to fold cleanly')
  assert.equal(folded.beforeTurns, 82)
  assert.ok(folded.afterTurns >= 14 && folded.afterTurns <= 16, `unexpected retained turns: ${folded.afterTurns}`)
  assert.ok(folded.encStrippedBytes > 0, 'expected archived encrypted_content to be stripped')
  // Root additional_tools + root developer remain untouched before checkpoint
  assert.equal(folded.input[0].type, 'additional_tools')
  assert.equal(folded.input[1].role, 'developer')
  assert.equal(folded.input[2].role, 'user')
  assert.match(folded.input[2].content[0].text, /"type":"agent_message"/)
  assert.equal(folded.input[2].content[0].text.includes('encrypted_content'), false, 'archived checkpoint must strip dead encrypted_content')
  assert.match(folded.input[2].content[0].text, /<command_sessions>/)
  assert.match(folded.input[2].content[0].text, /<image_resize_notice>/)
  // Live retained tail must keep its encrypted_content intact
  const tailReasoning = folded.input.slice(3).find(item => item.type === 'reasoning')
  assert.ok(tailReasoning && typeof tailReasoning.encrypted_content === 'string')

  // Opting out of stripping keeps encrypted_content in the checkpoint JSON
  const keptEnc = foldResponsesInput(input, { triggerTurns: 80, maxRetainedTurns: 14, crossNoticeDeveloperBarriers: true, stripArchivedEncryptedContent: false })
  assert.equal(keptEnc.encStrippedBytes, 0)
  assert.match(keptEnc.input[2].content[0].text, /"encrypted_content"/)

  // Opting out of both notice-crossing and pre-barrier folding preserves legacy hard-barrier no-op
  const skipped = foldResponsesInput(input, { triggerTurns: 80, maxRetainedTurns: 14, crossNoticeDeveloperBarriers: false, foldPreBarrierSegments: false })
  assert.equal(skipped, null)
})

test('crosses <model_catalog_change> and <turn_aborted> notices seamlessly', () => {
  const input = [
    { type: 'additional_tools', role: 'developer', id: 'at-0', tools: [{ name: 't' }] },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'root' }] },
  ]
  for (let i = 0; i < 50; i++) input.push(...makeTurn(i))
  input.push({
    type: 'message',
    role: 'developer',
    content: [{ type: 'input_text', text: '<model_catalog_change>The subagent model catalog changed.</model_catalog_change>' }],
  })
  for (let i = 50; i < 60; i++) input.push(...makeTurn(i))
  input.push({
    type: 'message',
    role: 'developer',
    content: [{ type: 'input_text', text: '<turn_aborted>\nThe previous turn was interrupted on purpose.\n</turn_aborted>' }],
  })
  for (let i = 60; i < 105; i++) input.push(...makeTurn(i))

  const folded = foldResponsesInput(input, { triggerTurns: 80, maxRetainedTurns: 14, fixedStrideAnchor: true })
  assert.ok(folded, 'expected <model_catalog_change> and <turn_aborted> to fold seamlessly')
  assert.equal(folded.beforeTurns, 105)
  assert.equal(folded.afterTurns, 39)
  assert.equal(folded.input[0].type, 'additional_tools')
  assert.equal(folded.input[1].role, 'developer')
  assert.equal(folded.input[2].role, 'user')
  assert.match(folded.input[2].content[0].text, /<model_catalog_change>/)
  assert.match(folded.input[2].content[0].text, /<turn_aborted>/)
})

test('substantive mid-session developer barrier stays verbatim while pre-barrier turns fold safely', () => {
  const buildWithPolicy = (tailTurns) => {
    const input = [
      { type: 'additional_tools', role: 'developer', id: 'at-0', tools: [{ name: 't' }] },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'root' }] },
    ]
    for (let i = 0; i < 66; i++) input.push(...makeTurn(i))
    input.push({
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: '<model_switch>\nNew strict security policy override.\n</model_switch>' }],
    })
    for (let i = 66; i < 66 + tailTurns; i++) input.push(...makeTurn(i))
    return input
  }

  // Case A: 66 pre-barrier + 39 post-barrier = 105 turns -> pre-barrier folds, policy stays verbatim as developer
  const opts = { triggerTurns: 80, maxRetainedTurns: 14, fixedStrideAnchor: true }
  const f105 = foldResponsesInput(buildWithPolicy(39), opts)
  assert.ok(f105, 'pre-barrier turns must fold instead of hitting barrier_reset')
  assert.equal(f105.afterTurns, 39)
  assert.equal(f105.input[0].type, 'additional_tools')
  assert.equal(f105.input[1].role, 'developer')
  assert.equal(f105.input[2].role, 'user', 'checkpoint sits before mid-session policy')
  assert.equal(f105.input[3].role, 'developer', 'mid-session policy remains verbatim developer role')
  assert.match(f105.input[3].content[0].text, /New strict security policy override/)
  assert.equal(f105.input[2].content[0].text.includes('New strict security policy override'), false, 'policy must never be buried inside user checkpoint')

  // Case B: Cache stability — CP_0 stays byte-identical as post-barrier turns grow through 79 and even after tail folds at 80
  const f120 = foldResponsesInput(buildWithPolicy(54), opts)
  const f146 = foldResponsesInput(buildWithPolicy(80), opts)
  assert.equal(f120.input[2].content[0].text, f105.input[2].content[0].text)
  assert.equal(f146.input[2].content[0].text, f105.input[2].content[0].text)
  assert.equal(f146.input[3].role, 'developer')
  assert.equal(f146.input[4].role, 'user', 'second checkpoint folds post-barrier tail')
  assert.equal(f146.afterTurns, 14)

  // Case C: Explicit opt-out keeps old hard-barrier skip behavior
  const optedOut = onProvider({ model: 'm', input: buildWithPolicy(39) }, {
    provider: { id: 'pirten' }, protocol: 'responses',
    options: { triggerTurns: 80, maxRetainedTurns: 14, foldPreBarrierSegments: false },
  })
  assert.equal(optedOut, undefined)

  // Case D: Tool call spanning across a mid-session policy barrier is NEVER split from its output
  const spanning = [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'root' }] },
  ]
  for (let i = 0; i < 59; i++) spanning.push(...makeTurn(i))
  spanning.push(
    { type: 'reasoning', summary: [], encrypted_content: 'enc-span' },
    { type: 'custom_tool_call', call_id: 'call_across_barrier', name: 'exec', input: 'run' },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<tools>\nAdded deferred tool namespaces:\n- mcp__blender\n</tools>' }] },
    { type: 'custom_tool_call_output', call_id: 'call_across_barrier', output: 'done' },
  )
  for (let i = 60; i < 95; i++) spanning.push(...makeTurn(i))
  const foldedSpan = foldResponsesInput(spanning, opts)
  assert.ok(foldedSpan, 'spanning call across policy barrier must fold earlier safe prefix cleanly')
  assert.ok(foldedSpan.afterTurns < 80, `expected < 80 turns, got ${foldedSpan.afterTurns}`)
  const hasCallLive = foldedSpan.input.some(it => it.type === 'custom_tool_call' && it.call_id === 'call_across_barrier')
  const hasOutLive = foldedSpan.input.some(it => it.type === 'custom_tool_call_output' && it.call_id === 'call_across_barrier')
  assert.equal(hasCallLive, true, 'call spanning barrier must stay live before barrier')
  assert.equal(hasOutLive, true, 'matching output after barrier must stay live')
})

test('fixedStrideAnchor keeps checkpoint byte-identical across turns 80..145 and advances at 146', () => {
  const buildInput = (turns) => {
    const arr = [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'root' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'start' }] },
    ]
    for (let i = 0; i < turns; i++) arr.push(...makeTurn(i))
    return arr
  }
  const opts = { triggerTurns: 80, maxRetainedTurns: 14, fixedStrideAnchor: true }
  const f80 = foldResponsesInput(buildInput(80), opts)
  const f81 = foldResponsesInput(buildInput(81), opts)
  const f120 = foldResponsesInput(buildInput(120), opts)
  const f145 = foldResponsesInput(buildInput(145), opts)
  const f146 = foldResponsesInput(buildInput(146), opts)

  assert.equal(f80.epoch, 1)
  assert.equal(f80.afterTurns, 14)
  assert.equal(f81.epoch, 1)
  assert.equal(f81.afterTurns, 15)
  assert.equal(f145.epoch, 1)
  assert.equal(f145.afterTurns, 79)
  // Checkpoint text MUST be byte-for-byte identical across the entire 66-turn stride window
  assert.equal(f81.input[1].content[0].text, f80.input[1].content[0].text)
  assert.equal(f120.input[1].content[0].text, f80.input[1].content[0].text)
  assert.equal(f145.input[1].content[0].text, f80.input[1].content[0].text)

  assert.equal(f146.epoch, 2)
  assert.equal(f146.afterTurns, 14)
  assert.notEqual(f146.input[1].content[0].text, f80.input[1].content[0].text)

  // /compact path must be skipped
  const skippedCompact = onProvider({ model: 'm', input: buildInput(90) }, {
    provider: { id: 'pirten' }, protocol: 'responses', path: '/v1/responses/compact', options: opts,
  })
  assert.equal(skippedCompact, undefined)
})

test('async multi-output custom_tool_call folds cleanly without false orphan_output and never splits call from later outputs', () => {
  const input = [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'root' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'start' }] },
  ]
  for (let i = 0; i < 65; i++) input.push(...makeTurn(i))
  // Turn 66: async exec call that emits an immediate output plus delayed outputs 2 turns later
  input.push(
    { type: 'reasoning', summary: [], encrypted_content: 'enc-async' },
    { type: 'custom_tool_call', call_id: 'call_async_exec', name: 'exec', input: '// @exec: {"yield_time_ms": 10}' },
    { type: 'custom_tool_call_output', call_id: 'call_async_exec', output: 'Script running with cell ID g15:89' },
  )
  input.push(...makeTurn(66))
  input.push(...makeTurn(67))
  // Delayed streamed outputs for the same call_id arrive after intervening turns
  input.push(
    { type: 'custom_tool_call_output', call_id: 'call_async_exec', output: '["verify ears blend",0]' },
    { type: 'custom_tool_call_output', call_id: 'call_async_exec', output: '["verify hair blend",0]' },
  )
  for (let i = 68; i < 95; i++) input.push(...makeTurn(i))

  // Case A: fixedStrideAnchor fold at turn 96 (stride 66 -> cut falls near async call, must NOT split call_async_exec from its delayed outputs)
  const opts = { triggerTurns: 80, maxRetainedTurns: 14, fixedStrideAnchor: true }
  const folded = foldResponsesInput(input, opts)
  assert.ok(folded, 'must not skip with false orphan_output on multi-output async call')
  assert.ok(folded.afterTurns < 80, `expected < 80 retained turns, got ${folded.afterTurns}`)
  const liveTail = folded.input.slice(2)
  const liveHasCall = liveTail.some(item => item.type === 'custom_tool_call' && item.call_id === 'call_async_exec')
  const liveOutputs = liveTail.filter(item => item.type === 'custom_tool_call_output' && item.call_id === 'call_async_exec')
  // Either the call AND all 3 outputs are archived together (0 in tail), or all stay live together (call + 3 outputs)
  assert.equal(liveHasCall ? liveOutputs.length : liveOutputs.length, liveHasCall ? 3 : 0, 'async call and all its outputs must stay on the same side of cut')

  // Case B: multi-output async call occurring in the retained tail (like turn 92 of real session 01a2ad72)
  const tailInput = [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'root' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'start' }] },
  ]
  for (let i = 0; i < 92; i++) tailInput.push(...makeTurn(i))
  tailInput.push(
    { type: 'custom_tool_call', call_id: 'call_tail_async', name: 'exec', input: '// @exec' },
    { type: 'custom_tool_call_output', call_id: 'call_tail_async', output: 'running' },
    ...makeTurn(92),
    { type: 'custom_tool_call_output', call_id: 'call_tail_async', output: 'chunk-2' },
    { type: 'custom_tool_call_output', call_id: 'call_tail_async', output: 'chunk-3' },
  )
  const tailFolded = foldResponsesInput(tailInput, opts)
  assert.ok(tailFolded, 'multi-output call in tail must still allow folding earlier prefix')
  const tailCall = tailFolded.input.slice(2).filter(item => item.call_id === 'call_tail_async')
  assert.equal(tailCall.length, 4, 'call + all 3 async outputs must remain intact in live tail')

  // Case C: output with mismatched tool type still rejected as orphan_output
  const badType = [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'root' }] },
    ...Array.from({ length: 82 }, (_, i) => makeTurn(i)).flat(),
    { type: 'custom_tool_call_output', call_id: 'call-0', output: 'wrong-type' },
  ]
  assert.equal(foldResponsesInput(badType, opts), null)
})
