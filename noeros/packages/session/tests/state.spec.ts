import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, expect, test } from 'vitest'

import { migrateLegacyState, renamedStatePath } from '../src/index.ts'

const roots: string[] = []
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'noeros-state-'))
  roots.push(root)
  return root
}

function put(path: string, value: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, value)
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test('moves the opaque legacy state once, including journal sidecars and browser data', () => {
  const root = fixture()
  for (const path of ['runs.db', 'runs.db-wal', 'transcripts/latest.json', 'browser/profile/Preferences', 'checkpoints/history.git/HEAD']) {
    put(join(root, '.z1', path), path)
  }
  migrateLegacyState(root)
  migrateLegacyState(root)
  expect(existsSync(join(root, '.z1'))).toBe(false)
  for (const path of ['runs.db', 'runs.db-wal', 'transcripts/latest.json', 'browser/profile/Preferences', 'checkpoints/history.git/HEAD']) {
    expect(readFileSync(join(root, '.noeros', path), 'utf8')).toBe(path)
  }
  expect(renamedStatePath(join(root, '.z1', 'runs.db'), root)).toBe(join(root, '.noeros', 'runs.db'))
  expect(renamedStatePath(join(root, 'src', '.z1', 'runs.db'), root)).toBe(join(root, 'src', '.z1', 'runs.db'))
})

test('merges with a canonical directory containing different skills', () => {
  const root = fixture()
  put(join(root, '.z1', 'skills', 'old', 'SKILL.md'), 'old')
  put(join(root, '.z1', 'plan.json'), 'plan')
  put(join(root, '.noeros', 'skills', 'new', 'SKILL.md'), 'new')
  migrateLegacyState(root)
  expect(existsSync(join(root, '.z1'))).toBe(false)
  expect(readFileSync(join(root, '.noeros', 'skills', 'old', 'SKILL.md'), 'utf8')).toBe('old')
  expect(readFileSync(join(root, '.noeros', 'skills', 'new', 'SKILL.md'), 'utf8')).toBe('new')
  expect(readFileSync(join(root, '.noeros', 'plan.json'), 'utf8')).toBe('plan')
})

test('refuses overlapping databases before moving any entries', () => {
  const root = fixture()
  put(join(root, '.z1', 'plan.json'), 'legacy plan')
  put(join(root, '.z1', 'runs.db'), 'legacy journal')
  put(join(root, '.noeros', 'runs.db'), 'current journal')
  expect(() => migrateLegacyState(root)).toThrow('Noeros state overlaps')
  expect(readFileSync(join(root, '.z1', 'plan.json'), 'utf8')).toBe('legacy plan')
  expect(readFileSync(join(root, '.z1', 'runs.db'), 'utf8')).toBe('legacy journal')
  expect(readFileSync(join(root, '.noeros', 'runs.db'), 'utf8')).toBe('current journal')
})
