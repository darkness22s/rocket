'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const http = require('http');
const { acceptKey, completeHandshake, encodeFrame, FrameParser, relayToTcp, OP } = require('../src/wsProxy.js');

// Client frames are masked. This helper builds one the way a browser does.
function maskedFrame(payload, opcode = OP.BINARY) {
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
  return Buffer.concat([header, mask, body]);
}

test('handshake accept key matches the RFC 6455 example', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('server frames are unmasked and use the right length encoding', () => {
  for (const len of [0, 1, 125, 126, 65535, 65536]) {
    const payload = Buffer.alloc(len, 7);
    const frame = encodeFrame(payload);
    assert.equal(frame[0], 0x80 | OP.BINARY);
    assert.equal(frame[1] & 0x80, 0, 'server frames must not be masked');
    let headerLen = 2;
    if (len >= 65536) headerLen = 10;
    else if (len >= 126) headerLen = 4;
    assert.equal(frame.length, headerLen + len);
    assert.deepEqual(frame.subarray(headerLen), payload);
  }
});

test('parser unmasks client frames across arbitrary chunk boundaries', () => {
  const payload = Buffer.from('RFB 003.008\n');
  const wire = Buffer.concat([maskedFrame(payload), maskedFrame(Buffer.alloc(300, 9))]);
  const parser = new FrameParser();
  const frames = [];
  for (let i = 0; i < wire.length; i += 3) {
    frames.push(...parser.push(wire.subarray(i, i + 3)));
  }
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0].payload, payload);
  assert.equal(frames[1].payload.length, 300);
  assert.equal(frames[1].payload[0], 9);
});

test('parser handles 64-bit lengths', () => {
  const payload = Buffer.alloc(70000, 3);
  const frames = new FrameParser().push(maskedFrame(payload));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].payload.length, 70000);
});

test('parser rejects unmasked client frames', () => {
  const unmasked = Buffer.from([0x82, 0x02, 0x41, 0x42]);
  assert.throws(() => new FrameParser().push(unmasked), /must be masked/);
});

test('ping frames are reported with their opcode', () => {
  const frames = new FrameParser().push(maskedFrame(Buffer.from('hi'), OP.PING));
  assert.equal(frames[0].opcode, OP.PING);
  assert.deepEqual(frames[0].payload, Buffer.from('hi'));
});

// --- End to end: a real HTTP upgrade and TCP socket, with a fake VNC server standing in for the guest. ---

// Listens on an ephemeral port and tracks every connection, so stop() can end the test cleanly.
function listen(server) {
  const sockets = new Set();
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.stop = () => {
    for (const s of sockets) s.destroy();
    server.close();
  };
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// Same wiring as src/server.js: complete the handshake, then relay to the VNC port.
async function startRelay(vncPort) {
  const server = http.createServer((req, res) => res.destroy());
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (!completeHandshake(req, socket)) return socket.destroy();
    relayToTcp(socket, head, '127.0.0.1', vncPort);
  });
  return { server, port: await listen(server) };
}

// Sends an upgrade request and resolves with the raw 101 response and any bytes that followed it.
function upgrade(port, extraHeaders) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        'GET /vms/desk/screen HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n' + extraHeaders + '\r\n',
      );
    });
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      sock.off('data', onData);
      resolve({ sock, response: buf.subarray(0, end).toString(), rest: buf.subarray(end + 4) });
    };
    sock.on('data', onData);
    sock.on('error', reject);
  });
}

// Reads one unmasked server frame (payloads under 126 bytes) from the socket, starting with any leftover bytes.
function readServerFrame(sock, leftover) {
  return new Promise((resolve) => {
    let buf = leftover;
    const tryParse = () => {
      if (buf.length >= 2 && buf.length >= 2 + buf[1]) {
        const len = buf[1];
        sock.off('data', onData);
        return resolve({ opcode: buf[0] & 0x0f, payload: buf.subarray(2, 2 + len) });
      }
      return false;
    };
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      tryParse();
    };
    sock.on('data', onData);
    tryParse();
  });
}

test('handshake echoes the "binary" subprotocol that noVNC requests', async () => {
  const vnc = net.createServer((c) => c.destroy());
  const vncPort = await listen(vnc);
  const relay = await startRelay(vncPort);
  let sock;
  try {
    const up = await upgrade(relay.port, 'Sec-WebSocket-Protocol: binary\r\n');
    sock = up.sock;
    assert.match(up.response, /^HTTP\/1\.1 101 /);
    assert.ok(up.response.includes('Sec-WebSocket-Protocol: binary'), 'browser handshake needs the subprotocol echoed');
  } finally {
    sock?.destroy();
    relay.server.stop();
    vnc.stop();
  }
});

test('handshake without a subprotocol request does not invent one', async () => {
  const vnc = net.createServer((c) => c.destroy());
  const vncPort = await listen(vnc);
  const relay = await startRelay(vncPort);
  let sock;
  try {
    const up = await upgrade(relay.port, '');
    sock = up.sock;
    assert.match(up.response, /^HTTP\/1\.1 101 /);
    assert.ok(!up.response.includes('Sec-WebSocket-Protocol'));
  } finally {
    sock?.destroy();
    relay.server.stop();
    vnc.stop();
  }
});

test('relay carries bytes both ways between the WebSocket and the VNC port', async () => {
  let fromClient = null;
  const vnc = net.createServer((c) => {
    c.once('data', (d) => {
      fromClient = d;
      c.write('RFB 003.008\n');
    });
  });
  const vncPort = await listen(vnc);
  const relay = await startRelay(vncPort);
  let sock;
  try {
    const up = await upgrade(relay.port, 'Sec-WebSocket-Protocol: binary\r\n');
    sock = up.sock;
    sock.write(maskedFrame(Buffer.from('RFB 003.003\n')));
    const frame = await readServerFrame(sock, up.rest);
    assert.equal(frame.opcode, OP.BINARY);
    assert.equal(frame.payload.toString(), 'RFB 003.008\n');
    assert.equal(fromClient.toString(), 'RFB 003.003\n');
  } finally {
    sock?.destroy();
    relay.server.stop();
    vnc.stop();
  }
});
