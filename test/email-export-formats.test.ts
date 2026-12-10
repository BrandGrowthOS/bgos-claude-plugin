import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, test } from 'bun:test'
import { readOutboundFiles } from '../lib/email-outbound-files.ts'

const home = mkdtempSync(join(tmpdir(), 'export-formats-'))
afterAll(() => rmSync(home, { recursive: true, force: true }))

// Published CSV layouts with synthetic entries. Use neutral filenames so each
// refusal comes from the contents. Keep the password short to test label precedence.
const layouts = [
  ['Chrome', 'name,url,username,password,note'],
  ['Edge', 'name,url,username,password'],
  ['Firefox', '"url","username","password","httpRealm","formActionOrigin","guid","timeCreated","timeLastUsed","timePasswordChanged"'],
  ['Safari', 'Title,URL,Username,Password,Notes,OTPAuth'],
  ['Bitwarden', 'collections,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp'],
  ['LastPass', 'url,username,password,extra,name,grouping,fav'],
  ['1Password', 'Title,Url,Username,Password,OTPAuth,Favorite,Archived,Tags,Notes'],
  ['KeePassXC', '"Group","Title","Username","Password","URL","Notes","TOTP","Icon","Last Modified","Created"'],
] as const

for (const [index, [product, header]] of layouts.entries()) {
  test(`${product} CSV export refuses by its password column`, async () => {
    const row = header.toLowerCase().replaceAll('"', '').split(',').map(field => {
      if (field.endsWith('password')) return '$5'
      if (field.includes('username')) return 'fixture'
      if (/url|uri|origin/.test(field)) return 'https://sample.invalid'
      if (field === 'name' || field === 'title') return 'Sample'
      if (field === 'type') return 'login'
      if (field === 'guid') return '{00000000-0000-4000-8000-000000000001}'
      if (field.startsWith('time')) return '1700000000000'
      if (['favorite', 'archived', 'fav', 'reprompt', 'icon'].includes(field)) return '0'
      if (field === 'created' || field === 'last modified') return '2023-11-14T22:13:20Z'
      return ''
    })
    const path = join(home, `list-${index}.csv`)
    writeFileSync(path, header + '\r\n' + row.join(',') + '\r\n')
    const result = await readOutboundFiles([path], { home, secrets: [] })
    assert.ok(!result.ok)
    assert.match(result.error, /has a password column/)
  })
}
