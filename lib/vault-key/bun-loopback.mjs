// Older Bun HTTP clients implement requests with fetch. That transport hides
// partial status lines, adds headers and can consult the environment's proxy.
// Use a direct socket and Bun's native HTTP/1 parser on those runtimes.
import { validateHeaderValue } from 'node:http';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { PassThrough } from 'node:stream';

const require = createRequire(import.meta.url);

export function sendBunLoopback(options, body, receive, observe, invalid) {
  const { HTTPParser } = require('node:_http_common');
  const headers = [];
  for (const [name, value] of Object.entries(options.headers)) {
    validateHeaderValue(name, value);
    headers.push(name + ': ' + value);
  }
  const head = ['POST /v1/image HTTP/1.1', ...headers, '', ''].join('\r\n');
  const parser = new HTTPParser();
  parser.initialize(HTTPParser.RESPONSE, {}, options.maxHeaderSize, HTTPParser.kLenientNone);
  const socket = connect({ host: '127.0.0.1', port: options.port });
  let response;
  let rawHeaders = [];
  parser[HTTPParser.kOnHeaders] = pairs => { rawHeaders.push(...pairs); };
  parser[HTTPParser.kOnHeadersComplete] = (_major, _minor, pairs, _method, _url, status) => {
    if (pairs) rawHeaders.push(...pairs);
    if (status >= 100 && status < 200 && status !== 101) {
      rawHeaders = [];
      return;
    }
    if (response) return;
    response = new PassThrough();
    response.statusCode = status;
    response.rawHeaders = rawHeaders;
    response.headers = Object.create(null);
    for (let i = 0; i < rawHeaders.length; i += 2) {
      response.headers[rawHeaders[i].toLowerCase()] = rawHeaders[i + 1];
    }
    response.once('close', () => socket.destroy());
    receive(response);
  };
  parser[HTTPParser.kOnBody] = bytes => {
    if (response && !response.destroyed && !response.write(bytes)) {
      socket.pause();
      response.once('drain', () => socket.resume());
    }
  };
  parser[HTTPParser.kOnMessageComplete] = () => {
    if (response) {
      response.complete = true;
      response.end();
    }
  };
  observe(socket);
  socket.once('connect', () => socket.write(Buffer.concat([Buffer.from(head, 'latin1'), body])));
  socket.on('data', chunk => {
    const result = parser.execute(chunk);
    if (result instanceof Error) socket.destroy(result);
  });
  socket.once('end', () => parser.finish());
  socket.once('error', invalid);
  socket.once('close', () => {
    parser.close();
    if (!response?.complete) {
      response?.destroy();
      invalid();
    }
  });
  return socket;
}
