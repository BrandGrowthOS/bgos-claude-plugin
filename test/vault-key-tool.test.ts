import test from 'node:test';
import { registerToolTests } from './helpers/vault-key-tool.ts';

registerToolTests((name, run, skip) => {
  test(name, { skip }, t => run({ after: fn => t.after(fn) }));
});
