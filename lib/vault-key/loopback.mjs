// Send directly to loopback so proxy settings cannot redirect the request.
import { validateHeaderValue } from 'node:http';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { PassThrough } from 'node:stream';

const require = createRequire(import.meta.url);

// Check the private parser interface before opening a socket with a lease credential.
function loadResponseParser() {
  const { HTTPParser } = require('node:_http_common');
  const slots = ['kOnHeaders', 'kOnHeadersComplete', 'kOnBody', 'kOnMessageComplete'].map(key => HTTPParser?.[key]);
  if (typeof HTTPParser !== 'function' || !Number.isInteger(HTTPParser.RESPONSE) || HTTPParser.kLenientNone !== 0 ||
      !slots.every(slot => Number.isInteger(slot) && slot >= 0) || new Set(slots).size !== slots.length ||
      !['initialize', 'execute', 'finish', 'close'].every(key => typeof HTTPParser.prototype?.[key] === 'function')) {
    throw Error('Loopback requires a compatible node:_http_common.HTTPParser');
  }
  return HTTPParser;
}

export function sendLoopback(port, headers, body, receive, observe, invalid, path = '/v1/image') {
  const lines = [];
  for (const [name, value] of Object.entries(headers)) {
    validateHeaderValue(name, value);
    lines.push(name + ': ' + value);
  }
  const head = ['POST ' + path + ' HTTP/1.1',...lines, '', ''].join('\r\n');
  let HTTPParser, parser, socket;
  let parserOpen = true;
  const closeParser = () => {
    if (!parserOpen) return;
    parserOpen = false;
    try { parser?.close(); } catch {}
  };
  try {
    HTTPParser = loadResponseParser();
    parser = new HTTPParser();
    parser.initialize(HTTPParser.RESPONSE, {}, 8192, HTTPParser.kLenientNone);
  } catch {
    closeParser();
    return null; // Parser setup failed before a socket was opened.
  }
  try {
    socket = connect({ host: '127.0.0.1', port });
    return attach(HTTPParser, parser, closeParser, socket, head, body, receive, observe, invalid);
  } catch (error) {
    socket?.destroy();
    closeParser();
    throw error;
  }
}

function attach(HTTPParser, parser, closeParser, socket, head, body, receive, observe, invalid) {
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
    closeParser();
    if (!response?.complete) {
      response?.destroy();
      invalid();
    }
  });
  return socket;
}
