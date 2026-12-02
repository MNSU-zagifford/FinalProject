// ========================================================
// CIS 583 - Empirical Transport Benchmark Statistical Formatter
// Computes exact sorted percentiles, bandwidth amplification & SVG charts
// ========================================================

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

function summarizeLatencies(samplesMs) {
  const sorted = samplesMs.slice().sort((a, b) => a - b);
  if (!sorted.length) {
    return { count: 0, min: 0, p25: 0, p50: 0, p75: 0, p95: 0, p99: 0, max: 0, mean: 0, iqr: 0 };
  }
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const p25 = percentile(sorted, 25);
  const p75 = percentile(sorted, 75);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(2)),
    p25: Number(p25.toFixed(2)),
    p50: Number(percentile(sorted, 50).toFixed(2)),
    p75: Number(p75.toFixed(2)),
    p95: Number(percentile(sorted, 95).toFixed(2)),
    p99: Number(percentile(sorted, 99).toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
    mean: Number((sum / sorted.length).toFixed(2)),
    iqr: Number((p75 - p25).toFixed(2))
  };
}

function toCsv(rows) {
  const header = [
    "transport",
    "clients",
    "duration_sec",
    "mutations",
    "observations",
    "p50_ms",
    "p95_ms",
    "p99_ms",
    "max_ms",
    "iqr_ms",
    "http_requests",
    "wire_kb",
    "cpu_ms",
    "rss_mb"
  ].join(",");

  const body = rows.map(r => [
    r.transport,
    r.clients,
    r.durationSec,
    r.mutations,
    r.latency.count,
    r.latency.p50,
    r.latency.p95,
    r.latency.p99,
    r.latency.max,
    r.latency.iqr,
    r.httpRequests,
    (r.wireBytes / 1024).toFixed(1),
    r.cpuMs.toFixed(1),
    r.rssMb.toFixed(1)
  ].join(","));

  return [header, ...body].join("\n") + "\n";
}

function toMarkdown(meta, rows) {
  const lines = [
    "# MNSU CampusEco — Empirical Transport Benchmark Results",
    "",
    `- **Runtime:** Node.js ${meta.nodeVersion} on ${meta.platform} (${meta.arch}, ${meta.cpus} cores)`,
    `- **Run Timestamp:** ${meta.timestamp}`,
    `- **Mutation Cadence:** ${meta.mutationRatePerSec} updates/sec per cell`,
    "",
    "| Transport | Clients (N) | Samples | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Wire Traffic (KB) | HTTP Requests | Server CPU (ms) | RSS (MB) |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |"
  ];

  for (const r of rows) {
    lines.push(
      `| ${r.transport} | ${r.clients} | ${r.latency.count} | ${r.latency.p50} | ${r.latency.p95} | ${r.latency.p99} | ${r.latency.max} | ${(r.wireBytes / 1024).toFixed(1)} | ${r.httpRequests} | ${r.cpuMs.toFixed(1)} | ${r.rssMb.toFixed(1)} |`
    );
  }

  lines.push("");
  return lines.join("\n");
}

function buildLatencySvg(rows) {
  const maxClients = Math.max(...rows.map(r => r.clients));
  const subset = rows.filter(r => r.clients === maxClients);
  const maxP99 = Math.max(10, ...subset.map(r => r.latency.p99));
  const width = 760;
  const height = 280;
  const chartLeft = 180;
  const chartWidth = 510;

  const colors = {
    "polling-1000ms": "#B45309",
    "polling-500ms": "#EAAA00",
    "sse": "#512888",
    "websocket": "#15803D"
  };

  let bars = "";
  subset.forEach((r, idx) => {
    const y = 70 + idx * 46;
    const w50 = Math.max(4, (r.latency.p50 / maxP99) * chartWidth);
    const w99 = Math.max(6, (r.latency.p99 / maxP99) * chartWidth);
    const fill = colors[r.transport] || "#512888";
    bars += `
      <text x="168" y="${y + 18}" text-anchor="end" font-family="Arial, sans-serif" font-size="13" font-weight="700" fill="#1E1535">${r.transport}</text>
      <rect x="${chartLeft}" y="${y + 2}" width="${w99.toFixed(1)}" height="22" rx="4" fill="${fill}" opacity="0.28"/>
      <rect x="${chartLeft}" y="${y + 2}" width="${w50.toFixed(1)}" height="22" rx="4" fill="${fill}"/>
      <text x="${chartLeft + w99 + 8}" y="${y + 17}" font-family="Arial, sans-serif" font-size="12" fill="#1E1535">p50=${r.latency.p50}ms | p99=${r.latency.p99}ms</text>
    `;
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" rx="12" fill="#FAF8FD" stroke="#DDD0EB"/>
  <text x="24" y="34" font-family="Arial, sans-serif" font-size="16" font-weight="800" fill="#35165F">Propagation Latency Comparison at N = ${maxClients} Concurrent Clients (Lower is Faster)</text>
  <text x="24" y="52" font-family="Arial, sans-serif" font-size="12" fill="#524865">Solid bar = median (p50) | Shaded extension = 99th percentile tail (p99)</text>
  ${bars}
</svg>\n`;
}

module.exports = {
  summarizeLatencies,
  toCsv,
  toMarkdown,
  buildLatencySvg
};
