import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  MAX_CALL_BYTES, MAX_CAPTURE_BYTES, insideWorkspace, ownStateReason, resolveTarget, samePath, storePaths, withStoreLock,
  type CheckpointLog, type CheckpointStore, type FileState,
} from '@noeros/checkpoints'
import type { SqliteJournal } from '@noeros/journal'
import type { Json, ModelHandle } from '@noeros/node'
import { renamedStatePath } from '@noeros/session'
import type { RuntimeServices } from '@noeros/runtime'
import type { RuntimeConfig } from './config.ts'

type ToolEvent = {
  name: string
  arguments: Json
  outcome: { kind: 'result'; value: Json } | { kind: 'error'; value: string }
}
type Change = { kind: 'remove'; path: string } | {
  kind: 'write'; path: string; content: string; executable: boolean
}

const CALLS_PER_CHECKPOINT = 5
const FILE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'move', 'mkdir'])

interface PendingCheckpoint {
  contextId: string
  tools: ToolEvent[]
  captures: (number | undefined)[]
  narration: string
  fileNarration: string
}

export interface CheckpointBranchRequest {
  checkpoint: string
  source: { sessionId: string } | { runId: string }
  reason: string
  continuation?: string
  originalSessionId?: string
  visitedCheckpoints?: readonly string[]
  model?: ModelHandle
  worktreeParent?: string
}

interface BranchMetadata {
  schemaVersion: 1
  id: string
  source: string
  checkpoint: string
  contextId: string
  handoff: string
  store: string
  continuation?: string
  originalSessionId?: string
  visitedCheckpoints?: readonly string[]
}

export interface CheckpointBranch {
  sessionId: string
  checkpoint: string
  workspace: string
  runtimeConfig: RuntimeConfig
  restoredContext: { messages: readonly Json[]; handoff: string }
  continuation?: string
  originalSessionId?: string
  visitedCheckpoints: readonly string[]
}

export interface CheckpointSummary {
  checkpoint: string
  complete: boolean
  title?: string
  tools: readonly string[]
  fileGaps: readonly string[]
}

export interface CheckpointBranchSummary {
  id: string
  checkpoint: string
  workspace: string
  handoff: string
}

async function readBranchMetadata(workspace: string): Promise<BranchMetadata> {
  let content: string
  try {
    content = await readFile(join(workspace, '.noeros', 'branch.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    content = await readFile(join(workspace, '.z1', 'branch.json'), 'utf8')
  }
  return branchMetadata(JSON.parse(content) as Json)
}

function branchMetadata(value: Json): BranchMetadata {
  const raw = object(value)
  const visited = raw?.['visitedCheckpoints']
  if (raw?.['schemaVersion'] !== 1 || typeof raw['id'] !== 'string'
    || !/^branch-[a-f0-9-]{36}$/.test(raw['id'])
    || typeof raw['source'] !== 'string' || typeof raw['checkpoint'] !== 'string' || !/^[a-f\d]{40}$/i.test(raw['checkpoint'])
    || typeof raw['contextId'] !== 'string' || typeof raw['handoff'] !== 'string'
    || typeof raw['store'] !== 'string'
    || (raw['continuation'] !== undefined && typeof raw['continuation'] !== 'string')
    || (raw['originalSessionId'] !== undefined && typeof raw['originalSessionId'] !== 'string')
    || (visited !== undefined && !isCheckpointList(visited))) {
    throw new Error('invalid checkpoint branch metadata')
  }
  return {
    schemaVersion: 1, id: raw['id'], source: raw['source'], checkpoint: raw['checkpoint'],
    contextId: raw['contextId'], handoff: raw['handoff'], store: raw['store'],
    ...(raw['continuation'] === undefined ? {} : { continuation: raw['continuation'] }),
    ...(raw['originalSessionId'] === undefined ? {} : { originalSessionId: raw['originalSessionId'] }),
    ...(visited === undefined ? {} : { visitedCheckpoints: visited }),
  }
}

function isCheckpointList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 128
    && value.every((id: unknown) => typeof id === 'string' && /^[a-f\d]{40}$/i.test(id))
}

function object(value: Json | undefined): Record<string, Json> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function shortTitle(text: Json | undefined): string {
  if (typeof text !== 'string') return ''
  const line = text.split(/\r?\n/).map((item) => item
    .replace(/^\s*(?:#{1,6}\s+|[-*•]\s+)?/, '')
    .replace(/[*`]/g, '')
    .replace(/\p{C}/gu, ' ')
    .trim())
    .find((item) => item.length >= 12 && /\p{L}/u.test(item) && !item.startsWith('http'))
  if (line === undefined) return ''
  const sentence = line.split(/(?<=[.!?])\s/, 1)[0] ?? line
  const chars = Array.from(sentence)
  if (chars.length <= 96) return sentence
  const head = chars.slice(0, 95).join('')
  const boundary = head.lastIndexOf(' ')
  return `${boundary > 65 ? head.slice(0, boundary) : head}…`
}

function checkpointTitle(batch: PendingCheckpoint, finalText?: Json): string {
  const caption = shortTitle(finalText) || batch.fileNarration || batch.narration
  if (caption !== '') return caption
  const fileCalls = batch.tools.filter((tool) => FILE_TOOLS.has(tool.name) && tool.outcome.kind === 'result')
  const files = [...new Set(fileCalls.flatMap((tool) => {
    const path = object(tool.arguments)?.['path']
    const leaf = typeof path === 'string' ? path.split(/[\\/]/).at(-1)?.replace(/\p{C}/gu, '') : undefined
    return leaf ? [leaf] : []
  }))]
  if (files.length > 0) return shortTitle(`Updated ${files.slice(0, 3).join(', ')}`) || `Updated ${files[0]}`
  const names = [...new Set(batch.tools.map((tool) => tool.name))]
  return shortTitle(`Tools: ${names.slice(0, 4).join(', ')}`) || `Tools: ${names[0] ?? 'workspace'}`
}

function hash(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

/** The identifier points at the Noeros journal event that holds the exact loop transcript. */
export function readCheckpointContext(journal: SqliteJournal, contextId: string): Json[] | undefined {
  let locator: unknown
  try {
    locator = JSON.parse(contextId)
  } catch {
    return undefined
  }
  if (!Array.isArray(locator) || locator.length !== 2) return undefined
  const [runId, seq] = locator as [unknown, unknown]
  if (typeof runId !== 'string' || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return undefined
  const event = journal.ownedEvent(runId, seq)
  const value = event?.type === 'node.completed' && event.nodeId === 'thenMsgs' ? event.outputs['value'] : undefined
  return Array.isArray(value) ? value : undefined
}

function binaryPath(env: Record<string, string | undefined>): string | undefined {
  const explicit = env['NOEROS_CHECKPOINT_STORE_BIN'] ?? env['Z1_CHECKPOINT_STORE_BIN']
  if (explicit !== undefined) {
    if (!isAbsolute(explicit)) return undefined
    return explicit
  }
  const extension = process.platform === 'win32' ? '.exe' : ''
  for (const name of ['noeros-checkpoint-store', 'z1-checkpoint-store']) {
    const binary = name + extension
    const installed = join(dirname(process.execPath), binary)
    const sourceBuild = fileURLToPath(new URL(`../../checkpoints/native/target/release/${binary}`, import.meta.url))
    if (existsSync(installed)) return installed
    if (existsSync(sourceBuild)) return sourceBuild
  }
  return undefined
}

function command(binary: string, directory: string, request: object): Promise<unknown> {
  return new Promise((respond, reject) => {
    const child = spawn(binary, [directory], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], cwd: dirname(binary) })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let outputSize = 0
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('checkpoint store timed out'))
    }, 15_000)
    timer.unref()
    child.on('error', reject)
    child.stdin.on('error', reject)
    const collect = (target: Buffer[], chunk: Buffer) => {
      outputSize += chunk.length
      if (outputSize > MAX_CALL_BYTES) {
        child.kill()
        reject(new Error('checkpoint store response exceeded limit'))
        return
      }
      target.push(chunk)
    }
    child.stdout.on('data', (chunk: Buffer) => collect(stdout, chunk))
    child.stderr.on('data', (chunk: Buffer) => collect(stderr, chunk))
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(Buffer.concat(stderr).toString('utf8').trim() || `checkpoint store exited with ${String(code)}`))
        return
      }
      try {
        respond(JSON.parse(Buffer.concat(stdout).toString('utf8')) as unknown)
      } catch (error) {
        reject(error)
      }
    })
    child.stdin.end(JSON.stringify(request))
  })
}

async function directoryAt(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
  })
  if (!(await lstat(path)).isDirectory()) throw new Error('checkpoint directory must be a real directory')
}

async function captureFiles(
  store: CheckpointStore,
  captures: readonly (number | undefined)[],
): Promise<{ changes: Change[]; fileGaps: string[] }> {
  const changes: Change[] = []
  const gaps = new Set<string>()
  const paths = storePaths(store.workspace)
  const states = new Map<string, FileState | null>()
  for (const number of captures) {
    const manifest = number === undefined ? undefined : (await store.describe(number))?.manifest
    if (manifest === undefined || manifest.state === 'open') {
      gaps.add('tool mutation capture was unavailable')
      continue
    }
    if (manifest.notes.length > 0 || manifest.files.length === 0) {
      gaps.add(`file coverage is incomplete for ${manifest.tool}`)
    }
    for (const file of manifest.files) {
      states.set(file.path, file.note === undefined ? file.after : null)
      if (file.to !== undefined) states.set(file.to, file.note === undefined && file.before.kind === 'file'
        && file.after?.kind === 'absent' && file.before.sha256 !== undefined ? file.before : null)
    }
  }

  let copied = 0
  for (const [path, state] of states) {
    try {
      const target = await resolveTarget(paths, path)
      if (!samePath(target.absolute, resolve(store.workspace, path))
        || await ownStateReason(paths, target.absolute) !== undefined
        || path.split('/').some((part) => part.toLowerCase() === '.git')) throw new Error('protected path')
      const info = await lstat(target.absolute).catch((error: unknown) => {
        if (isMissing(error)) return undefined
        throw error
      })
      if (state?.kind === 'absent' && info === undefined) {
        changes.push({ kind: 'remove', path })
        continue
      }
      if (state?.kind !== 'file' || !info?.isFile() || state.size !== info.size
        || state.size > MAX_CAPTURE_BYTES || copied + state.size > MAX_CALL_BYTES
        || Math.round(info.mtimeMs) !== state.mtimeMs) throw new Error('file state unavailable')
      const file = await open(target.absolute, 'r')
      try {
        const current = await file.stat()
        if (current.ino !== info.ino || current.dev !== info.dev || current.size !== info.size
          || current.mtimeMs !== info.mtimeMs) throw new Error('file changed during capture')
        const content = Buffer.allocUnsafe(state.size + 1)
        let size = 0
        while (size < content.length) {
          const { bytesRead } = await file.read(content, size, content.length - size, size)
          if (bytesRead === 0) break
          size += bytesRead
        }
        const after = await file.stat()
        if (size !== state.size || after.size !== current.size || after.mtimeMs !== current.mtimeMs
          || (state.sha256 !== undefined && hash(content.subarray(0, size)) !== state.sha256)) {
          throw new Error('file changed during capture')
        }
        copied += size
        changes.push({
          kind: 'write', path, content: content.subarray(0, size).toString('base64'),
          executable: process.platform !== 'win32' && (info.mode & 0o111) !== 0,
        })
      } finally {
        await file.close()
      }
    } catch {
      gaps.add(`file state unavailable for ${path}`)
    }
  }
  return { changes, fileGaps: [...gaps] }
}

export function createCheckpointHistory(options: {
  store: CheckpointStore
  journal: SqliteJournal
  env: Record<string, string | undefined>
  log: CheckpointLog
  config: RuntimeConfig
}) {
  const { store, journal, log, config } = options
  const binary = binaryPath(options.env)
  if (binary === undefined) {
    if ((options.env['NOEROS_CHECKPOINT_STORE_BIN'] ?? options.env['Z1_CHECKPOINT_STORE_BIN']) !== undefined) {
      log('warn', 'checkpoint history: NOEROS_CHECKPOINT_STORE_BIN must be an absolute path')
    }
    return undefined
  }
  const ownedDirectory = join(store.root, 'history.git')
  const directory = config.checkpointHistory?.directory ?? ownedDirectory
  const excluded = [
    config.dbPath, `${config.dbPath}-wal`, `${config.dbPath}-shm`, `${config.dbPath}-journal`,
    config.modulesPath, config.graphsPath, config.templatesPath, options.env['Z1_CHECKPOINT_KEY'],
  ].filter((path): path is string => path !== undefined && isAbsolute(path) && insideWorkspace(store.workspace, path))
    .map((path) => relative(store.workspace, path).split(sep).join('/'))
    .filter((path) => path !== '')
  let opening: Promise<void> | undefined
  const workspace = async () => {
    if (directory !== ownedDirectory) {
      if (!(await lstat(directory)).isDirectory()) throw new Error('checkpoint store must be a real directory')
      return
    }
    await directoryAt(dirname(store.root))
    await directoryAt(store.root)
    await writeFile(join(store.root, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 })
      .catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
    await withStoreLock({ path: join(store.root, 'history-init.lock') }, async () => {
      const status = await lstat(directory).catch((error: unknown) => {
        if (isMissing(error)) return undefined
        throw error
      })
      if (status === undefined) await command(binary, directory, { operation: 'init' })
      else if (!status.isDirectory()) throw new Error('checkpoint store must be a real directory')
    })
  }
  const openStore = () => opening ??= workspace().catch((error: unknown) => {
    opening = undefined
    throw error
  })

  function streamFor(source: CheckpointBranchRequest['source']): string {
    if ('runId' in source) return hash(`run:${source.runId}`)
    if (source.sessionId === config.checkpointHistory?.sessionId) return source.sessionId
    return hash(`session:${source.sessionId}`)
  }

  async function list(source: CheckpointBranchRequest['source'], limit: number): Promise<readonly CheckpointSummary[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('checkpoint limit must be 1–100')
    if (!existsSync(directory)) return []
    await openStore()
    const rows = await command(binary!, directory, { operation: 'log', stream: streamFor(source), limit, summary: true })
    if (!Array.isArray(rows)) throw new Error('invalid checkpoint list')
    return rows as CheckpointSummary[]
  }

  const defaultParent = join(homedir(), '.noeros', 'worktrees')

  async function listBranches(): Promise<readonly CheckpointBranchSummary[]> {
    const entries = await readdir(defaultParent, { withFileTypes: true }).catch((error: unknown) => {
      if (isMissing(error)) return []
      throw error
    })
    const branches: CheckpointBranchSummary[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('branch-')) continue
      const folder = join(defaultParent, entry.name)
      try {
        const metadata = await readBranchMetadata(folder)
        if (samePath(renamedStatePath(metadata.store, store.workspace), directory)) {
          branches.push({ id: metadata.id, checkpoint: metadata.checkpoint, workspace: folder, handoff: metadata.handoff })
        }
      } catch {
        // A different or unfinished workspace is not a selectable branch.
      }
    }
    return branches.sort((a, b) => a.id.localeCompare(b.id))
  }

  const forRun = (sessionId: string | undefined) => {
    const captures: (number | undefined)[] = []
    const results = new Map<string, { value: Json; isError: boolean }>()
    let active = false
    let lostStep = false
    let lastError: string | undefined
    let groupOpen = false
    let pending: PendingCheckpoint | undefined

    function report(error: unknown): void {
      lostStep = true
      const message = error instanceof Error ? error.message : String(error)
      if (message !== lastError) log('warn', `checkpoint history: ${message}`)
      lastError = message
    }

    async function flush(runId: string, finalText?: Json): Promise<void> {
      const batch = pending
      pending = undefined
      if (batch === undefined) return
      const { contextId, tools, captures: group } = batch
      const title = checkpointTitle(batch, finalText)
      try {
        await openStore()
        const stream = streamFor(sessionId ? { sessionId } : { runId })
        const head = await command(binary!, directory, { operation: 'head', stream })
        if (head !== null && typeof head !== 'string') throw new Error('invalid checkpoint stream head')
        const append = { operation: 'append', stream, expected: head }
        const previousGap = lostStep ? ['a previous tool group was not saved'] : []
        const step = { contextId, title, tools, fileGaps: previousGap }
        try {
          await command(binary!, directory, {
            ...append, step, changes: [], workspace: store.workspace, excluded,
          })
        } catch (error) {
          const { changes, fileGaps } = await captureFiles(store, group)
          const gap = error instanceof Error ? error.message : String(error)
          await command(binary!, directory, {
            ...append, step: { ...step, fileGaps: [...previousGap, ...fileGaps, `workspace snapshot unavailable: ${gap}`] },
            changes,
          })
        }
        lastError = undefined
      } catch (error) {
        report(error)
      }
    }

    const onJournalEvent: NonNullable<RuntimeServices['onJournalEvent']> = async (event, eventJournal) => {
      if (eventJournal !== journal) return
      if (event.type === 'run.started' || event.type === 'run.resumed') {
        active = journal.getRun(event.runId)?.graphId === 'agent.loop'
        return
      }
      if (!active) return
      if (event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.cancelled') {
        if (!groupOpen) await flush(event.runId, event.type === 'run.completed' ? event.outputs['output'] : undefined)
        pending = undefined
        captures.length = 0
        results.clear()
        groupOpen = false
        active = false
        return
      }
      if (event.type === 'node.started' && event.nodeId === 'toolMap' && /^loop\/\d+\/toolMap$/.test(event.path)) {
        groupOpen = true
      }
      if (event.type !== 'node.completed') return
      if (event.nodeId === 'mapCall' && /^loop\/\d+\/toolMap\/\d+\/mapCall$/.test(event.path)) {
        results.set(event.path, { value: event.outputs['result'] ?? null, isError: event.outputs['isError'] === true })
        return
      }
      if (event.nodeId !== 'thenMsgs' || !/^loop\/\d+\/thenMsgs$/.test(event.path)) return
      const group = captures.splice(0)
      groupOpen = false
      try {
        const context = event.outputs['value']
        const assistant = Array.isArray(context)
          ? object(context.findLast((message) => object(message)?.['role'] === 'assistant'))
          : undefined
        const calls = assistant?.['toolCalls']
        if (!Array.isArray(calls) || calls.length === 0) return
        const prefix = event.path.slice(0, -'thenMsgs'.length)
        const tools = calls.map<ToolEvent>((call, index) => {
          const input = object(call)
          const name = input?.['name']
          const result = results.get(`${prefix}toolMap/${String(index)}/mapCall`)
          if (typeof name !== 'string' || result === undefined) throw new Error('missing completed tool call')
          return {
            name, arguments: input?.['arguments'] ?? null,
            outcome: result.isError
              ? { kind: 'error', value: String(object(result.value)?.['error'] ?? result.value) }
              : { kind: 'result', value: result.value },
          }
        }).filter((tool) => tool.name !== 'checkpoint')
        if (tools.length === 0) return
        const contextId = JSON.stringify([event.runId, journal.lastOwnedSeq(event.runId)])
        const narration = shortTitle(assistant?.['content'])
        pending ??= { contextId, tools: [], captures: [], narration: '', fileNarration: '' }
        pending.contextId = contextId
        pending.tools.push(...tools)
        pending.captures.push(...group)
        if (narration !== '') {
          pending.narration = narration
          if (tools.some((tool) => FILE_TOOLS.has(tool.name))) pending.fileNarration = narration
        }
        if (pending.tools.length >= CALLS_PER_CHECKPOINT) await flush(event.runId)
      } catch (error) {
        pending = undefined
        report(error)
      } finally {
        results.clear()
      }
    }
    return {
      onCapture: (number: number | undefined) => { if (active) captures.push(number) },
      onJournalEvent,
    }
  }

  function branchContext(metadata: BranchMetadata): CheckpointBranch['restoredContext'] {
    if (!samePath(renamedStatePath(metadata.store, store.workspace), directory)) throw new Error('branch belongs to a different checkpoint store')
    const messages = readCheckpointContext(journal, metadata.contextId)
    if (messages === undefined) throw new Error('the checkpoint context is unavailable in the Noeros journal')
    return { messages, handoff: metadata.handoff }
  }

  function openBranch(
    workspace: string, metadata: BranchMetadata, restoredContext: CheckpointBranch['restoredContext'],
  ): CheckpointBranch {
    return {
      sessionId: metadata.id,
      checkpoint: metadata.checkpoint,
      workspace,
      runtimeConfig: {
        ...config,
        cwd: workspace,
        graphsPath: join(workspace, '.noeros', 'graphs'),
        templatesPath: join(workspace, '.noeros', 'templates'),
        checkpointHistory: { directory, sessionId: metadata.id },
      },
      restoredContext,
      ...(metadata.continuation === undefined ? {} : { continuation: metadata.continuation }),
      ...(metadata.originalSessionId === undefined ? {} : { originalSessionId: metadata.originalSessionId }),
      visitedCheckpoints: [...new Set([
        ...(metadata.visitedCheckpoints ?? []).map((id) => id.toLowerCase()), metadata.checkpoint.toLowerCase(),
      ])],
    }
  }

  async function fork(
    request: CheckpointBranchRequest,
    summarize?: (model: ModelHandle, narrative: string) => Promise<string>,
  ): Promise<CheckpointBranch> {
    const reason = request.reason.trim()
    if (reason === '') throw new Error('checkpoint branch requires a reason')
    const checkpoint = request.checkpoint.toLowerCase()
    if (!/^[a-f\d]{40}$/.test(checkpoint)) throw new Error('invalid checkpoint ID')
    const visited = request.visitedCheckpoints ?? []
    if (!isCheckpointList(visited)) throw new Error('invalid checkpoint history for the current task')
    const prior = new Set(visited.map((id) => id.toLowerCase()))
    if (prior.has(checkpoint)) throw new Error('This task has already restored that checkpoint')
    if (prior.size >= 128) throw new Error('This task has reached the automatic checkpoint branch limit')
    await openStore()
    const source = streamFor(request.source)
    const plan = object(await command(binary!, directory, {
      operation: 'planFork', source, checkpoint,
    }) as Json)
    const sourceHead = plan?.['sourceHead']
    const contextId = plan?.['contextId']
    const headContextId = plan?.['headContextId']
    const laterSteps = plan?.['laterSteps']
    const recentOutcomes = plan?.['recentOutcomes']
    if (typeof sourceHead !== 'string' || typeof contextId !== 'string'
      || typeof headContextId !== 'string' || typeof laterSteps !== 'number' || !Array.isArray(recentOutcomes)) {
      throw new Error('invalid checkpoint branch plan')
    }
    const tail = laterSteps === 0 ? [] : (readCheckpointContext(journal, headContextId) ?? []).slice(-8)
      .map((message) => object(message))
      .filter((message) => message?.['role'] === 'assistant' && typeof message['content'] === 'string')
      .map((message) => String(message?.['content']).slice(0, 400))
      .filter(Boolean)
    const fact = `Reason: ${reason.slice(0, 2000)}\nThe previous branch completed ${String(laterSteps)} later tool groups.`
    const narrative = [fact, ...tail, ...recentOutcomes.filter((outcome): outcome is string => typeof outcome === 'string')]
      .join('\n').slice(0, 6500)
    let summary = ''
    if (request.model !== undefined && summarize !== undefined && laterSteps > 0) {
      try {
        summary = (await summarize(request.model, narrative)).trim().slice(0, 2200)
      } catch {
        // A provider failure can still hand off the recorded facts.
      }
    }
    const metadata: BranchMetadata = {
      schemaVersion: 1, id: `branch-${randomUUID()}`, source, checkpoint,
      contextId, handoff: summary === '' ? narrative.slice(0, 2200) : `${fact}\n${summary}`, store: directory,
      visitedCheckpoints: [...prior, checkpoint],
      ...(request.continuation === undefined ? {} : { continuation: request.continuation }),
      ...(request.originalSessionId === undefined ? {} : { originalSessionId: request.originalSessionId }),
    }
    const parent = request.worktreeParent ?? defaultParent
    if (!isAbsolute(parent)) throw new Error('branch parent path must be absolute')
    if (insideWorkspace(store.workspace, parent)) throw new Error('branch parent must be outside the current workspace')
    await mkdir(parent, { recursive: true, mode: 0o700 })
    if (insideWorkspace(await realpath(store.workspace), await realpath(parent))) {
      throw new Error('branch parent must be outside the current workspace')
    }
    // Resolve the context before materializing and publishing the branch.
    const restoredContext = branchContext(metadata)
    const value = object(await command(binary!, directory, {
      operation: 'fork', source, checkpoint, expected: sourceHead,
      stream: metadata.id, parent, metadata,
    }) as Json)
    const workspacePath = value?.['workspace']
    if (typeof workspacePath !== 'string') throw new Error('invalid checkpoint workspace')
    return openBranch(workspacePath, metadata, restoredContext)
  }

  async function reopen(workspacePath: string): Promise<CheckpointBranch> {
    if (!isAbsolute(workspacePath)) throw new Error('checkpoint workspace path must be absolute')
    const renamed = renamedStatePath(workspacePath, homedir())
    const workspace = existsSync(renamed) ? renamed : workspacePath
    const metadata = await readBranchMetadata(workspace)
    const branch = openBranch(workspace, metadata, branchContext(metadata))
    if (typeof await command(binary!, directory, { operation: 'head', stream: metadata.id }) !== 'string') {
      throw new Error('checkpoint branch does not exist')
    }
    return branch
  }

  return { forRun, list, listBranches, fork, reopen }
}
