// ========================================================
// CIS 583 - Zero-Dependency RFC 6455 WebSocket Adapter
// Enables direct comparative benchmarking vs HTTP Polling & SSE
// ========================================================

const crypto = require("crypto");

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeTextFrame(text) {
  const payload = Buffer.from(String(text), "utf8");
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x81; // FIN=1, opcode=0x1 (text)
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

function encodeControlFrame(opcode, payload = Buffer.alloc(0)) {
  const len = Math.min(125, payload.length);
  const frame = Buffer.allocUnsafe(2 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  frame[1] = len;
  if (len > 0) payload.copy(frame, 2, 0, len);
  return frame;
}

function attachWebSocketUpgrade(server, getSnapshotFn, pathname = "/api/ws") {
  const wsClients = new Set();

  server.on("upgrade", (req, socket) => {
    let urlPath = "/";
    try {
      urlPath = new URL((req.url || "/").replace(/^\/+/, "/"), "http://localhost").pathname;
    } catch (e) {
      socket.destroy();
      return;
    }

    if (urlPath !== pathname) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash("sha1")
      .update(String(key).trim() + WS_MAGIC_GUID)
      .digest("base64");

    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    wsClients.add(socket);
    if (getSnapshotFn) {
      try {
        socket.write(encodeTextFrame(JSON.stringify({ event: "state_update", data: getSnapshotFn() })));
      } catch (e) {
        wsClients.delete(socket);
      }
    }

    socket.on("data", chunk => {
      if (chunk.length < 2) return;
      const opcode = chunk[0] & 0x0f;
      if (opcode === 0x8) {
        // Close frame
        try { socket.end(encodeControlFrame(0x8)); } catch (e) {}
        wsClients.delete(socket);
      } else if (opcode === 0x9) {
        // Ping -> Pong
        try { socket.write(encodeControlFrame(0xA)); } catch (e) {}
      }
    });

    const cleanup = () => wsClients.delete(socket);
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });

  function broadcast(snapshotObj) {
    if (wsClients.size === 0) return;
    const frame = encodeTextFrame(JSON.stringify({ event: "state_update", data: snapshotObj }));
    for (const sock of wsClients) {
      try {
        sock.write(frame);
      } catch (e) {
        wsClients.delete(sock);
      }
    }
  }

  function closeAll() {
    for (const sock of wsClients) {
      try { sock.destroy(); } catch (e) {}
    }
    wsClients.clear();
  }

  return { wsClients, broadcast, closeAll };
}

module.exports = {
  encodeTextFrame,
  attachWebSocketUpgrade
};
