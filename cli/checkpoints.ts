import type { CheckpointSummary, RunHandle } from './sdk.ts'
import type { ToolSchema } from './tool-state.ts'

export const CHECKPOINT_TOOL_NAME = 'checkpoint'
export const CHECKPOINT_CONTINUATION_ROW = '◷ Checkpoint branch opened · continuing work'
export const CHECKPOINT_CONTINUATION_PREFIX = 'The checkpoint branch is already open and the files and context were restored.'

export function checkpointContinuation(workspace: string, request?: string): string {
  const instructions = `${CHECKPOINT_CONTINUATION_PREFIX} Any rewind in the user request has already been carried out. The current workspace is ${JSON.stringify(workspace)}. Continue the task here along a different approach. Use the handoff as evidence, and apply the requested change of direction. Reply in the language of the current user request.`
  return request === undefined || request.trim() === '' ? instructions : `${instructions}\n\nCurrent user request:\n${request}`
}

export const checkpointSchema: ToolSchema = {
  name: CHECKPOINT_TOOL_NAME,
  description: 'List named checkpoints for this conversation or branch from one to continue in an isolated workspace. Choose a checkpoint with complete=true that has not been restored for this task. When the user asks to go back, use the best matching ready checkpoint directly. You can also fork when a failed approach is best abandoned. Give a reason and the change of approach. Noeros resumes the task automatically after the fork.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'fork'] },
      checkpoint: { type: 'string', description: 'Checkpoint ID or unambiguous prefix from list.' },
      steps: { type: 'integer', minimum: 0, maximum: 99, description: 'Alternative to checkpoint. Count back from the latest completed checkpoint (0 means latest).' },
      reason: { type: 'string', description: 'Why this branch is needed and what to try next, in the user’s language.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
}

export interface CheckpointControls {
  visitedCheckpoints?: readonly string[]
  list(): Promise<readonly CheckpointSummary[]>
  fork(checkpoint: string, reason: string, continuation?: string): Promise<void>
}

export function selectCheckpoint(rows: readonly CheckpointSummary[], selector: string | number): CheckpointSummary {
  const matches = typeof selector === 'number'
    ? [rows[selector]].filter((entry): entry is CheckpointSummary => entry !== undefined)
    : rows.filter((entry) => entry.checkpoint.startsWith(selector.toLowerCase()))
  if (matches.length !== 1) throw new Error(matches.length === 0 ? 'Checkpoint not found' : 'Checkpoint prefix is ambiguous')
  const entry = matches[0]!
  if (!entry.complete) throw new Error('This checkpoint has file gaps. Choose one marked ready.')
  return entry
}

export function withCheckpointTool(
  tools: RunHandle['services']['tools'],
  llm: RunHandle['services']['llm'],
  controls: CheckpointControls | undefined,
  userRequest: string,
  onRepeatedFork?: () => void,
): { tools: typeof tools; llm: typeof llm } {
  if (controls === undefined) return { tools, llm }
  let switched = false
  let loopStopped = false
  let listed: readonly CheckpointSummary[] | undefined
  const visited = new Set(controls.visitedCheckpoints?.map((id) => id.toLowerCase()))
  const blocked = new Set<string>()
  return {
    tools: {
      ...tools,
      async call(name, args) {
        if (switched) throw new Error('The checkpoint branch is opening. Continue in its workspace.')
        if (loopStopped) throw new Error('The repeated checkpoint fork stopped this turn.')
        if (name !== CHECKPOINT_TOOL_NAME) return await tools.call(name, args)
        if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new Error('checkpoint requires an argument object')
        if (args['action'] === 'list') {
          listed = await controls.list()
          return { checkpoints: listed.slice(0, 30).map((row, steps) => ({
            checkpoint: row.checkpoint, steps, complete: row.complete,
            ...(row.title ? { title: row.title } : {}),
            ...(visited.has(row.checkpoint.toLowerCase()) ? { alreadyRestored: true } : {}),
            tools: [...row.tools], fileGaps: [...row.fileGaps],
          })) }
        }
        if (args['action'] !== 'fork') throw new Error('checkpoint.action must be list or fork')
        const id = args['checkpoint']
        const steps = args['steps']
        const reason = args['reason']
        const hasId = typeof id === 'string' && /^[a-f\d]{7,40}$/i.test(id)
        const hasSteps = typeof steps === 'number' && Number.isInteger(steps) && steps >= 0 && steps <= 99
        if (hasId === hasSteps || (id !== undefined && !hasId) || (steps !== undefined && !hasSteps)
          || typeof reason !== 'string' || reason.trim() === '' || reason.length > 1000) {
          throw new Error('checkpoint fork requires either a checkpoint ID or a step count (0–99) and a reason (1–1000 characters)')
        }
        const checkpoint = (hasId && id.length === 40 ? id
          : selectCheckpoint(listed ?? await controls.list(), hasId ? id : steps as number).checkpoint).toLowerCase()
        if (visited.has(checkpoint)) {
          if (blocked.has(checkpoint)) {
            loopStopped = true
            onRepeatedFork?.()
          }
          blocked.add(checkpoint)
          return {
            status: 'already_restored', checkpoint,
            message: 'This task has already restored this checkpoint. Keep working in the current workspace. Repeating the fork will stop this turn.',
          }
        }
        await controls.fork(checkpoint, reason.trim(), userRequest)
        switched = true
        return { status: 'branching', checkpoint }
      },
    },
    llm: {
      async chat(request, onDelta) {
        return switched || loopStopped
          ? { message: { role: 'assistant', content: '' }, toolCalls: [], stopReason: 'stop' }
          : await llm.chat(request, onDelta)
      },
    },
  }
}
