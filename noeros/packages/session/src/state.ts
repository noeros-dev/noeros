import { lstatSync, readdirSync, renameSync, rmdirSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const LEGACY_STATE = '.z1'
const STATE = '.noeros'

function entry(path: string) {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

/** Map a path relative to one known state root. Explicit paths elsewhere are preserved. */
export function renamedStatePath(path: string, root: string): string {
  if (!isAbsolute(path)) return path
  const suffix = relative(resolve(root, LEGACY_STATE), path)
  if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${sep}`)) return path
  return join(resolve(root, STATE), suffix)
}

/**
 * Move the previous state before opening any of its databases or stores. When both
 * roots exist, move only disjoint entries. Skills can be combined by pack name
 * because their directories are independent. An overlap in opaque state needs a
 * user decision, and the preflight leaves both sides intact.
 */
export function migrateLegacyState(root: string): void {
  const oldRoot = resolve(root, LEGACY_STATE)
  const newRoot = resolve(root, STATE)
  const legacy = entry(oldRoot)
  if (legacy === undefined) return
  if (!legacy.isDirectory()) throw new Error(`Noeros cannot migrate ${oldRoot}: expected a regular directory`)

  const current = entry(newRoot)
  if (current === undefined) {
    try {
      renameSync(oldRoot, newRoot)
    } catch (error) {
      if (entry(oldRoot) !== undefined || !entry(newRoot)?.isDirectory()) throw error
    }
    return
  }
  if (!current.isDirectory()) throw new Error(`Noeros cannot migrate to ${newRoot}: expected a regular directory`)

  const moves: Array<{ from: string; to: string }> = []
  const empty: string[] = []
  for (const name of readdirSync(oldRoot)) {
    const from = join(oldRoot, name)
    const to = join(newRoot, name)
    if (entry(to) === undefined) {
      moves.push({ from, to })
    } else if (name === 'skills' && entry(from)?.isDirectory() && entry(to)?.isDirectory()) {
      for (const skill of readdirSync(from)) {
        moves.push({ from: join(from, skill), to: join(to, skill) })
      }
      empty.push(from)
    } else {
      throw new Error(`Noeros state overlaps at ${from} and ${to}. Keep a copy of both and resolve the overlap before starting Noeros.`)
    }
  }
  for (const { from, to } of moves) {
    if (entry(to) !== undefined && entry(from) !== undefined) {
      throw new Error(`Noeros state overlaps at ${from} and ${to}. Keep a copy of both and resolve the overlap before starting Noeros.`)
    }
  }
  for (const { from, to } of moves) {
    if (entry(from) === undefined && entry(to) !== undefined) continue
    if (entry(to) !== undefined) throw new Error(`Noeros migration destination already exists: ${to}`)
    renameSync(from, to)
  }
  for (const folder of [...empty, oldRoot]) {
    try {
      rmdirSync(folder)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}
