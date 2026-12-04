import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const sourceFiles = {
  'lib/vault-key-core/wire.cjs': 'frontend/electron-app/vault-key/wire.cjs',
  ...Object.fromEntries(['vectors.json', 'check-vectors.cjs', 'fake-provider.cjs'].map(name => [
    'test/fixtures/vault-key/' + name, 'e2e/fixture-rig/vault-key-contract/' + name,
  ])),
};

async function upstream(source, ref) {
  const token = process.env.BGOS_SOURCE_READ_TOKEN;
  assert.ok(token, 'source read credential required');
  const url = 'https://api.github.com/repos/BrandGrowthOS/BGOS/contents/' + source + '?ref=' + ref;
  const response = await fetch(url, {
    headers: { Accept: 'application/vnd.github.raw+json', Authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(30000), redirect: 'error',
  });
  if (!response.ok) throw Error('source read failed (' + response.status + ')');
  return Buffer.from(await response.arrayBuffer());
}

async function verify() {
  const mode = process.argv[2];
  assert.ok(!mode || ['--live', '--drift'].includes(mode), 'unknown verification option');
  const { pinPending, files } = JSON.parse(readFileSync('lib/vault-key-core/vendor.json', 'utf8'));
  assert.notEqual(pinPending, true, 'The vault key pin waits on its source change.');
  assert.deepEqual(Object.keys(files).sort(), Object.keys(sourceFiles).sort());
  for (const [file, source] of Object.entries(sourceFiles)) {
    const pin = files[file];
    assert.equal(pin.source, source);
    assert.match(pin.sourceCommit, /^[a-f0-9]{40}$/);
    const bytes = readFileSync(file);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), pin.sha256, file + ' differs from its pin');
    if (mode === '--live') {
      assert.ok(bytes.equals(await upstream(source, pin.sourceCommit)), file + ' differs from its pinned source');
    } else if (mode === '--drift') {
      if (!bytes.equals(await upstream(source, 'main'))) console.log('Source has changed on main: ' + file);
    }
  }
  console.log('Verified all four contract files.');
}

verify().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
