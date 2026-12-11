import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkpointContinuation, selectCheckpoint, withCheckpointTool } from '../checkpoints.ts'
import type { CheckpointSummary, RunHandle } from '../sdk.ts'

const row = (character: string, complete = true): CheckpointSummary =>
  ({ checkpoint: character.repeat(40), complete, tools: ['write'], fileGaps: [] })

test('checkpoint fork uses the relative positions it showed before its list was recorded', async () => {
  const before = [row('a'), row('b'), row('c', false)]
  let current = before
  const forks: string[] = []
  let modelCalls = 0
  const inner: RunHandle['services']['tools'] = { list: async () => [], call: async () => 'ordinary tool' }
  const llm: RunHandle['services']['llm'] = {
    async chat() {
      modelCalls += 1
      return { message: { role: 'assistant', content: 'ordinary response' }, toolCalls: [], stopReason: 'stop' }
    },
  }
  const wrapper = withCheckpointTool(inner, llm, {
    list: async () => current,
    async fork(id, reason, continuation) {
      assert.equal(reason, 'try the grid layout')
      assert.equal(continuation, 'finish the site')
      forks.push(id)
    },
  }, 'finish the site')
  await wrapper.tools.call('checkpoint', { action: 'list' })
  current = [row('d'), ...before]
  await assert.rejects(wrapper.tools.call('checkpoint', { action: 'fork', steps: 2, reason: 'partial' }), /file gaps/)
  assert.equal(await wrapper.tools.call('read', {}), 'ordinary tool')
  await wrapper.tools.call('checkpoint', { action: 'fork', steps: 1, reason: 'try the grid layout' })
  assert.deepEqual(forks, ['b'.repeat(40)])
  await assert.rejects(wrapper.tools.call('write', {}), /branch is opening/)
  const result = await wrapper.llm.chat({ messages: [], model: { provider: 'mock', model: 'test' } })
  assert.equal(result.stopReason, 'stop')
  assert.equal(modelCalls, 0)
  assert.throws(() => selectCheckpoint([row('a'), { ...row('a'), checkpoint: 'a'.repeat(39) + 'b' }], 'aaaaaaaa'), /ambiguous/)
  assert.match(checkpointContinuation('/workspace', 'зміни дизайн'), /зміни дизайн/)
})

test('a resumed task rejects any previously restored checkpoint and stops if the model retries', async () => {
  let modelCalls = 0
  let stops = 0
  const inner: RunHandle['services']['tools'] = { list: async () => [], call: async () => 'ordinary tool' }
  const llm: RunHandle['services']['llm'] = {
    async chat() {
      modelCalls += 1
      return { message: { role: 'assistant', content: 'continue locally' }, toolCalls: [], stopReason: 'stop' }
    },
  }
  const wrapper = withCheckpointTool(inner, llm, {
    visitedCheckpoints: [row('a').checkpoint, row('b').checkpoint],
    list: async () => [row('b'), row('a'), row('c')],
    async fork() { assert.fail('a previously restored checkpoint was reopened') },
  }, 'finish the site', () => { stops += 1 })
  assert.match(JSON.stringify(await wrapper.tools.call('checkpoint', { action: 'list' })), /alreadyRestored/)
  const attempt = { action: 'fork', checkpoint: row('a').checkpoint.toUpperCase(), reason: 'try the same checkpoint' }
  assert.match(JSON.stringify(await wrapper.tools.call('checkpoint', attempt)), /already_restored/)
  assert.equal(await wrapper.tools.call('read', {}), 'ordinary tool')
  const request = { messages: [], model: { provider: 'mock', model: 'test' } }
  assert.equal((await wrapper.llm.chat(request)).message.content, 'continue locally')
  assert.match(JSON.stringify(await wrapper.tools.call('checkpoint', { ...attempt, checkpoint: 'aaaaaaa' })), /already_restored/)
  assert.equal((await wrapper.llm.chat(request)).message.content, '')
  assert.equal(modelCalls, 1)
  assert.equal(stops, 1)
})
