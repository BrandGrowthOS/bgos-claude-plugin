import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('golden vectors pass', () => {
  const wire = require('../lib/vault-key-core/wire.cjs');
  const vectors = require('./fixtures/vault-key/vectors.json');
  const checker = require('./fixtures/vault-key/check-vectors.cjs');
  expect(checker.run(vectors, wire, wire.nodeCrypto())).toBe(517);
});
