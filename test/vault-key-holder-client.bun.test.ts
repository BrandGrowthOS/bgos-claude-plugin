import { spyOn, onTestFinished, test } from 'bun:test';
import { registerHolderClientTests } from './helpers/vault-key-holder-client.ts';

registerHolderClientTests((name, run, skip) => {
  test.skipIf(Boolean(skip))(name, () => run({
    after: fn => onTestFinished(fn),
    watchTimeouts() {
      const timer = spyOn(globalThis, 'setTimeout');
      onTestFinished(() => { timer.mockRestore(); });
      return () => timer.mock.calls.map(args => Number(args[1]));
    },
  }));
});
