// Minimal WebSocket server (RFC 6455) that relays binary frames to a TCP port.
// Used to carry the VNC byte stream from a desktop VM to the desktop app's screen viewer.
// Zero dependencies: only the handshake, masked client frames, and binary/ping/close frames are handled.
'use strict';

const crypto = require('crypto');
const net = require('net');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };
const MAX_FRAME = 16 * 1024 * 1024;

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

// Writes the 101 response. Returns false (and writes nothing) when the request is not a WebSocket upgrade.
// A client that offers the "binary" subprotocol must get it back, or it fails the handshake (RFC 6455 4.1).
// The vendored noVNC sends no subprotocol by default, so this path is only a safety net.
function completeHandshake(req, socket) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (!key || upgrade !== 'websocket' || req.headers['sec-websocket-version'] !== '13') return false;
  const requested = String(req.headers['sec-websocket-protocol'] || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const protocol = requested.includes('binary') ? 'Sec-WebSocket-Protocol: binary\r\n' : '';
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      protocol +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  );
  return true;
}

// Builds one unmasked server-to-client frame.
function encodeFrame(payload, opcode = OP.BINARY) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

// Incremental parser for client-to-server frames (these must be masked per RFC 6455).
class FrameParser {
  constructor() {
    this.buf = Buffer.alloc(0);
  }

  // Feeds bytes and returns every complete frame: { opcode, payload }.
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames = [];
    for (;;) {
      if (this.buf.length < 2) break;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < 4) break;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) break;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) throw new Error('websocket frame too large');
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_FRAME) throw new Error('websocket frame too large');
      if (!masked) throw new Error('client websocket frames must be masked');
      const total = offset + 4 + len;
      if (this.buf.length < total) break;
      const mask = this.buf.subarray(offset, offset + 4);
      const payload = Buffer.from(this.buf.subarray(offset + 4, total));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(total);
      frames.push({ opcode: b0 & 0x0f, payload });
    }
    return frames;
  }
}

// Relays a WebSocket connection to host:port. Each binary/continuation payload is written to TCP as-is,
// and TCP bytes are sent back as binary frames. Closing either side closes both.
function relayToTcp(socket, head, host, port) {
  const tcp = net.connect({ host, port });
  const parser = new FrameParser();
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    socket.destroy();
    tcp.destroy();
  };

  const handleFrames = (chunk) => {
    let frames;
    try {
      frames = parser.push(chunk);
    } catch {
      return close();
    }
    for (const frame of frames) {
      if (frame.opcode === OP.BINARY || frame.opcode === OP.CONT || frame.opcode === OP.TEXT) {
        tcp.write(frame.payload);
      } else if (frame.opcode === OP.PING) {
        socket.write(encodeFrame(frame.payload, OP.PONG));
      } else if (frame.opcode === OP.CLOSE) {
        socket.write(encodeFrame(Buffer.alloc(0), OP.CLOSE));
        return close();
      }
    }
  };

  tcp.on('data', (data) => {
    if (!closed) socket.write(encodeFrame(data));
  });
  tcp.on('error', close);
  tcp.on('close', close);
  socket.on('data', handleFrames);
  socket.on('error', close);
  socket.on('close', close);
  if (head && head.length) handleFrames(head);
}

module.exports = { acceptKey, completeHandshake, encodeFrame, FrameParser, relayToTcp, OP };
