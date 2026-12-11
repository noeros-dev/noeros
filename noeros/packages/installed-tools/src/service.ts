/**
 * The installed-tools decorator.
 *
 * the Tool SDK's `installTool` writes an approved tool to
 * `<workspace>/.noeros/tools/<name>/<version>/{approval.json,dist/*}`, and until
 * this service nothing in Noeros read that directory: a tool a person created with
 * `tool.create` and installed by hand could never be called by a run. Here
 * those tools join the run's inventory and answer their own names, each call
 * inside the Tool SDK's QuickJS sandbox with the capabilities its `approval.json`
 * records — the host policy in the options can only lower that ceiling, never
 * raise it.
 *
 * The service leaves installed bundles intact. Quarantine state lives beside
 * the tools directory. It caches nothing about the inventory, because a
 * cached copy is exactly the stale listing the next turn would show; the only
 * thing kept across calls is the loaded Tool SDK module itself.
 *
 * A broken tool never takes the inventory down: `list()` skips it with one
 * warning naming the tool and the code, and every other tool — plus everything
 * the run already had — is still advertised.
 *
 * @module @noeros/installed-tools/service
 */

import { existsSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { Json, ToolSchema } from '@noeros/node'
import type { ToolMutation, ToolService } from '@noeros/runtime'

import { InstalledToolError, installedToolErrorTap } from './errors.ts'
import { loadZ2q } from './port.ts'
import type { Z2qManifest, Z2qModule, Z2qRuntime, Z2qToolPackage } from './port.ts'

/** The switch the bootstrap reads; `0`/`false`/`off`/`no` disables. Default on. */
export const INSTALLED_TOOLS_ENV = 'Z1_INSTALLED_TOOLS'

/** Where `installTool` puts tools, relative to the workspace. */
const TOOLS_DIR = join('.noeros', 'tools')
const DEBUG = 'tool.debug'
const KILL = 'tool.kill'
const activeCalls = new Map<string, Set<AbortController>>()
const managementSchemas: readonly ToolSchema[] = [
  {
    name: DEBUG,
    description: 'Inspect versions, integrity, schema, grants and the last call status for an installed workspace tool. Use before making a repair proposal under the same name. An optional version selects an older version for inspection. This does not run the tool.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['name'],
      properties: { name: { type: 'string' }, version: { type: 'string' } },
    },
  },
  {
    name: KILL,
    description: 'Quarantine the current version of a broken installed workspace tool, with a short reason. Request cancellation of its running calls and block new calls to that version, including after restart. A newly approved higher version can run. For permanent uninstall, ask the user to use /tools delete.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['name', 'reason'],
      properties: { name: { type: 'string' }, reason: { type: 'string', maxLength: 300 } },
    },
  },
]

/** The levels every Noeros service logger takes (`ModuleServiceLogLevel`). */
export type InstalledToolLogLevel = 'debug' | 'info' | 'warn' | 'error'

/** What the decorator needs from its host. */
export interface InstalledToolServiceOptions {
  /** The tools the run already has; every name not installed here goes to it. */
  inner: ToolService
  /** Where installed tools live. Default `<workspace>/.noeros/tools`. */
  toolsDir?: string
  /** The workspace a tool runs against, absolute. */
  workspace: string
  /** Noeros Tool SDK checkout. Default: `Z1_TOOL_SDK_PATH`, else the sibling `../noeros-tool-sdk`. */
  sdkPath?: string
  /** Host ceiling over the manifest's `net.hosts`. Default `true` (the manifest decides). */
  net?: boolean | { hosts: readonly string[] }
  /**
   * Host env policy. Default `{ inherit: true, file: '.env' }`: only declared
   * names resolve, and the workspace's `.env` is read before `process.env`.
   */
  env?: false | { read?: Record<string, string>; inherit?: boolean }
  /**
   * Absolute directories owned by the running runtime (the CLI and SDK
   * checkouts, the agent home). A tool may never write into them, so an agent
   * cannot break the runtime it is running on.
   */
  protectedRoots?: readonly string[]
  log?: (level: InstalledToolLogLevel, message: string, data?: Json) => void
}

/**
 * Is the decorator enabled for this process?
 *
 * On by default, like `tool.create`: the point of the feature is that a tool a
 * person installed becomes callable without ceremony. `Z1_INSTALLED_TOOLS` set
 * to `0`, `false`, `off` or `no` (trimmed, any case) turns it off; an unset,
 * empty or unknown value leaves it on — and a run that turns it off keeps the
 * very instance of its tool service it had. The bootstrap reads its resolved
 * environment, not `process.env` directly, so a test or a host that supplies
 * `env` decides for itself.
 */
export function installedToolsEnabled(env: Record<string, string | undefined>): boolean {
  const value = env[INSTALLED_TOOLS_ENV]?.trim().toLowerCase()
  if (value === undefined || value === '') return true
  return value !== '0' && value !== 'false' && value !== 'off' && value !== 'no'
}

/**
 * Wrap a tool service with the tools installed in the workspace.
 *
 * `list()` appends one schema per installed tool after the inner inventory, and
 * `call()` routes every name that no `approval.json` claims to `inner`
 * untouched — same arguments, same result, same throw. A name `inner` already
 * advertises is `inner`'s for both: the listing keeps the inner schema and the
 * call reaches the inner tool, so an installed tool can never answer a name the
 * model was shown as something else. Without a checkout the inventory is the
 * inner one and a call to an installed name fails with a `tool_unavailable`
 * error naming the path, because a missing Tool SDK is a fact about the machine, not
 * a reason to hide the run's own tools.
 */
export function createInstalledToolService(options: InstalledToolServiceOptions): ToolService {
  const { inner, log } = options
  const workspace = resolve(options.workspace)
  const current = join(workspace, TOOLS_DIR)
  const legacy = join(workspace, '.z2q', 'tools')
  const toolsDir = options.toolsDir === undefined
    ? (!existsSync(current) && existsSync(legacy) ? legacy : current)
    : resolve(options.toolsDir)
  const net = options.net ?? true
  // `<workspace>/.env` first, then this process's environment: an installed tool
  // declares a name and expects the key the person put in the file, exactly as
  // the smoke test that approved it did.
  const env = options.env ?? { inherit: true, file: '.env' }
  const loadOptions = options.sdkPath === undefined ? {} : { sdkPath: options.sdkPath }

  let z2q: Z2qModule | undefined
  const warned = new Set<string>()
  const lastCalls = new Map<string, Json>()
  const stateDir = join(workspace, '.noeros')
  const quarantineDir = join(stateDir, 'tool-quarantine')

  async function entry(path: string) {
    return await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
  }

  async function quarantinePath(name: string, version: string, create: boolean): Promise<string | undefined> {
    for (const dir of [stateDir, quarantineDir]) {
      if (create) await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
      const stat = await entry(dir)
      if (stat === undefined) return undefined
      if (!stat.isDirectory()) throw new InstalledToolError('tool_failed', 'Tool quarantine storage must be a regular directory.')
    }
    return join(quarantineDir, `${name}@${version}.json`)
  }

  async function isQuarantined(name: string, version: string): Promise<boolean> {
    const path = await quarantinePath(name, version, false)
    return path !== undefined && await entry(path) !== undefined
  }

  function callKey(name: string, version: string): string {
    return join(toolsDir, name, version)
  }

  async function manage(action: string, args: Json): Promise<Json> {
    const input = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}
    const name = input.name
    if (typeof name !== 'string' || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(name) || name.length > 64) {
      throw new InstalledToolError('invalid_arguments', `${action} requires an installed tool name.`)
    }
    if (managementSchemas.some((schema) => schema.name === name) || !(await installedOwns(name))) {
      throw new InstalledToolError('not_installed', `${name} is not managed by the workspace Tool SDK.`)
    }
    const versions = await approvedVersions(name)
    const api = await useZ2q()
    // The SDK sorts installed versions by SemVer even if a bundle later fails integrity.
    const listed = await api.listInstalledTools?.(toolsDir)
    const activeVersion = listed?.filter((tool) => tool.name === name).at(-1)?.version
      ?? (versions.length === 1 ? versions[0] : undefined)
    if (action === KILL) {
      const reason = input.reason
      if (typeof reason !== 'string' || reason.trim().length === 0 || reason.length > 300) {
        throw new InstalledToolError('invalid_arguments', 'tool.kill requires a short reason.')
      }
      if (activeVersion === undefined) throw new InstalledToolError('tool_failed', 'Cannot determine the current version. Build the latest Noeros Tool SDK.')
      const path = await quarantinePath(name, activeVersion, true)
      if (path === undefined) throw new InstalledToolError('tool_failed', 'Tool quarantine storage disappeared.')
      // Exclusive creation keeps an existing marker (and any link) untouched.
      await writeFile(path, JSON.stringify({ name, version: activeVersion }), { flag: 'wx', mode: 0o600 })
        .catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
      const running = activeCalls.get(callKey(name, activeVersion))
      for (const controller of running ?? []) controller.abort()
      return { name, version: activeVersion, status: 'quarantined', cancellationRequested: running?.size ?? 0 }
    }
    const version = input.version ?? activeVersion
    if (typeof version !== 'string' || !versions.includes(version)) {
      throw new InstalledToolError('invalid_arguments', `Choose an approved version of ${name}: ${versions.join(', ')}.`)
    }
    const info: Record<string, Json> = {
      name, version, versions: [...versions], activeVersion: activeVersion ?? null,
      quarantined: await isQuarantined(name, version),
      lastCall: lastCalls.get(callKey(name, version)) ?? null,
    }
    try {
      const pkg = await api.loadInstalledTool(toolsDir, name, version)
      info.integrity = 'verified'
      info.description = pkg.manifest.description
      info.parameters = pkg.manifest.parameters
      info.capabilities = pkg.manifest.capabilities ?? null
    } catch (error) {
      info.integrity = codeOf(error)
    }
    return info
  }

  /**
   * The Tool SDK module, loaded at most once per service.
   *
   * A failed load is not cached here either: the port refuses to cache it, and
   * a host that builds the checkout after the first warning must be able to try
   * again inside the same run.
   */
  async function useZ2q(): Promise<Z2qModule> {
    return (z2q ??= await loadZ2q(loadOptions))
  }

  /**
   * One warning per cause per service.
   *
   * `list()` runs for every prompt build and every `z1.tools.list` call, so the
   * same broken tool would otherwise repeat its line forever. The key carries
   * the code, so a tool that breaks differently is still reported again.
   */
  function warnOnce(key: string, message: string): void {
    if (warned.has(key)) return
    warned.add(key)
    log?.('warn', message)
  }

  /**
   * The version directories of `name` whose `approval.json` describes it.
   *
   * This is the routing question and nothing more: which name a directory
   * owns. Whether the bytes still match the approval is the Tool SDK's check, made on
   * every call and on every listing, and duplicating it here would be a second
   * place to keep right. An empty answer means the name belongs to `inner`.
   */
  async function approvedVersions(name: string): Promise<readonly string[]> {
    if (!isSafeName(name)) return []
    const toolDir = join(toolsDir, name)
    const versions = await readdir(toolDir).catch(() => [] as string[])
    const approved: string[] = []
    for (const version of versions) {
      if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version)) continue
      const record = await readApproval(join(toolDir, version))
      if (record?.name === name && record.version === version) approved.push(version)
    }
    return approved
  }

  /**
   * Is `name` an installed tool the inventory advertises, or an inner one?
   *
   * The question `list()` answers when it drops a colliding row, asked again at
   * call time: a name the listing left to `inner` must reach `inner` here too,
   * because the model calls the tool it was shown. Asking `inner` instead of
   * remembering what the last listing said is what keeps the two in step when a
   * tool is installed between a prompt and a call. A throw from `inner.list()`
   * travels: an inventory this layer cannot read is no evidence that the name is
   * free, and guessing would hand a builtin's calls to a bundle.
   */
  async function installedOwns(name: string): Promise<boolean> {
    if ((await approvedVersions(name)).length === 0) return false
    const current = await inner.list()
    if (!current.some((schema) => schema.name === name)) return true
    // The same key `list()` uses: one line per shadowed name per service,
    // whichever of the two asked first.
    warnOnce(`collision:${name}`, collisionMessage(name))
    return false
  }

  /** Every installed name, sorted, read from the workspace on each call. */
  async function installedNames(): Promise<readonly string[]> {
    const entries = await readdir(toolsDir, { withFileTypes: true }).catch(() => [])
    const names: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if ((await approvedVersions(entry.name)).length === 0) continue
      names.push(entry.name)
    }
    return names.sort(byName)
  }

  /** Run one installed tool in its sandbox and return the tool's plain JSON. */
  async function runInstalled(name: string, args: Json): Promise<Json> {
    let api: Z2qModule
    try {
      api = await useZ2q()
    } catch (error) {
      throw failed(name, error)
    }

    let pkg: Z2qToolPackage
    try {
      // No version: the Tool SDK picks the highest installed one and re-hashes the bytes
      // against the approval on every call, so an edited bundle cannot run.
      pkg = await api.loadInstalledTool(toolsDir, name)
      if (await isQuarantined(name, pkg.manifest.version)) {
        throw new InstalledToolError('tool_quarantined', 'Create a repair proposal with tool.create under the same name, then request installation.', { tool: name })
      }
    } catch (error) {
      throw failed(name, error)
    }

    let runtime: Z2qRuntime
    try {
      runtime = await api.createToolRuntime({
        workspace,
        net,
        env,
        protectedRoots: [...(options.protectedRoots ?? []), quarantineDir, toolsDir],
      })
    } catch (error) {
      throw failed(name, error)
    }

    const key = callKey(name, pkg.manifest.version)
    const controller = new AbortController()
    const running = activeCalls.get(key) ?? new Set<AbortController>()
    activeCalls.set(key, running)
    running.add(controller)
    const start = Date.now()
    try {
      if (await isQuarantined(name, pkg.manifest.version)) {
        throw new InstalledToolError('tool_quarantined', 'This version has been quarantined.', { tool: name })
      }
      const result = await runtime.run(pkg, args, { signal: controller.signal })
      const value = result.value
      const reported = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
      const status = reported.statusCode ?? reported.status
      lastCalls.set(key, {
        ok: true,
        durationMs: Date.now() - start,
        ...(typeof reported.ok === 'boolean' ? { reportedOk: reported.ok } : {}),
        ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
          ? { reportedHttpStatus: status }
          : {}),
      })
      return result.value
    } catch (error) {
      lastCalls.set(key, { ok: false, code: codeOf(error), durationMs: Date.now() - start })
      log?.('warn', `installed tools: "${name}" failed: ${described(error)}`)
      throw failed(name, error)
    } finally {
      // the Tool SDK builds and disposes its QuickJS runtime inside `run` and exposes no
      // `dispose()` today; a checkout that grows one is released here either way.
      running.delete(controller)
      if (running.size === 0) activeCalls.delete(key)
      await runtime.dispose?.()
    }
  }

  return {
    async list(): Promise<readonly ToolSchema[]> {
      const current = await inner.list()
      const names = await installedNames()
      // Nothing installed: the run keeps the inventory it had, and a machine
      // without a checkout never sees a warning it cannot act on.
      if (names.length === 0) return current

      let api: Z2qModule
      try {
        api = await useZ2q()
      } catch (error) {
        warnOnce('unavailable', `installed tools: ${described(error)}`)
        return current
      }

      const owned = new Set(current.map((schema) => schema.name))
      const merged: ToolSchema[] = [...current]
      for (const name of names) {
        if (managementSchemas.some((schema) => schema.name === name)) continue
        let manifest: Z2qManifest
        try {
          manifest = (await api.loadInstalledTool(toolsDir, name)).manifest
          if (await isQuarantined(name, manifest.version)) continue
        } catch (error) {
          warnOnce(
            `broken:${name}:${codeOf(error)}`,
            `installed tools: skipping "${name}": ${described(error)}`,
          )
          continue
        }
        if (owned.has(manifest.name)) {
          // Never silently: the inner tool keeps the name, and this says so once.
          warnOnce(`collision:${manifest.name}`, collisionMessage(manifest.name))
          continue
        }
        merged.push({
          name: manifest.name,
          description: manifest.description,
          parameters: manifest.parameters,
        })
      }
      if (names.some((name) => !owned.has(name))) {
        merged.push(...managementSchemas.filter((schema) => !owned.has(schema.name)))
      }
      return merged
    },

    // An installed tool runs in the Tool SDK's sandbox with the grants its `approval.json`
    // recorded, so which paths it writes is the bundle's business and not
    // something a caller can be told in advance: `opaque`, which a rewind reports
    // as not restorable instead of as a call that changed nothing. The routing
    // question is `call()`'s own, asked the same way, because a name this layer
    // owns never reaches `inner` and `inner`'s answer for it would describe a
    // call that does not happen.
    async mutations(name: string, args: Json): Promise<readonly ToolMutation[]> {
      if (name === DEBUG) return []
      if (name === KILL || await installedOwns(name)) return [{ path: '', op: 'opaque' }]
      return (await inner.mutations?.(name, args)) ?? []
    },

    async call(name: string, args: Json): Promise<Json> {
      if (name === DEBUG || name === KILL) {
        if ((await inner.list()).some((schema) => schema.name === name)) return await inner.call(name, args)
        return await manage(name, args)
      }
      if (await installedOwns(name)) return await runInstalled(name, args)
      return await inner.call(name, args)
    },
  }
}

/**
 * The one line a shadowed installed tool prints, from `list()` or from `call()`.
 *
 * `call()` can reach the collision first — a run calls before it lists — and the
 * wording has to be the same either way, because it is the sentence a person
 * reads to learn why the installed tool does nothing.
 */
function collisionMessage(name: string): string {
  return `installed tools: the run already advertises "${name}"; its own tool keeps the name and the installed one is ignored`
}

/** The plain-JSON part of an approval record this package routes on. */
interface ApprovalRecord {
  readonly name: string
  readonly version: string
}

/**
 * The `approval.json` of one version directory, when it parses and names itself.
 *
 * Deliberately shallow: `schemaVersion`, the sha, the capabilities and the
 * manifest are the Tool SDK's business. This only has to answer "does this directory
 * claim this name", which is what makes a name the installed service's to
 * route; every refusal worth reporting comes from `loadInstalledTool`.
 */
async function readApproval(dir: string): Promise<ApprovalRecord | undefined> {
  const text = await readFile(join(dir, 'approval.json'), 'utf8').catch(() => undefined)
  if (text === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as { name?: unknown; version?: unknown }
  if (typeof record.name !== 'string' || typeof record.version !== 'string') return undefined
  return { name: record.name, version: record.version }
}

/**
 * A name the model chose must never become a path.
 *
 * the Tool SDK installs only `^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$` names, and this guard
 * is deliberately looser than that pattern rather than a copy of it: it refuses
 * a separator, a `..`, an NTFS stream and the trailing dot or space Windows
 * drops, and leaves the rest to the directory listing.
 */
function isSafeName(name: string): boolean {
  if (name.length === 0 || name === '.' || name === '..') return false
  if (/[\\/:]/.test(name)) return false
  return !name.endsWith('.') && !name.endsWith(' ')
}

/** One coded failure, in the shape the model and the host both read. */
function failed(tool: string, error: unknown): InstalledToolError {
  if (error instanceof InstalledToolError && error.tool !== undefined) return error
  const tapped = installedToolErrorTap(error)
  const options = { tool, cause: error }
  return tapped === undefined
    ? new InstalledToolError('tool_failed', messageOf(error), options)
    : new InstalledToolError(tapped.code, tapped.message, options)
}

/** `code: detail` for a log line, whether or not the throw had a code. */
function described(error: unknown): string {
  const tapped = installedToolErrorTap(error)
  return tapped === undefined ? messageOf(error) : `${tapped.code}: ${tapped.message}`
}

function codeOf(error: unknown): string {
  return installedToolErrorTap(error)?.code ?? 'tool_failed'
}

function byName(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
