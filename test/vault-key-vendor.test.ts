import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, '..');
const pinPath = 'lib/vault-key-core/vendor.json';
const codec = 'lib/vault-key-core/wire.cjs';
const fixture = 'test/fixtures/vault-key/';
const files = [codec, ...['vectors.json', 'check-vectors.cjs', 'fake-provider.cjs'].map(name => fixture + name)];
const bytes = (path: string) => readFileSync(join(root, path));

test('every vendored file matches its pin', () => {
  const pin = JSON.parse(bytes(pinPath).toString());
  assert.deepEqual(Object.keys(pin.files).sort(), [...files].sort());
  for (const file of files) {
    assert.match(pin.files[file].sourceCommit, /^[a-f0-9]{40}$/);
    assert.equal(createHash('sha256').update(bytes(file)).digest('hex'), pin.files[file].sha256, file);
  }
});

test('golden vectors pass', () => {
  const wire = require(join(root, codec));
  const vectors = require(join(root, fixture, 'vectors.json'));
  const checker = require(join(root, fixture, 'check-vectors.cjs'));
  assert.equal(checker.run(vectors, wire, wire.nodeCrypto()), 517);
});

function checkerFixture(t: TestContext, pinPending: unknown) {
  const scratch = mkdtempSync(join(tmpdir(), 'vault-pin-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  for (const file of [pinPath, ...files]) {
    const dest = join(scratch, file);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(root, file), dest);
  }
  const manifest = JSON.parse(bytes(pinPath).toString());
  writeFileSync(join(scratch, pinPath), JSON.stringify({ ...manifest, pinPending }));
  const run = () => spawnSync(process.execPath, [join(root, 'scripts/check-vault-key-source.mjs')], {
    cwd: scratch, encoding: 'utf8',
  });
  return { run, scratch };
}

test('the checker refuses a pending source pin', t => {
  const { run } = checkerFixture(t, true);
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /pin waits on its source change/i);
});

for (const pending of ['true', 1, undefined]) {
  test(`the checker refuses a pin with flag ${JSON.stringify(pending)}`, t => {
    const result = checkerFixture(t, pending).run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /pin waits on its source change/i);
  });
}

test('the pin gates the workflow after both test jobs report', () => {
  const workflow = bytes('.github/workflows/tests.yml').toString();
  const jobs = new Map([...workflow.matchAll(/^  ([\w-]+):\n((?:    .*\n|\n)*)/gm)]
    .map(match => [match[1], match[2]]));
  for (const name of ['test', 'test-windows']) {
    assert.match(jobs.get(name) ?? '', /run: npm test/);
    assert.doesNotMatch(jobs.get(name) ?? '', /check-vault-key-source/);
  }
  const gate = jobs.get('verify-vault-key-pin') ?? '';
  assert.match(gate, /needs: \[test, test-windows\]/);
  assert.match(gate, /if: \$\{\{ !cancelled\(\) \}\}/);
  assert.match(gate, /run: node scripts\/check-vault-key-source\.mjs\n/);
  assert.doesNotMatch(gate, /continue-on-error/);
});

test('the checker accepts a settled source pin', t => {
  const { run } = checkerFixture(t, false);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
});

test('a one byte change is caught', t => {
  const { run, scratch } = checkerFixture(t, false);
  const changed = bytes(codec);
  changed[0] ^= 1;
  writeFileSync(join(scratch, codec), changed);
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /wire\.cjs/);
});

test('vendored files carry no review id or date', () => {
  for (const file of files)
    assert.doesNotMatch(bytes(file).toString(), /\bRV[A-Z0-9]{4,}\b|\b20\d\d-\d\d-\d\d\b/, file);
});

test('vendored code carries no lane model name or open gap word', () => {
  const words = /\b(?:[o]pus|[s]onnet|[h]aiku|[f]able|[c]odex|[r]esidual|[k]nown gap|[n]ot yet|[t]odo|[b]ypass)\b/i;
  for (const file of files.filter(name => name.endsWith('.cjs')))
    assert.doesNotMatch(bytes(file).toString(), words, file);
});
