import { spyOn, onTestFinished, test } from 'bun:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { registerHolderClientTests, setup } from './helpers/vault-key-holder-client.ts';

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

test('a fresh runtime sends the image directly while both proxies are set', async () => {
  const { home, holder } = await setup({ after: fn => onTestFinished(fn) });
  let connections = 0;
  const trap = createServer(socket => { connections++; socket.destroy(); });
  trap.listen(0, '127.0.0.1');
  await once(trap, 'listening');
  onTestFinished(() => new Promise<void>(resolve => trap.close(() => resolve())));
  const address = trap.address();
  assert.ok(address && typeof address === 'object');
  const proxy = 'http://127.0.0.1:' + address.port;
  const env = { ...process.env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy,
    https_proxy: proxy, ALL_PROXY: proxy, all_proxy: proxy, NO_PROXY: '', no_proxy: '' };
  try {
    await promisify(execFile)(process.execPath, ['-e',
      "import { useHolder } from './helpers/vault-key-holder-client.ts'; await useHolder(process.argv[1]);",
      home], { cwd: import.meta.dirname, env, timeout: 8000 });
  } finally {
    assert.equal(connections, 0, 'the proxy received a connection');
  }
  assert.equal(holder.claimCount, 1);
});
