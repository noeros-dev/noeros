import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const launcher = fileURLToPath(new URL('../noeros.mjs', import.meta.url))
const native = process.env['NOEROS_CHECKPOINT_STORE_BIN'] ?? process.env['Z1_CHECKPOINT_STORE_BIN'] ?? fileURLToPath(new URL(
  `../../noeros-sdk/noeros/packages/checkpoints/native/target/release/noeros-checkpoint-store${process.platform === 'win32' ? '.exe' : ''}`,
  import.meta.url,
))

test('launcher follows an agent checkpoint fork and resumes without another prompt', {
  skip: !existsSync(native), timeout: 45_000,
}, async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'z1-cli-checkpoint-'))
  const project = join(fixture, 'project')
  const profile = join(fixture, 'profile')
  await Promise.all([mkdir(project), mkdir(profile)])
  await writeFile(join(project, 'index.html'), 'first layout')
  await mkdir(join(project, '.z1', 'browser', 'profile'), { recursive: true })
  await writeFile(join(project, '.z1', 'browser', 'profile', 'Preferences'), 'old profile')
  await mkdir(join(project, '.noeros', 'skills'), { recursive: true })
  type Message = { role: string; content?: string | null }
  let continued: Message[] | undefined
  let rejectedInBranch = 0
  let counter = 0
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const bytes of req) raw += String(bytes)
    const { messages } = JSON.parse(raw) as { messages: Message[] }
    const system = messages.find((message) => message.role === 'system')?.content ?? ''
    const userIndex = messages.findLastIndex((message) => message.role === 'user')
    const user = messages[userIndex]?.content ?? ''
    const afterTool = messages.slice(userIndex + 1).some((message) => message.role === 'tool')
    let text: string | undefined
    let args: object | undefined
    let toolName = 'checkpoint'
    if (system.includes('Summarize the previous agent branch')) text = 'The server followed the original interface.'
    else if (system.includes('You name chat sessions')) text = 'Checkpoint test'
    else if (user.includes('The checkpoint branch is already open')) {
      continued = messages
      const manual = messages.some((message) => message.content?.includes('Try a manual branch from the first layout'))
      if (messages.slice(userIndex + 1).some((message) => message.content?.includes('already_restored'))) {
        rejectedInBranch += 1
        if (manual) args = { action: 'fork', steps: 0, reason: 'Ignore the rejection and repeat the same checkpoint.' }
        else text = 'Worked from the restored branch.'
      } else {
        args = { action: 'fork', steps: 0, reason: 'Repeat the checkpoint just restored by the launcher.' }
      }
    } else if (user === 'Go back and continue the redesign') {
      args = { action: 'fork', steps: 1, reason: 'Return to the ready interface and use a new layout.' }
    } else if (user === 'Review the saved checkpoints') {
      if (afterTool) text = 'Checkpoint history reviewed.'
      else args = { action: 'list' }
    } else if (afterTool) text = user === 'Prepare the first layout' ? 'First layout ready.' : 'Server stage ready.'
    else {
      toolName = 'browser.use'
      args = { action: 'status' }
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
    const frame = (delta: object, finish_reason?: string) =>
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    if (args === undefined) {
      frame({ content: text })
      frame({}, 'stop')
    } else {
      frame({ tool_calls: [{
        index: 0, id: `checkpoint_${String(++counter)}`, type: 'function',
        function: { name: toolName, arguments: JSON.stringify(args) },
      }] })
      frame({}, 'tool_calls')
    }
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  const child = spawn(process.execPath, [launcher, '--model', 'fixture/checkpoint'], {
    cwd: project, windowsHide: true,
    env: {
      ...process.env, HOME: profile, USERPROFILE: profile,
      Z1_CHECKPOINT_STORE_BIN: native, Z1_CHECKPOINTS: '1',
      Z1_CHECKPOINT_KEY: join(profile, 'checkpoint.key'),
      Z1_PROVIDERS: JSON.stringify([{ id: 'fixture', baseURL: `http://127.0.0.1:${port}/v1`, envKey: 'FIXTURE_KEY' }]),
      FIXTURE_KEY: 'test-only', Z1_DB: join(fixture, 'runs.db'),
      Z1_MODULES_DIR: join(fixture, 'modules'), Z1_TOOLS_FILE: join(fixture, 'tools.json'),
      Z1_TRAY: 'off', Z1_PINNED: 'off', Z1_HOOKS: '0', NO_COLOR: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const exited = once(child, 'exit')
  let output = ''
  let errors = ''
  child.stdout.on('data', (chunk) => { output += String(chunk) })
  child.stderr.on('data', (chunk) => { errors += String(chunk) })
  async function waitFor(text: string, after = 0): Promise<void> {
    const deadline = Date.now() + 10_000
    while (!output.slice(after).includes(text) && child.exitCode === null && Date.now() < deadline) await delay(25)
    assert.ok(output.slice(after).includes(text), `Missing ${text}\nstdout:\n${output}\nstderr:\n${errors}`)
  }
  try {
    child.stdin.write('Prepare the first layout\n')
    await waitFor('First layout ready.')
    assert.equal(existsSync(join(project, '.z1')), false)
    assert.equal(await readFile(join(project, '.noeros', 'browser', 'profile', 'Preferences'), 'utf8'), 'old profile')
    await waitFor('done')
    await writeFile(join(project, 'index.html'), 'second layout')
    const second = output.length
    child.stdin.write('Work on the server stage\n')
    await waitFor('Server stage ready.', second)
    await waitFor('done', second)
    const reviewed = output.length
    child.stdin.write('Review the saved checkpoints\n')
    await waitFor('Checkpoint history reviewed.', reviewed)
    await waitFor('done', reviewed)
    const listed = output.length
    child.stdin.write('/checkpoints\n')
    await waitFor('ready  First layout ready.', listed)
    const fork = output.length
    const originalCheckpoint = /^\s*2\s+([a-f\d]{10})\s+ready/m.exec(output.slice(listed, fork))?.[1]
    assert.ok(originalCheckpoint)
    assert.match(output.slice(listed, fork), /^\s*1\s+[a-f\d]{10}\s+ready\s+Server stage ready\./m)
    child.stdin.write('Go back and continue the redesign\n')
    await waitFor('Worked from the restored branch.', fork)
    assert.equal(rejectedInBranch, 1)
    assert.match(output.slice(fork), /Checkpoint branch opened/)
    assert.ok(continued?.some((message) => message.content === 'Prepare the first layout'))
    assert.ok(continued?.some((message) => message.content?.includes('Return to the ready interface')))
    assert.ok(!continued?.some((message) => message.content === 'Work on the server stage'))
    const branchParent = join(profile, '.noeros', 'worktrees')
    const [directory, ...extra] = await readdir(branchParent)
    assert.ok(directory)
    assert.deepEqual(extra, [])
    assert.equal(await readFile(join(branchParent, directory, 'index.html'), 'utf8'), 'first layout')
    assert.equal(await readFile(join(project, 'index.html'), 'utf8'), 'second layout')

    const branches = output.length
    child.stdin.write('/branches\n')
    await waitFor('Return to the ready interface', branches)
    const original = output.length
    child.stdin.write('/branches original\n')
    await waitFor('session ·', original)
    const manual = output.length
    child.stdin.write(`/checkpoints fork ${originalCheckpoint} Try a manual branch from the first layout\n`)
    await waitFor('Checkpoint already restored · stopped the repeated fork', manual)
    assert.equal(rejectedInBranch, 2)
    const created = await readdir(branchParent)
    assert.equal(created.length, 2)
    const manualBranch = created.find((entry) => entry !== directory)
    assert.ok(manualBranch)
    assert.equal(await readFile(join(branchParent, manualBranch, 'index.html'), 'utf8'), 'first layout')
    assert.equal(await readFile(join(project, 'index.html'), 'utf8'), 'second layout')
    child.stdin.end('/exit\n')
    const [code] = await exited
    assert.equal(code, 0, errors)
  } finally {
    child.stdin.destroy()
    if (child.exitCode === null) child.kill()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(fixture, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 })
  }
})
