import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { personNamesPath } from '../lib/person-browser-profile.mjs'
import { restorePersonNames } from '../lib/person-access.mjs'
import { BrowserSecretRedactor } from '../lib/browser-secret-redactor.mjs'
import { BrowserHostCore, ChromiumEngine, PlaywrightEngine } from '../bin/hoai-browser-host.mjs'

test('a status response includes passwords registered while its page read waits, even after engine close', async () => {
  const secrets = new BrowserSecretRedactor()
  const engine: any = new ChromiumEngine({ profileDir: '/fixture', outputDir: '/fixture', executable: 'unused' })
  engine._engine = { protectAnswer: async (value: any) => value, _secrets: secrets }
  let titleReady: (value: string) => void = () => {}
  const title = new Promise<string>(resolve => { titleReady = resolve })
  engine.pages = () => [{ title: () => title, url: () => 'https://example.test' }]
  const core = new BrowserHostCore({ pool: { peek: () => ({ engine }) } as any, browserTools: [], deviceLabel: 'fixture' })
  const response = core.callTool({ assistantId: 901, principal: 'user-fixture' }, 'hoai_browser_status', {})
  const secret = 'SYNTHETIC_LATE_PASSWORD_51'
  secrets.register(secret)
  secrets.clear(); engine._engine = null
  titleReady(secret)
  const result = JSON.stringify(await response)
  assert.equal(result.includes(secret), false)
  assert.ok(result.includes('[REDACTED]'))
})

test('registered secrets and normal JSON, URL and native input serializations redact with bounded capacity', () => {
  const redactor = new BrowserSecretRedactor()
  const secret = 'quoted"\\line\nbreak'
  redactor.register(secret)
  for (const value of [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret), secret.replace(/\n/g, '')]) {
    assert.equal(redactor.text(value), '[REDACTED]')
  }
  for (let i = 1; i < 1000; i++) redactor.register(`bounded-fixture-${i}`)
  assert.throws(() => redactor.register('overflow-fixture'), { code: 'credential_storage' })
  redactor.clear(); redactor.register('fresh-fixture')
})

test('shared text masks split names, withholds residual matches across blocks and drops non-text output', () => {
  const redactor = new BrowserSecretRedactor()
  redactor.shared = true
  redactor.register('account@example.test')
  const read = (...parts: string[]) => redactor.sharedResult({ content: parts.map(text => ({ type: 'text', text })) })
  assert.equal(read('Account@\n- text: EXAMPLE.TEST').content[0]?.text, '[REDACTED]')
  assert.match(read('account', '@example.test').content[0]!.text, /shared login/)
  assert.match(redactor.sharedResult({ content: [{ type: 'image', data: 'fixture' }] }).content[0]!.text, /shared login/)
  assert.equal(JSON.stringify(redactor.sharedResult({ isError: true, content: [{ type: 'text', text: 'fixture' }] })).includes('fixture'), false)
})

test('a download in a shared browser is cancelled before it can reach the download handler', async () => {
  const calls: string[] = []
  const engine = new PlaywrightEngine({ onDownload: () => calls.push('handed out') } as any)
  const download = { cancel: async () => { calls.push('cancelled') } }
  engine.sharedLogin = true
  engine._download(download)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['cancelled'])
})

test('shared matches span punctuation, roles, references and neighbouring items', () => {
  const r = new BrowserSecretRedactor()
  r.shared = true
  r.register('Elm-79')
  for (const role of ['option', 'listitem', 'cell', 'link', 'heading', 'button', 'treeitem']) {
    const sample = 'Before\n- ' + role + ' "E.l" [ref=e2]\n- ' + role + ' "m7.9" [ref=e3]\nAfter'
    const result = r.text(sample)
    assert.match(result, /Before.*\[REDACTED\].*After/s)
    assert.doesNotMatch(result, /E\.l|m7\.9/)
  }
  assert.equal(r.text('E.l-m_7 9'), '[REDACTED]')
  r.register('ßΩ7')
  assert.equal(r.text('ß.ω.7'), '[REDACTED]')
  r.register('!!!')
  assert.equal(r.text('!!!'), '[REDACTED]')
})

test('the mask itself cannot hide the rest of the page', () => {
  const r = new BrowserSecretRedactor()
  r.shared = true
  r.register('ted')
  const reply = r.sharedResult({ content: [{ type: 'text', text: 'Started work' }] })
  assert.match(reply.content[0]!.text, /work/)
  assert.doesNotMatch(reply.content[0]!.text, /Started/i)
})

test('reopening migrates an earlier name file and refuses damaged masking data', t => {
  const agentRoot = mkdtempSync(join(tmpdir(), 'browser-profile-'))
  t.after(() => rmSync(agentRoot, { recursive: true, force: true }))
  const ctx = { agentRoot, assistantId: 1, userId: 'user_fixture' }
  const file = personNamesPath(ctx)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ v: 1, names: ['ted'] }))
  const r = new BrowserSecretRedactor()
  r.shared = true
  const restore = () => restorePersonNames({ ...ctx, principal: 'user-' + ctx.userId, engine: { restoreSecrets: r.restore.bind(r) } })
  assert.equal(restore(), 1)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /ted/)
  assert.equal(r.text('Started work'), 'Star[...] work')
  for (const raw of ['null', '{"v":2,"entries":[]}', '']) {
    writeFileSync(file, raw)
    assert.throws(restore)
  }
  rmSync(file)
  assert.throws(restore)
})
