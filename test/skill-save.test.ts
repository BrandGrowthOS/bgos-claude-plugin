import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync, copyFileSync, symlinkSync, linkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import * as hook from '../bin/hoai-hook.mjs'
import { clipPayload, REDUCED_FIELD_MAX } from '../bin/hoai-hook.mjs'
import { FRONTMATTER_READ_MAX } from '../lib/skills-inventory.js'

async function fixture(t: { after(f: () => void): void }) {
  const { createSkillSaveReporter } = await import('../lib/skill-save.js')
  const root = mkdtempSync(join(tmpdir(), 'save-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agentDir = join(root, 'agent')
  const dir = join(agentDir, '.claude', 'skills', 'sample')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'SKILL.md')
  const content = '---\norigin: made\nname: Weekly summary\n---\nprivate body\n'
  writeFileSync(path, content)
  const calls: Array<{ id: string; name: string }> = []
  let at = 1000
  let fail = false
  const options = {
    agentDir,
    configDir: join(root, 'config'),
    home: root,
    originsFile: join(root, 'origins.json'),
    connected: () => true,
    now: () => at,
    post: async (event: { id: string; name: string }) => {
      calls.push(event)
      if (fail) {
        fail = false
        throw Error('connection reset')
      }
    },
  }
  const reporter = createSkillSaveReporter(options)
  reporter.advertise({ skillSaveEvents: true })
  at++
  const payload = {
    session_id: 'session',
    tool_use_id: 'tool-1',
    hook_event_name: 'PostToolUse',
    tool_name: 'Write',
    tool_input: { file_path: path, content },
    tool_response: { type: 'create', filePath: path, content, originalFile: null, userModified: false },
  }
  const line = { id: 'line', event: 'PostToolUse', startedAt: at, receivedAt: at, payload }
  return {
    createSkillSaveReporter,
    reporter,
    options,
    line,
    calls,
    path,
    content,
    later: (ms: number) => {
      at += ms
    },
    fail: () => {
      fail = true
    },
  }
}

test('the captured Write shape and clipped create send only a fresh random id and the listed name', async (t) => {
  for (const large of [false, true]) {
    const f = await fixture(t)
    if (large) {
      const text = f.content + 'x'.repeat(300000)
      writeFileSync(f.path, text)
      f.line.payload.tool_input.content = f.line.payload.tool_response.content = text
      f.line.payload = clipPayload(f.line.payload) as typeof f.line.payload
      assert.equal((f.line.payload as any).hoai_clipped, true)
    }
    await f.reporter.observe(f.line, 'session', false)
    assert.equal(f.calls.length, 1)
    assert.deepEqual(Object.keys(f.calls[0]!).sort(), ['id', 'name'])
    assert.match(f.calls[0]!.id, /^[\da-f-]{36}$/)
    assert.equal(f.calls[0]!.name, 'Weekly summary')
  }
})

test('a large SKILL.md with a real header, or in a long agent folder, is noted from its clipped line', async (t) => {
  // Finding 3: the clipped line kept 200 characters of every field, which cut
  // a real front matter before its closing line and a long path anywhere.
  assert.equal((hook as Record<string, unknown>).SKILL_HEAD_KEPT, FRONTMATTER_READ_MAX)
  const description = 'Use when the owner asks for the weekly summary of every open task. '.repeat(5)
  for (const longFolder of [false, true]) {
    const f = await fixture(t)
    let reporter = f.reporter
    let path = f.path
    if (longFolder) {
      const agentDir = join(dirname(f.options.agentDir), 'a'.repeat(120), 'b'.repeat(120), 'agent')
      path = join(agentDir, '.claude', 'skills', 'sample', 'SKILL.md')
      mkdirSync(dirname(path), { recursive: true })
      assert.ok(path.length > REDUCED_FIELD_MAX)
      f.later(1)
      reporter = f.createSkillSaveReporter({ ...f.options, agentDir })
      reporter.advertise({ skillSaveEvents: true })
      f.line.startedAt = f.line.receivedAt += 2
      f.later(2)
    }
    const header = longFolder
      ? f.content
      : `---\norigin: made\nname: Weekly summary\ndescription: ${description}\n---\nprivate body\n`
    assert.ok(longFolder || header.indexOf('\n---\n', 4) > REDUCED_FIELD_MAX)
    const text = header + 'x'.repeat(300000)
    writeFileSync(path, text)
    const p = f.line.payload
    p.tool_input = { file_path: path, content: text }
    p.tool_response = { ...p.tool_response, filePath: path, content: text }
    const clipped = clipPayload(p) as Record<string, any>
    assert.equal(clipped.hoai_clipped, true)
    assert.ok(JSON.stringify(clipped).length < 32 * 1024)
    await reporter.observe({ ...f.line, payload: clipped as typeof p }, 'session', false)
    assert.deepEqual(f.calls.map(call => call.name), ['Weekly summary'], longFolder ? 'long folder' : 'long header')
  }
})

test('a clipped Write is confirmed only with no original file, nothing changed by the user, and the same body and path', async (t) => {
  // Finding 5b: type create already implies no original file; the hook still asks for both.
  for (const change of ['originalFile', 'userModified', 'content', 'filePath', 'none']) {
    const f = await fixture(t)
    const text = f.content + 'x'.repeat(300000)
    writeFileSync(f.path, text)
    const p = f.line.payload as Record<string, any>
    p.tool_input.content = p.tool_response.content = text
    if (change === 'originalFile') p.tool_response.originalFile = f.content
    if (change === 'userModified') p.tool_response.userModified = true
    if (change === 'content') p.tool_response.content = text + 'y'
    if (change === 'filePath') p.tool_response.filePath = f.path + '.other'
    const clipped = clipPayload(p) as Record<string, any>
    assert.equal(clipped.tool_response?.confirmedCreate === true, change === 'none', change)
    await f.reporter.observe({ ...f.line, payload: clipped as typeof f.line.payload }, 'session', false)
    assert.equal(f.calls.length, change === 'none' ? 1 : 0, change)
  }
})

test('a name with repeated inner spaces is sent exactly as the Skills list row names it', async (t) => {
  // Finding 4: View looks the skill up by the name the list shows.
  const { listSkills } = await import('../lib/skills-inventory.js')
  const f = await fixture(t)
  mkdirSync(join(f.options.agentDir, '.git'))
  const p = f.line.payload
  p.tool_input.content = p.tool_response.content = f.content.replace('Weekly summary', 'Weekly   summary  notes')
  writeFileSync(f.path, p.tool_input.content)
  await f.reporter.observe(f.line, 'session', false)
  const listed = listSkills({
    agentDir: f.options.agentDir,
    home: f.options.home,
    configDir: f.options.configDir,
    managedDir: join(f.options.home, 'managed'),
  }).skills.filter(row => row.scope === 'agent').map(row => row.name)
  assert.deepEqual(listed, ['Weekly summary notes'])
  assert.deepEqual(f.calls.map(call => call.name), listed)
})

for (const reason of [
  'update',
  'copy',
  'restore',
  'rename',
  'shell',
  'install',
  'helper',
  'session',
  'failure',
  'unknown',
  'taught',
  'no origin',
  'ambiguous origin',
  'off',
  'old server',
  'stale',
  'restart',
  'different result',
  'linked file',
  'hard linked file',
  'foreign root',
  'bad origin store',
  'path name',
  'digest name',
  'changed content',
]) {
  test(reason + ' sends nothing', async (t) => {
    const f = await fixture(t)
    const p = f.line.payload
    let reporter = f.reporter
    if (reason === 'update') p.tool_response.type = 'update'
    if (['copy', 'restore', 'rename', 'shell', 'install'].includes(reason)) p.tool_name = 'Bash'
    if (reason === 'helper') Object.assign(p, { agent_id: 'helper' })
    if (reason === 'failure') p.hook_event_name = 'PostToolUseFailure'
    if (reason === 'unknown') Object.assign(p, { tool_response: {} })
    if (reason === 'ambiguous origin') {
      p.tool_input.content = p.tool_response.content = f.content.replace('origin: made', 'origin: taught\norigin: made')
      writeFileSync(f.path, p.tool_input.content)
    }
    if (reason === 'no origin') {
      p.tool_input.content = p.tool_response.content = '---\nname: Weekly summary\n---\n'
      writeFileSync(f.path, p.tool_input.content)
    }
    if (reason === 'off' || reason === 'old server')
      reporter.advertise(reason === 'off' ? { skillSaveEvents: false } : {})
    if (reason === 'stale') f.later(30001)
    if (reason === 'restart' || reason === 'foreign root') {
      f.later(1)
      reporter = f.createSkillSaveReporter({
        ...f.options,
        ...(reason === 'foreign root' ? { home: f.options.agentDir } : {}),
      })
      reporter.advertise({ skillSaveEvents: true })
      if (reason === 'foreign root') f.line.startedAt = f.line.receivedAt += 2
      f.later(2)
    }
    if (reason === 'different result') p.tool_response.filePath += '.other'
    if (reason === 'path name' || reason === 'digest name') {
      const name = reason === 'path name' ? '/fixture/skill' : 'a'.repeat(64)
      p.tool_input.content = p.tool_response.content = f.content.replace('Weekly summary', name)
      writeFileSync(f.path, p.tool_input.content)
    }
    if (reason === 'bad origin store') writeFileSync(f.options.originsFile, '{')
    if (reason === 'changed content') writeFileSync(f.path, '---\norigin: made\nname: Replacement\n---\n')
    if (reason === 'linked file') {
      renameSync(f.path, f.path + '.else')
      symlinkSync(f.path + '.else', f.path)
    }
    // Finding 5a: a second name for the same file is another skill's file too.
    if (reason === 'hard linked file') linkSync(f.path, join(dirname(dirname(f.path)), 'SKILL-twin.md'))
    await reporter.observe(f.line, reason === 'session' ? 'foreign' : 'session', reason === 'taught')
    assert.deepEqual(f.calls, [])
  })
}

test('retry and replay, removal and independent recreation', async (t) => {
  const f = await fixture(t)
  f.fail()
  await f.reporter.observe(f.line, 'session', false)
  await f.reporter.observe({ ...f.line, id: 'duplicate' }, 'session', false)
  assert.equal(f.calls.length, 2)
  assert.deepEqual(f.calls[1], f.calls[0])
  renameSync(f.path, f.path + '.removed')
  copyFileSync(f.path + '.removed', f.path + '.copy')
  writeFileSync(f.path, f.content)
  f.line.payload.tool_use_id = 'tool-2'
  await f.reporter.observe(f.line, 'session', false)
  assert.equal(f.calls.length, 3)
  assert.notEqual(f.calls[2]!.id, f.calls[0]!.id)
})

test('four sends can be in flight and a disconnect cancels their retries', async (t) => {
  const f = await fixture(t)
  const releases: Array<() => void> = []
  const reporter = f.createSkillSaveReporter({
    ...f.options,
    post: async () => {
      await new Promise<void>(resolve => releases.push(resolve))
      throw Error('lost reply')
    },
  })
  reporter.advertise({ skillSaveEvents: true })
  f.later(1)
  const sends = Array.from({ length: 5 }, (_, i) => reporter.observe({
    ...f.line, startedAt: 1002, receivedAt: 1002, payload: { ...f.line.payload, tool_use_id: String(i) },
  }, 'session', false))
  assert.equal(releases.length, 4)
  reporter.advertise(null)
  for (const release of releases) release()
  await Promise.all(sends)
  assert.equal(releases.length, 4)
})

test('a definitive refusal and an expired retry budget send once', async (t) => {
  for (const status of [403, 503]) {
    const f = await fixture(t)
    const deadlines: number[] = []
    const reporter = f.createSkillSaveReporter({
      ...f.options,
      post: async (_, ms) => {
        deadlines.push(ms)
        if (status === 503) f.later(5001)
        throw Object.assign(Error('synthetic refusal'), { status })
      },
    })
    reporter.advertise({ skillSaveEvents: true })
    f.later(1)
    await reporter.observe({ ...f.line, startedAt: 1002, receivedAt: 1002 }, 'session', false)
    assert.deepEqual(deadlines, [2500])
  }
})

test('a taught stamp follows its folder on rename and unrelated fresh writes still report', async (t) => {
  const f = await fixture(t)
  const { stampOrigin, originIdentOf } = await import('../lib/skill-origins.js')
  const source = dirname(f.path)
  stampOrigin(f.options.originsFile, 'sample', { origin: 'taught', ident: originIdentOf(source)! })
  const moved = source + '-moved'
  renameSync(source, moved)
  const path = join(moved, 'SKILL.md')
  f.line.payload.tool_input.file_path = f.line.payload.tool_response.filePath = path
  await f.reporter.observe(f.line, 'session', false)
  assert.equal(f.calls.length, 0)
  mkdirSync(source)
  writeFileSync(f.path, f.content)
  f.line.payload.tool_use_id = 'fresh-tool'
  f.line.payload.tool_input.file_path = f.line.payload.tool_response.filePath = f.path
  await f.reporter.observe(f.line, 'session', false)
  assert.equal(f.calls.length, 1)
})

test('removing an old folder leaves unrelated creates eligible and a nameless copy quiet', async (t) => {
  const f = await fixture(t)
  const root = dirname(dirname(f.path))
  await f.reporter.observe(f.line, 'session', false)
  rmSync(dirname(f.path), { recursive: true })
  const content = '---\norigin: made\n---\nSynthetic skill.\n'
  for (const folder of ['birch', 'oak', 'pine', 'willow']) {
    const dir = join(root, folder)
    mkdirSync(dir)
    const path = join(dir, 'SKILL.md')
    writeFileSync(path, content, { flag: 'wx' })
    await f.reporter.observe({ ...f.line, payload: {
      ...f.line.payload, tool_use_id: folder,
      tool_input: { file_path: path, content },
      tool_response: { ...f.line.payload.tool_response, filePath: path, content },
    } }, 'session', false)
  }
  const copy = join(root, 'willow-copy')
  mkdirSync(copy)
  copyFileSync(join(root, 'willow', 'SKILL.md'), join(copy, 'SKILL.md'))
  await f.reporter.observe({ ...f.line, payload: {
    ...f.line.payload, tool_use_id: 'copy', tool_name: 'Bash', tool_input: { command: 'cp' }, tool_response: { stdout: '' },
  } }, 'session', false)
  assert.deepEqual(f.calls.map(call => call.name), ['Weekly summary', 'birch', 'oak', 'pine', 'willow'])
})

test('an ordinary inventory RPC carries no save identities', async (t) => {
  const { SkillsRpcHandler } = await import('../lib/skills-rpc.js')
  const { listSkills } = await import('../lib/skills-inventory.js')
  const { applyOrigins } = await import('../lib/skill-origins.js')
  const root = mkdtempSync(join(tmpdir(), 'inventory-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const agentDir = join(root, 'agent')
  mkdirSync(join(agentDir, '.git'), { recursive: true })
  const dir = join(agentDir, '.claude', 'skills', 'sample')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), '---\norigin: made\nname: Weekly summary\n---\n')
  const replies: import('../lib/skills-rpc.js').SkillsRpcResult[] = []
  const handler = new SkillsRpcHandler({
    assistantId: () => '17',
    homeConfirmed: () => true,
    inventory: {
      list: () => applyOrigins(listSkills({ agentDir, home, configDir: join(home, 'config'), managedDir: join(home, 'managed') }), join(home, 'origins.json')),
      remove: () => { throw Error('unexpected removal') },
    },
    postAck: async () => {},
    postResult: async (_, body) => { replies.push(body) },
    log: () => {},
  })
  await handler.handle({ rpcId: 'read', assistantId: '17', op: 'list_installed', payload: {} })
  const reply = replies[0]
  assert.ok(reply?.ok)
  const rows = reply.payload.skills as Array<Record<string, unknown>>
  const agentRows = rows.filter(row => row.scope === 'agent')
  assert.deepEqual(agentRows.map(row => row.name), ['Weekly summary'])
  assert.equal(rows.some(row => 'directoryId' in row), false)
  assert.equal('agentRootComplete' in reply.payload, false)
})
