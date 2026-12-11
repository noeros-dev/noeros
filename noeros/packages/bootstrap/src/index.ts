export const PACKAGE = '@noeros/bootstrap'

export {
  DEFAULT_CONFIG,
  DEFAULT_DB_PATH,
  DEFAULT_GRAPHS_PATH,
  DEFAULT_MODULES_PATH,
  DEFAULT_TEMPLATES_PATH,
  loadRuntimeConfig,
} from './config.ts'
export type { LoadRuntimeConfigOptions, FsMode, RuntimeConfig } from './config.ts'
export { checkpointsEnabled, checkpointScope, withRunCheckpoints } from './checkpoints.ts'
export type { CheckpointRunFacts } from './checkpoints.ts'
export type { CheckpointBranch, CheckpointBranchRequest, CheckpointBranchSummary, CheckpointSummary } from './checkpoint-history.ts'
export { createLocalFsService } from './fs-local.ts'
export { createTemplateRegistry } from './templates.ts'
// The notice seam: a caller that owns a prompt (the console, a script) drains
// what finished and gets the text to put in the next turn's seed, with the
// claim-once order already inside. `createRuntime` uses the same seam.
export { takeBackgroundNotices } from './background-notice.ts'
export type { BackgroundNote } from './background-notice.ts'
export {
  PACKAGE as SESSION_PACKAGE,
  SESSION_SCHEMA_VERSION,
  SessionClearedError,
  SessionTooNewError,
  createSessionStore,
  findRepoRoot,
  migrateLegacyState,
  resolveSessionRoot,
} from '@noeros/session'
export type {
  AppendTurnOptions,
  CreateSessionStoreOptions,
  ListSessionsOptions,
  NewSessionInput,
  ResolvedSessionRoot,
  ResolveSessionRootOptions,
  Session,
  SessionMeta,
  SessionMetaPatch,
  SessionModel,
  SessionParent,
  SessionRootMode,
  SessionStore,
  SessionSummary,
} from '@noeros/session'
export { CassetteExportError, exportCassette, loadCassette } from './cassette.ts'
export { builtinRegistry, createRuntime } from './runtime.ts'
export type { RunHandle, RunOverrides, Runtime } from './runtime.ts'
export { createToolInstallSession } from '@noeros/tool-creator'
export type { ToolInstallSession } from '@noeros/tool-creator'
// A run's skills: the caller renders `handle.skills.skills` as the prompt
// section and cannot build a section for a run that has no `skill.load`.
export { createSkillSurface, discoverSkills, emptySkillSurface, renderSkillResult } from '@noeros/skills'
export type { SkillCatalog, SkillRecord, SkillSurface, SkillWarning } from '@noeros/skills'
// `z1-cli` reads `runtime.mcp` for the startup line and the five verbs, so the
// supervisor's own types belong here rather than behind a second import.
export { createMcpServers, loadMcpConfig } from '@noeros/mcp'
export type {
  McpConfig,
  McpConfigFile,
  McpProbeResult,
  McpServerSpec,
  McpServerStatus,
  McpServers,
} from '@noeros/mcp'
// `z1-cli` fires the three session-scoped events through `runtime.hooks` and
// prints its one-line config notes, so the layer's own types belong here rather
// than behind a second import.
export { createHooksService, hookContext, loadHooksConfig } from '@noeros/hooks'
export type {
  HookContext,
  HookEvent,
  HookEventResult,
  HookRunEntry,
  HookSpec,
  HooksConfig,
  HooksConfigFile,
  HooksService,
  SessionHookInputs,
} from '@noeros/hooks'
