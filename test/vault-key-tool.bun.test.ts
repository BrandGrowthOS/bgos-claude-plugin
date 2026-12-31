import { onTestFinished, test } from 'bun:test';
import { registerToolTests } from './helpers/vault-key-tool.ts';

registerToolTests((name, run, skip) => {
  test.skipIf(Boolean(skip))(name, () => run({ after: fn => onTestFinished(fn) }));
});
