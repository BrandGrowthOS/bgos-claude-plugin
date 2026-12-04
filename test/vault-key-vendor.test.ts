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

type Step = { name?: string; run?: string; if?: string; env?: Record<string, string> };
type Workflow = { jobs: Record<string, { needs?: string[]; if?: string; env?: unknown; steps: Step[] }>; env?: unknown };
const command = 'node scripts/check-vault-key-source.mjs';
const trustedEvents = "github.event_name == 'push' || github.event_name == 'schedule'";

function testWorkflow(): Workflow {
  const parsed = spawnSync('bun', ['-e', 'console.log(JSON.stringify(Bun.YAML.parse(await Bun.stdin.text())))'], {
    input: bytes('.github/workflows/tests.yml'), encoding: 'utf8',
  });
  assert.equal(parsed.status, 0, parsed.error?.message ?? parsed.stderr);
  return JSON.parse(parsed.stdout);
}

test('the pin gates the workflow after both test jobs report', () => {
  checkPinGate(testWorkflow());
});

// Each leak hands the credential beyond its step: a file under a secrets folder, or
// the runner files that carry values into later steps and jobs.
const leaks = {
  'a path under /secrets/': 'printf %s "$BGOS_SOURCE_READ_TOKEN" > "$RUNNER_TEMP/secrets/source-token"',
  'the GITHUB_ENV file': 'echo "SOURCE_TOKEN=$BGOS_SOURCE_READ_TOKEN" >> "$GITHUB_ENV"',
  'the GITHUB_OUTPUT file': 'echo "token=$BGOS_SOURCE_READ_TOKEN" >> "$GITHUB_OUTPUT"',
};
for (const [target, run] of Object.entries(leaks)) {
  test(`the pin gate refuses a credential step that writes ${target}`, () => {
    const workflow = testWorkflow();
    workflow.jobs['verify-vault-key-pin'].steps.push({ name: 'Leak', if: trustedEvents, run,
      env: { BGOS_SOURCE_READ_TOKEN: '${{ secrets.BGOS_SOURCE_READ_TOKEN }}' } });
    assert.throws(() => checkPinGate(workflow), /a credential must stay within its step/);
  });
}

function checkPinGate({ jobs, env }: Workflow) {
  for (const name of ['test', 'test-windows']) {
    const steps: Step[] = jobs[name].steps;
    assert.ok(steps.some(step => step.run === 'npm test'));
    assert.ok(steps.every(step => !step.run?.includes('check-vault-key-source')));
  }
  const gate = jobs['verify-vault-key-pin'];
  assert.deepEqual(gate.needs, ['test', 'test-windows']);
  assert.equal(gate.if, '${{ !cancelled() }}');
  assert.doesNotMatch(JSON.stringify(gate), /continue-on-error/);
  const steps: Step[] = gate.steps;
  const offline = steps.filter(step => step.run === command);
  assert.equal(offline.length, 1);
  assert.equal(offline[0].if, undefined);
  const credential = /BGOS_SOURCE_READ_TOKEN|\bsecrets\s*[.\[]|\bgithub\.token/i;
  for (const scope of [env, gate.env, offline[0].env]) {
    assert.doesNotMatch(JSON.stringify(scope ?? {}), credential,
      'the offline pin must run without a credential in its environment');
  }
  const weeklyDrift = `always() && (${trustedEvents}) && github.event.schedule == '41 4 * * 1'`;
  const live = steps.filter(step => step.run === command + ' --live');
  const drift = steps.filter(step => step.run === command + ' --drift');
  assert.equal(live.length, 1);
  assert.equal(drift.length, 1);
  for (const step of [live[0], drift[0]]) {
    assert.equal(step.env?.BGOS_SOURCE_READ_TOKEN, '${{ secrets.BGOS_SOURCE_READ_TOKEN }}');
  }
  for (const step of steps.filter(step => credential.test(JSON.stringify(step)))) {
    assert.equal(step.if, step === drift[0] ? weeklyDrift : trustedEvents,
      'every step with a credential must check the trusted event');
    assert.doesNotMatch(JSON.stringify(step), /\/secrets\/|\bGITHUB_(?:ENV|OUTPUT)\b/i,
      'a credential must stay within its step');
  }
}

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
