import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rm, truncate, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildAgentGraph } from '@noeros/agent'
import { graphDigest } from '@noeros/graph'
import { SqliteJournal } from '@noeros/journal'
import type { ChatRequest, ToolSchema } from '@noeros/node'
import { runGraph } from '@noeros/runtime'
import { expect, test } from 'vitest'

import { readCheckpointContext } from '../src/checkpoint-history.ts'
import { createRuntime, loadRuntimeConfig } from '../src/index.ts'

const binary = process.env['Z1_CHECKPOINT_STORE_BIN']
const model = { provider: 'mock', model: 'mock-1' }
const tools: ToolSchema[] = ['write', 'read', 'failure'].map((name) => ({ name, parameters: {} }))

test.skipIf(binary === undefined)('records tool groups and resumes an older context in a separate checkpoint branch', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'z1-gix-history-'))
  const workspace = join(fixture, 'project')
  await mkdir(workspace)
  await mkdir(join(workspace, 'assets'))
  await writeFile(join(workspace, 'assets', 'style.css'), 'body { color: lime }')
  await writeFile(join(workspace, '.gitignore'), 'ignored.txt\n')
  await writeFile(join(workspace, 'ignored.txt'), 'ignored')
  await writeFile(join(workspace, '.env'), 'SECRET=test')
  const cache = join(workspace, 'unrelated', '.runtime')
  await mkdir(cache, { recursive: true })
  const oversized = join(cache, 'tool-cache.bin')
  await writeFile(oversized, '')
  await truncate(oversized, 17 * 1024 * 1024)
  const dbPath = join(workspace, 'runs.db')
  const runtime = await createRuntime(loadRuntimeConfig({
    cwd: workspace,
    env: {
      Z1_CHECKPOINT_STORE_BIN: binary,
      Z1_CHECKPOINT_KEY: join(workspace, 'checkpoint.key'),
      Z1_TOOL_CREATOR: '0',
      Z1_HOOKS: '0',
    },
    overrides: { dbPath, useMemory: false, useModules: false },
  }))
  const graph = buildAgentGraph({ model, tools })
  const root = join(workspace, '.noeros', 'checkpoints', 'history.git')
  const sessionId = 'weather-project'
  const stream = createHash('sha256').update(`session:${sessionId}`).digest('hex')
  const request = (input: object): unknown => JSON.parse(execFileSync(binary!, [root], {
    input: JSON.stringify(input), encoding: 'utf8', windowsHide: true,
  }))

  async function turn(runId: string, text: string): Promise<void> {
    runtime.journal.createRun({
      runId, graphId: graph.id, graphDigest: graphDigest(graph), status: 'running', createdAt: 0, updatedAt: 0,
    })
    const file = join(workspace, 'index.html')
    let call = 0
    const handle = await runtime.beginRun({
      runId,
      approval: { request: async () => ({ decision: 'allow' }) },
      hookContext: { sessionId },
      tools: {
        list: async () => tools,
        mutations: async (name) => name === 'write' ? [{ path: 'index.html', op: 'write' }] : [],
        call: async (name) => {
          if (name === 'failure') throw new Error('test failure')
          if (name === 'read') return await readFile(file, 'utf8')
          await writeFile(file, text)
          return 'saved'
        },
      },
      llm: {
        async chat() {
          const group = call++
          const turnTools = [
            [{ id: 'write', name: 'write', arguments: { text } }, { id: 'read', name: 'read', arguments: {} }],
            [{ id: 'failure', name: 'failure', arguments: {} },
              { id: 'read-again', name: 'read', arguments: {} }, { id: 'read-more', name: 'read', arguments: {} }],
            [{ id: 'tail', name: 'read', arguments: {} }],
          ][group]
          return { message: { role: 'assistant', content: group === 0 ? 'Оновлюю файли інтерфейсу' :
            turnTools ? 'Перевіряю результат' : 'Інтерфейс готовий до наступного етапу.' },
            toolCalls: turnTools ?? [], stopReason: turnTools ? 'tool_calls' : 'stop' }
        },
      },
    })
    try {
      const result = await runGraph({
        graph, runId, input: text, registry: handle.registry, services: handle.services, journal: runtime.journal,
      })
      expect(result.status, result.error).toBe('completed')
    } finally {
      await handle.dispose()
    }
  }

  try {
    await turn('first', 'first design')
    await writeFile(join(workspace, 'assets', 'style.css'), 'body { color: red }')
    await writeFile(join(workspace, 'server.js'), 'server setup')
    await turn('second', 'second design')
    const entries = request({ operation: 'log', stream, limit: 10 }) as {
      checkpoint: string
      parent: string | null
      step: { contextId: string; title: string; tools: unknown[]; fileGaps?: string[] }
    }[]
    expect(entries).toHaveLength(4)
    expect(entries[3]?.parent).toBeNull()
    expect(entries[1]?.parent).toBe(entries[2]?.checkpoint)
    expect(entries.map((entry) => entry.step.tools.length)).toEqual([1, 5, 1, 5])
    expect(entries[3]?.step.title).toBe('Оновлюю файли інтерфейсу')
    expect(entries[2]?.step.title).toBe('Інтерфейс готовий до наступного етапу.')
    expect(entries[3]?.step.tools.slice(0, 2)).toEqual([
      { name: 'write', arguments: { text: 'first design' }, outcome: { kind: 'result', value: 'saved' } },
      { name: 'read', arguments: {}, outcome: { kind: 'result', value: 'first design' } },
    ])
    expect(entries[3]?.step.tools[2]).toEqual(
      { name: 'failure', arguments: {}, outcome: { kind: 'error', value: 'test failure' } },
    )
    expect(entries.every((entry) => entry.step.fileGaps === undefined)).toBe(true)
    expect(request({ operation: 'readFile', checkpoint: entries[3]?.checkpoint, path: 'index.html' }))
      .toBe(Buffer.from('first design').toString('base64'))
    expect(request({ operation: 'readFile', checkpoint: entries[0]?.checkpoint, path: 'index.html' }))
      .toBe(Buffer.from('second design').toString('base64'))

    const reopened = new SqliteJournal(dbPath)
    try {
      const context = readCheckpointContext(reopened, entries[3]!.step.contextId)
      expect(context?.[0]).toMatchObject({ role: 'system' })
      expect(context?.slice(1, 5)).toMatchObject([
        { role: 'user', content: 'first design' },
        { role: 'assistant', content: 'Оновлюю файли інтерфейсу' },
        { role: 'tool', toolCallId: 'write' },
        { role: 'tool', toolCallId: 'read', content: 'first design' },
      ])
    } finally {
      reopened.close()
    }

    const checkpoint = entries[3]!.checkpoint
    const branch = await runtime.forkCheckpoint({
      source: { sessionId }, checkpoint, reason: 'Rework the interface before adding a server',
      worktreeParent: join(fixture, 'branches'),
    })
    expect(await readFile(join(branch.workspace, 'index.html'), 'utf8')).toBe('first design')
    expect(await readFile(join(branch.workspace, 'assets', 'style.css'), 'utf8')).toBe('body { color: lime }')
    for (const skipped of ['server.js', '.env', 'ignored.txt', 'runs.db', 'checkpoint.key', 'unrelated/.runtime']) {
      await expect(access(join(branch.workspace, skipped))).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect(await readFile(join(workspace, 'index.html'), 'utf8')).toBe('second design')
    expect(await readFile(join(workspace, 'server.js'), 'utf8')).toBe('server setup')
    const metadata = join(branch.workspace, '.noeros', 'branch.json')
    const oldMetadata = join(branch.workspace, '.z1', 'branch.json')
    await mkdir(join(branch.workspace, '.z1'))
    await writeFile(oldMetadata, JSON.stringify({
      ...JSON.parse(await readFile(metadata, 'utf8')),
      store: join(workspace, '.z1', 'checkpoints', 'history.git'),
    }))
    await unlink(metadata)
    await runtime.close()
    const sourceRuntime = await createRuntime(runtime.config)
    const reopenedBranch = await sourceRuntime.reopenCheckpointBranch(branch.workspace)
      .finally(() => sourceRuntime.close())
    expect(reopenedBranch.restoredContext).toEqual(branch.restoredContext)
    expect(reopenedBranch.visitedCheckpoints).toEqual([checkpoint])
    expect(branch.restoredContext.handoff).toContain('Rework the interface')
    expect(branch.restoredContext.handoff).toContain('test failure')

    const child = await createRuntime(reopenedBranch.runtimeConfig)
    await expect(access(metadata)).resolves.toBeUndefined()
    await expect(access(oldMetadata)).rejects.toMatchObject({ code: 'ENOENT' })
    try {
      await expect(child.forkCheckpoint({
        source: { sessionId: branch.sessionId }, checkpoint: checkpoint.toUpperCase(),
        reason: 'repeat the fork', visitedCheckpoints: reopenedBranch.visitedCheckpoints,
        worktreeParent: join(fixture, 'branches'),
      })).rejects.toThrow('already restored')
      const branchGraph = buildAgentGraph({ model, tools, restoredContext: reopenedBranch.restoredContext })
      const runId = 'branch-turn'
      child.journal.createRun({
        runId, graphId: branchGraph.id, graphDigest: graphDigest(branchGraph),
        status: 'running', createdAt: 0, updatedAt: 0,
      })
      let firstRequest: ChatRequest | undefined
      const handle = await child.beginRun({
        runId, hookContext: { sessionId: branch.sessionId }, approval: { request: async () => ({ decision: 'allow' }) },
        tools: {
          list: async () => tools,
          mutations: async () => [{ path: 'index.html', op: 'write' }],
          call: async () => {
            await writeFile(join(branch.workspace, 'index.html'), 'third design')
            return 'rewrote the interface'
          },
        },
        llm: {
          async chat(req) {
            if (firstRequest === undefined) {
              firstRequest = req
              return { message: { role: 'assistant', content: '' }, stopReason: 'tool_calls',
                toolCalls: [{ id: 'branch-write', name: 'write', arguments: {} }] }
            }
            return { message: { role: 'assistant', content: 'done' }, stopReason: 'stop', toolCalls: [] }
          },
        },
      })
      try {
        const output = await runGraph({
          graph: branchGraph, runId, input: 'Try another layout', registry: handle.registry,
          services: handle.services, journal: child.journal,
        })
        expect(output.status, output.error).toBe('completed')
      } finally {
        await handle.dispose()
      }
      const messages = firstRequest?.messages ?? []
      expect(messages.slice(0, branch.restoredContext.messages.length)).toEqual(branch.restoredContext.messages)
      expect(messages.at(-1)).toMatchObject({ role: 'user', content: 'Try another layout' })
      const branchEntries = request({ operation: 'log', stream: branch.sessionId, limit: 2 }) as { parent: string }[]
      expect(branchEntries[0]?.parent).toBe(checkpoint)
      expect(await readFile(join(workspace, 'index.html'), 'utf8')).toBe('second design')
      expect(await readFile(join(branch.workspace, 'index.html'), 'utf8')).toBe('third design')
    } finally {
      await child.close()
    }
  } finally {
    await runtime.close()
    await rm(fixture, { recursive: true, force: true })
  }
})
