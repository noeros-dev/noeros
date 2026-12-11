/**
 * The one place noeros-cli finds the noeros SDK.
 *
 * The CLI is a workspace tool, not a published package: it lives next to the
 * SDK instead of depending on it through node_modules. The old source imports
 * named an absolute home directory, which made the checkout unusable anywhere
 * else. This module resolves the checkout at runtime instead:
 *
 *   1. Z1_SDK_REPO
 *   2. a sibling ../noeros-sdk (the `noeros/noeros-sdk` + `noeros/noeros-cli`
 *      layout)
 *   3. a noeros-sdk directory under the current working directory
 *
 * The SDK must be installed and built (`pnpm install`, `pnpm build`);
 * the CLI loads the built lib/ packages so it does not typecheck the SDK on
 * every start. If the checkout moves, set Z1_SDK_REPO or keep the two folders
 * siblings.
 */

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import type { Runtime, RunHandle, Session, SessionStore, SessionSummary } from '@noeros/bootstrap'
import type { ChatMessage } from '@noeros/node'
import type { ApprovalService, RunEvent, RunResult, ToolService } from '@noeros/runtime'

const here = dirname(fileURLToPath(import.meta.url))

const candidates = (): string[] => {
  const values = [
    (process.env['NOEROS_SDK_REPO'] ?? process.env['Z1_SDK_REPO'])?.trim(),
    resolve(here, '..', 'noeros-sdk'),
    resolve(process.cwd(), 'noeros-sdk'),
  ]
  return values.filter((value): value is string => value !== undefined && value !== '')
}

const resolveSdkRoot = (): string => {
  for (const candidate of candidates()) {
    const root = resolve(candidate)
    if (
      existsSync(join(root, 'noeros', 'packages', 'bootstrap', 'lib', 'index.js')) &&
      existsSync(join(root, 'noeros', 'packages', 'subagent', 'lib', 'index.js'))
    ) {
      return root
    }
  }
  const tried = candidates().map((candidate) => `  ${resolve(candidate)}`).join('\n')
  throw new Error(
    [
      'noeros-sdk checkout not found or not built (bootstrap and subagent are required).',
      'Set NOEROS_SDK_REPO to the noeros-sdk root and run:',
      '  pnpm install',
      '  pnpm build',
      '',
      'Tried:',
      tried,
    ].join('\n'),
  )
}

export const SDK_ROOT = resolveSdkRoot()

/**
 * Point `tool.create` at a Tool SDK checkout when the caller has not.
 *
 * `Z1_TOOL_SDK_PATH` is the engine's documented lever, but the two checkouts are
 * siblings in this layout, so the common case should not need an environment
 * variable. Only an unset variable is filled in: an explicit value — including a
 * deliberately wrong one — is the caller's decision and is never overwritten.
 */
const resolveToolSdkPath = (): string => {
  const explicit = (process.env['NOEROS_TOOL_SDK_PATH'] ?? process.env['Z1_TOOL_SDK_PATH'])?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  const sibling = resolve(here, '..', 'noeros-tool-sdk')
  for (const candidate of [sibling, resolve(process.cwd(), 'noeros-tool-sdk')]) {
    if (existsSync(join(candidate, 'dist', 'index.js'))) {
      process.env['Z1_TOOL_SDK_PATH'] = candidate
      return candidate
    }
  }
  return ''
}

export const TOOL_SDK_ROOT = resolveToolSdkPath()

const load = async <T>(packageName: string): Promise<T> => {
  const file = join(SDK_ROOT, 'noeros', 'packages', packageName, 'lib', 'index.js')
  return (await import(pathToFileURL(file).href)) as T
}

const bootstrap = await load<typeof import('@noeros/bootstrap')>('bootstrap')
const agent = await load<typeof import('@noeros/agent')>('agent')
const runtime = await load<typeof import('@noeros/runtime')>('runtime')
const graph = await load<typeof import('@noeros/graph')>('graph')
const subagent = await load<typeof import('@noeros/subagent')>('subagent')
const node = await load<typeof import('@noeros/node')>('node')
const nodeHost = await load<typeof import('@noeros/node-host')>('node-host')
const mcp = await load<typeof import('@noeros/mcp')>('mcp')
const installedTools = await load<typeof import('@noeros/installed-tools')>('installed-tools')

export const { createRuntime, loadRuntimeConfig } = bootstrap
export const { buildAgentGraph } = agent
export const { runGraph } = runtime
export const {
  checkImageParts, isVisionModel, MAX_IMAGE_BYTES, MAX_IMAGES_PER_TURN, MAX_TURN_IMAGE_BYTES, visionRefusal,
} = node
export const { baseProcessEnv, readImageBytes, readImageFile } = nodeHost
export const { McpSession, mapToolResult } = mcp
export type { McpServerSpec } from '@noeros/mcp'
export const { graphDigest } = graph
export const { SessionClearedError, SessionTooNewError, createSessionStore, findRepoRoot } = bootstrap
export const { resolveSessionRoot } = bootstrap
export const { createToolInstallSession } = bootstrap
export const { loadZ2q } = installedTools
export const { discoverSkills, emptySkillSurface, renderSkillResult } = bootstrap
export const {
  SUBAGENT_TOOL_NAME,
  SubagentError,
  SubagentGrantError,
  createSubagentTool,
  denyApprovalService,
  resolveToolGrant,
  restrictToolService,
  subagentBudgetFor,
  subagentToolSchema,
  withSubagentTool,
} = subagent

export type { Runtime, RunHandle, Session, SessionStore, SessionSummary, SkillRecord } from '@noeros/bootstrap'
export type { CheckpointBranch, CheckpointBranchSummary, CheckpointSummary } from '@noeros/bootstrap'
export type { ToolInstallSession } from '@noeros/bootstrap'
export type { ChatMessage, ImagePart, Json, ModelHandle } from '@noeros/node'
export type { ApprovalService, ArtifactService, RunEvent, RunResult, ToolService } from '@noeros/runtime'
export type {
  SubagentBackgroundResult,
  SubagentCallGuard,
  SubagentErrorCode,
  SubagentGrantErrorCode,
  SubagentHost,
  SubagentInventory,
  SubagentLaunch,
  SubagentRunHandle,
  SubagentRunOverrides,
  SubagentTool,
  SubagentToolOptions,
  SubagentToolResult,
} from '@noeros/subagent'
