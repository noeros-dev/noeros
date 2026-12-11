import { randomUUID } from 'node:crypto'

import type { Json, ToolSchema } from '@noeros/node'

import { ToolCreatorError } from './errors.ts'
import type { ToolProposalSummary } from './types.ts'

export const TOOL_INSTALL_NAME = 'tool.install'

export const toolInstallSchema: ToolSchema = {
  name: TOOL_INSTALL_NAME,
  description:
    'Install an existing Noeros Tool SDK folder in the workspace with {"path":"tools/example"}, or use {"proposalId":"…"} for a proposal returned by tool.create in this chat. An existing folder can contain tool.ts or the built dist/index.js and dist/tool.json. Its original name and version are used. Call it when the user wants the tool installed. Noeros shows the tool and its permissions in a confirmation prompt. On approval, a successful install automatically restarts Noeros and reopens the chat. Ask for no separate confirmation in chat. Never use the shell or reboot for this workflow.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    oneOf: [{ required: ['proposalId'] }, { required: ['path'] }],
    properties: {
      proposalId: { type: 'string', description: 'The proposalId from tool.create.' },
      path: { type: 'string', maxLength: 4096, description: 'An existing tool folder inside the current workspace.' },
    },
  },
}

type Installed = { name: string; version: string; path: string }
type Pending = { proposal: ToolProposalSummary; install: () => Promise<Installed> }

export interface ToolInstallSession {
  register(proposal: ToolProposalSummary, install: Pending['install']): string
  call(args: Json, prepareExisting?: (path: string) => Promise<Pending>): Promise<Json>
}

/** The console owns this state and provides a human-only confirmation channel. */
export function createToolInstallSession(options: {
  confirm: (proposal: Readonly<ToolProposalSummary>) => Promise<boolean>
  onInstalled: (installed: Installed) => void
}): ToolInstallSession {
  const pending = new Map<string, Pending>()
  let installing = false
  return {
    register(proposal, install) {
      const id = randomUUID()
      pending.set(id, { proposal, install })
      return id
    },
    async call(args, prepareExisting) {
      const input = args !== null && typeof args === 'object' && !Array.isArray(args)
        && Object.keys(args).length === 1 ? args : {}
      const id = input.proposalId
      const path = input.path
      if (typeof id !== 'string' && (typeof path !== 'string' || path.trim() === '' || path.length > 4096)) {
        throw new ToolCreatorError('invalid_request', 'tool.install requires exactly one of proposalId or path')
      }
      const proposal = typeof id === 'string' ? pending.get(id) : undefined
      if (typeof id === 'string' && proposal === undefined) {
        throw new ToolCreatorError('install_failed', 'no pending proposal with that ID in this chat')
      }
      if (installing) return { status: 'busy', text: 'An installation is already in progress.' }
      installing = true
      try {
        let selected: Pending
        if (typeof id === 'string' && proposal !== undefined) {
          pending.delete(id)
          selected = proposal
        } else {
          if (prepareExisting === undefined || typeof path !== 'string') {
            throw new ToolCreatorError('install_failed', 'Installing an existing tool folder is unavailable.')
          }
          selected = await prepareExisting(path)
        }
        if (!(await options.confirm(selected.proposal))) {
          return { status: 'declined', text: 'The user did not approve installation. Ask again only if the user requests it.' }
        }
        const installed = await selected.install()
        options.onInstalled(installed)
        return { status: 'installed', ...installed, text: 'Installed. Noeros will save this chat and restart. On resume, verify the installed version with tool.debug and use a suitable sample if the user authorized the tool’s effects.' }
      } finally {
        installing = false
      }
    },
  }
}
