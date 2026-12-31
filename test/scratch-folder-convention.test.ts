/**
 * Check tests and helpers even on platforms where they are skipped. This is a
 * file-level check. A file with several fixtures can still miss one cleanup.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import ts from 'typescript'

const TEST_DIR = import.meta.dirname

// This standalone Windows smoke keeps the packaged install as evidence.
// Remove the entry when it stops doing so. No collected test is exempt.
const RETAINED = ['helpers/packaged-browser-bootstrap-smoke.ts']

function sources(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sources(path))
    else if (/\.[cm]?[jt]sx?$/.test(entry.name)) out.push(path)
  }
  return out
}

function nameOf(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node) || ts.isStringLiteral(node)) return node.text
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) return node.argumentExpression.text
  if (ts.isParenthesizedExpression(node)) return nameOf(node.expression)
}

function recursiveOption(options: ts.Expression | undefined): boolean {
  return !!options && ts.isObjectLiteralExpression(options) && options.properties.some((p) =>
    ts.isPropertyAssignment(p) && nameOf(p.name) === 'recursive' && p.initializer.kind === ts.SyntaxKind.TrueKeyword)
}

/** Look for calls, so imports, comments and strings containing example code never count as cleanup. */
function missingCleanup(source: string, file = 'fixture.ts'): boolean {
  if (!source.includes('mkdtemp')) return false
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest)
  const aliases = new Map<string, string>()
  let creates = false
  let removes = false

  function visit(node: ts.Node): void {
    if (ts.isImportSpecifier(node) || ts.isBindingElement(node) || ts.isVariableDeclaration(node)) {
      const from = ts.isVariableDeclaration(node) ? node.initializer : node.propertyName
      const original = from && nameOf(from)
      if (original && ts.isIdentifier(node.name)) aliases.set(node.name.text, original)
    }
    if (ts.isCallExpression(node)) {
      const called = nameOf(node.expression)
      const name = ts.isIdentifier(node.expression) ? aliases.get(node.expression.text) ?? called : called
      if (name === 'mkdtemp' || name === 'mkdtempSync') creates = true
      if (name === 'rmdir' || name === 'rmdirSync' || name === 'rimraf' || name === 'removeScratchDir') removes = true
      if ((name === 'rm' || name === 'rmSync') && recursiveOption(node.arguments[1])) removes = true
    }
    ts.forEachChild(node, visit)
  }

  visit(tree)
  return creates && !removes
}

test('test files that create temp folders use scratchDir or remove their folders', () => {
  const offenders = sources(TEST_DIR)
    .filter(file => missingCleanup(readFileSync(file, 'utf8'), file))
    .map(file => relative(TEST_DIR, file).replaceAll('\\', '/'))
    .sort()
  assert.ok(RETAINED.length <= 1 && RETAINED.every(file => file.startsWith('helpers/')), 'the exception list can only shrink')
  assert.deepEqual(offenders, RETAINED, 'Use scratchDir from helpers/scratch-dirs or remove the exact folder in teardown. Drop stale exceptions.')
})

test('a bare temp folder still counts alongside unrelated cleanup or a scratchDir import', () => {
  for (const source of [
    "import { mkdtempSync, rmSync } from 'node:fs'\nconst dir = mkdtempSync ('x-')",
    "import { mkdtemp as make } from 'node:fs/promises'\nawait make('x-')",
    "const { mkdtempSync: make } = require('fs')\nmake('x-')",
    "const make = fs.mkdtempSync\nmake('x-')",
    "fs.promises.mkdtemp('x-') // rmSync(dir, { recursive: true })",
    "fs['mkdtempSync']('x-')\nrmSync('other.txt', { force: true })",
    "import { scratchDir } from './helpers/scratch-dirs'\nscratchDir('a-')\nfs.mkdtempSync('b-')",
  ]) assert.equal(missingCleanup(source), true, source)
})

test('the guard accepts managed folders, actual cleanup and examples that never run', () => {
  for (const source of [
    "import { mkdtempSync } from 'node:fs'",
    "const example = 'mkdtempSync(prefix)'",
    "const dir = scratchDir('x-')",
    "const dir = mkdtempSync('x-')\nt.after(() => rmSync(dir, { recursive: true, force: true }))",
    "const dir = await fs.mkdtemp('x-')\ntry { work(dir) } finally { await fs.rm(dir, { recursive: true }) }",
  ]) assert.equal(missingCleanup(source), false, source)
})
