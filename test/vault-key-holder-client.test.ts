import test from 'node:test';
import { registerHolderClientTests } from './helpers/vault-key-holder-client.ts';

registerHolderClientTests((name, run, skip) => {
  test(name, { skip }, t => run({
    after: fn => t.after(fn),
    watchTimeouts() {
      const timer = t.mock.method(globalThis, 'setTimeout');
      return () => timer.mock.calls.map(call => Number(call.arguments[1]));
    },
  }));
});
