// ========================================================
// CIS 583 - Multi-Transport Empirical Load & Latency Benchmark
// Compares REST HTTP Polling (500ms/1000ms), SSE (/api/stream),
// and Zero-Dependency RFC 6455 WebSockets (/api/ws)
// ========================================================

const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { createAppServer } = require("../../server");
const { summarizeLatencies, toCsv, toMarkdown, buildLatencySvg } = require("./report-formatter");

const RESULTS_DIR = path.join(__dirname, "results");

function connectRawWebSocket(port, onStateMessage, onBytes) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      const key = crypto.randomBytes(16).toString("base64");
      socket.write(
        "GET /api/ws HTTP/1.1\r\n" +
        `Host: 127.0.0.1:${port}\r\n` +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Key: ${key}\r\n` +
        "Sec-WebSocket-Version: 13\r\n\r\n"
      );
    });

    let handshakeDone = false;
    let buf = Buffer.alloc(0);

    socket.on("data", chunk => {
      onBytes(chunk.length);
      buf = Buffer.concat([buf, chunk]);

      if (!handshakeDone) {
        const hdrEnd = buf.indexOf("\r\n\r\n");
        if (hdrEnd === -1) return;
        handshakeDone = true;
        buf = buf.slice(hdrEnd + 4);
        resolve(socket);
      }

      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        if (buf.length < offset + len) return;
        const payload = buf.slice(offset, offset + len);
        buf = buf.slice(offset + len);
        if (opcode === 0x1) {
          try {
            const msg = JSON.parse(payload.toString("utf8"));
            if (msg && msg.data && msg.data.version) onStateMessage(msg.data);
          } catch (e) {}
        }
      }
    });

    socket.on("error", reject);
  });
}

async function runCell({ baseUrl, port, operatorToken, transport, clientCount, durationSec, mutationIntervalMs }) {
  const commitTimesNs = new Map();
  const seenPerClient = Array.from({ length: clientCount }, () => new Set());
  const samplesMs = [];
  let wireBytes = 0;
  let httpRequests = 0;
  const closers = [];

  function recordObservation(clientIdx, snapshot) {
    if (!snapshot || typeof snapshot.version !== "number") return;
    const seen = seenPerClient[clientIdx];
    const recvNs = process.hrtime.bigint();
    for (const [ver, tCommit] of commitTimesNs.entries()) {
      if (snapshot.version >= ver && !seen.has(ver)) {
        seen.add(ver);
        const ms = Number(recvNs - tCommit) / 1e6;
        if (ms >= 0) samplesMs.push(ms);
      }
    }
  }

  // Establish clients according to transport
  if (transport.startsWith("polling-")) {
    const periodMs = Number(transport.replace("polling-", "").replace("ms", ""));
    const timers = [];
    for (let i = 0; i < clientCount; i++) {
      const jitter = Math.floor((i / clientCount) * periodMs);
      const t = setTimeout(() => {
        const iv = setInterval(async () => {
          try {
            httpRequests++;
            const res = await fetch(`${baseUrl}/api/state`);
            const text = await res.text();
            wireBytes += Buffer.byteLength(text, "utf8") + 180;
            recordObservation(i, JSON.parse(text));
          } catch (e) {}
        }, periodMs);
        timers.push(iv);
      }, jitter);
      timers.push(t);
    }
    closers.push(() => timers.forEach(clearInterval));
  } else if (transport === "sse") {
    const controllers = [];
    await Promise.all(Array.from({ length: clientCount }, async (_, i) => {
      const ac = new AbortController();
      controllers.push(ac);
      httpRequests++;
      const res = await fetch(`${baseUrl}/api/stream`, { signal: ac.signal });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let acc = "";
      (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            wireBytes += value.byteLength;
            acc += decoder.decode(value, { stream: true });
            let sep;
            while ((sep = acc.indexOf("\n\n")) !== -1) {
              const block = acc.slice(0, sep);
              acc = acc.slice(sep + 2);
              const dataLine = block.split("\n").find(l => l.startsWith("data: "));
              if (dataLine) {
                try {
                  recordObservation(i, JSON.parse(dataLine.slice(6)));
                } catch (e) {}
              }
            }
          }
        } catch (e) {}
      })();
    }));
    closers.push(() => controllers.forEach(c => c.abort()));
  } else if (transport === "websocket") {
    const sockets = await Promise.all(
      Array.from({ length: clientCount }, (_, i) =>
        connectRawWebSocket(
          port,
          snap => recordObservation(i, snap),
          bytes => { wireBytes += bytes; }
        )
      )
    );
    httpRequests += clientCount; // Initial HTTP Upgrade handshake count
    closers.push(() => sockets.forEach(s => { try { s.destroy(); } catch (e) {} }));
  }

  // Warmup pause
  await new Promise(r => setTimeout(r, 250));

  const initSnap = await (await fetch(`${baseUrl}/api/state`)).json();
  const baseVersion = initSnap.version || 1;

  const cpuStart = process.cpuUsage();
  const mutStartMs = Date.now();
  let mutations = 0;
  let toggle = false;

  while (Date.now() - mutStartMs < durationSec * 1000) {
    toggle = !toggle;
    const status = toggle ? "En Route" : "Loaded";
    const expectedVersion = baseVersion + mutations + 1;
    commitTimesNs.set(expectedVersion, process.hrtime.bigint());
    mutations++;

    const res = await fetch(`${baseUrl}/api/packages`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${operatorToken}`
      },
      body: JSON.stringify({ tracking: "PKG10234", status })
    });
    const body = await res.json();
    if (body && body.package) {
      await new Promise(r => setTimeout(r, mutationIntervalMs));
    }
  }

  // Drain tail for push / final poll window
  const drainMs = transport === "polling-1000ms" ? 1100 : (transport === "polling-500ms" ? 600 : 180);
  await new Promise(r => setTimeout(r, drainMs));

  const cpuDiff = process.cpuUsage(cpuStart);
  const rssMb = process.memoryUsage().rss / (1024 * 1024);

  closers.forEach(fn => fn());

  return {
    transport,
    clients: clientCount,
    durationSec,
    mutations,
    latency: summarizeLatencies(samplesMs),
    httpRequests,
    wireBytes,
    cpuMs: (cpuDiff.user + cpuDiff.system) / 1000,
    rssMb
  };
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "campuseco-bench-"));
  const server = createAppServer({ dataDir, enableRateLimit: false });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "hub_operator", password: "MaverickHub2026!" })
  });
  const { token: operatorToken } = await loginRes.json();

  const clientMatrix = [10, 50, 100];
  const transports = ["polling-1000ms", "polling-500ms", "sse", "websocket"];
  const results = [];

  for (const clients of clientMatrix) {
    for (const transport of transports) {
      const cell = await runCell({
        baseUrl,
        port,
        operatorToken,
        transport,
        clientCount: clients,
        durationSec: 2,
        mutationIntervalMs: 180
      });
      results.push(cell);
      console.log(
        `[Bench] ${transport.padEnd(14)} N=${String(clients).padStart(3)} | p50=${String(cell.latency.p50).padStart(6)}ms | p99=${String(cell.latency.p99).padStart(6)}ms | wire=${(cell.wireBytes / 1024).toFixed(1)}KB | reqs=${cell.httpRequests}`
      );
    }
  }

  server.closeAllStreams();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });

  const meta = {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    timestamp: new Date().toISOString(),
    mutationRatePerSec: 5
  };

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(RESULTS_DIR, "results.json"), JSON.stringify({ meta, results }, null, 2) + "\n");
  fs.writeFileSync(path.join(RESULTS_DIR, "summary.csv"), toCsv(results));
  fs.writeFileSync(path.join(RESULTS_DIR, "BENCHMARK_REPORT.md"), toMarkdown(meta, results));
  fs.writeFileSync(path.join(RESULTS_DIR, "latency-comparison.svg"), buildLatencySvg(results));
  console.log(`\nSaved empirical benchmark artifacts to ${RESULTS_DIR}`);
}

main().catch(err => {
  console.error("Benchmark failed:", err);
  process.exit(1);
});
