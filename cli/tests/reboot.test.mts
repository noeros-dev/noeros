import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { parseRestartMessage, withReboot } from '../reboot.ts'
import type { RunHandle } from '../sdk.ts'

const tools: RunHandle['services']['tools'] = {
  list: async () => [],
  call: async () => 'ran tool',
}
let modelCalls = 0
const llm: RunHandle['services']['llm'] = {
  async chat() {
    modelCalls += 1
    return { message: { role: 'assistant', content: 'model response' }, toolCalls: [], stopReason: 'stop' }
  },
}
const request = { model: { provider: 'mock', model: 'mock-1' }, messages: [] }
assert.equal(withReboot(tools, llm, undefined).tools, tools)

let questions = 0
const denied = withReboot(tools, llm, async () => {
  questions += 1
  return false
})
assert.match(JSON.stringify(await denied.tools.call('reboot', { reason: 'Reload SDK changes' })), /did not approve/)
assert.match(JSON.stringify(await denied.tools.call('reboot', { reason: 'Reload SDK changes' })), /already/)
assert.equal(questions, 1)
assert.equal(await denied.tools.call('read', {}), 'ran tool')
await denied.llm.chat(request)
assert.equal(modelCalls, 1)

const accepted = withReboot(tools, llm, async (reason) => reason === 'Reload SDK changes')
assert.match(JSON.stringify(await accepted.tools.call('reboot', { reason: 'Reload SDK changes' })), /approved/)
await assert.rejects(accepted.tools.call('shell', {}), /No additional tool/)
assert.match((await accepted.llm.chat(request)).message.content, /Restarting/)
assert.equal(modelCalls, 1)
let installed = false
const installing = withReboot({
  ...tools,
  async call(name) {
    if (name === 'tool.install') installed = true
    return 'ran tool'
  },
}, llm, undefined, () => installed)
assert.equal(await installing.tools.call('tool.install', { proposalId: 'test' }), 'ran tool')
await assert.rejects(installing.tools.call('read', {}), /No additional tool/)
assert.match((await installing.llm.chat(request)).message.content, /Restarting/)
assert.equal(modelCalls, 1)
assert.deepEqual(parseRestartMessage({ type: 'noeros.reboot', sessionId: 's_20261201T153040-3e861a' }), {
  type: 'noeros.reboot', sessionId: 's_20261201T153040-3e861a',
})
assert.equal(parseRestartMessage({ type: 'noeros.reboot', sessionId: '../other' }), undefined)
const resumeRunId = 'run_a2cc5627-8fcb-45b2-afc9-eabe5046c037'
assert.deepEqual(parseRestartMessage({ type: 'z1.reboot' }), { type: 'noeros.reboot' })

const autoResume = { type: 'noeros.reboot', sessionId: 's_20261201T153040-3e861a', resumeRunId }
assert.deepEqual(parseRestartMessage(autoResume), autoResume)
assert.deepEqual(parseRestartMessage({ ...autoResume, resumeRequested: true }), { ...autoResume, resumeRequested: true })
assert.deepEqual(parseRestartMessage({ type: 'noeros.reboot', resumeRequested: true }), {
  type: 'noeros.reboot', resumeRequested: true,
})
assert.equal(parseRestartMessage({ ...autoResume, resumeRequested: 'true' }), undefined)
assert.equal(parseRestartMessage({ type: 'noeros.reboot', resumeRunId }), undefined)
assert.equal(parseRestartMessage({ ...autoResume, resumeRunId: true }), undefined)
assert.equal(parseRestartMessage({ ...autoResume, resumeRunId: '../other' }), undefined)
const checkpoint = { type: 'noeros.reboot', checkpointWorkspace: resolve('branch'), checkpointResume: true }
assert.deepEqual(parseRestartMessage(checkpoint), checkpoint)
assert.equal(parseRestartMessage({ ...checkpoint, checkpointWorkspace: '../branch' }), undefined)
assert.equal(parseRestartMessage({ ...checkpoint, sessionId: autoResume.sessionId }), undefined)
assert.equal(parseRestartMessage({ type: 'noeros.reboot', checkpointResume: true }), undefined)
assert.deepEqual(parseRestartMessage({ ...autoResume, checkpointVisited: ['A'.repeat(40), 'a'.repeat(40)] }), {
  ...autoResume, checkpointVisited: ['a'.repeat(40)],
})
assert.equal(parseRestartMessage({ ...autoResume, checkpointVisited: ['../branch'] }), undefined)
