# CIS 583 Graduate Technical Appendix — MNSU CampusEco

**Course:** CIS 483 / CIS 583: Web Applications and User Interface Design  
**University:** Minnesota State University, Mankato  
**Authors:** Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula (Equal 25% Contribution)

---

## Contents

1. [`CIS583_TECHNICAL_APPENDIX.md`](CIS583_TECHNICAL_APPENDIX.md) — Formal graduate research document covering all three syllabus domains:
   - **Domain 1:** Hardened HS256 JWT API Security, non-blocking `scrypt` authentication, `jti` revocation denylist, RBAC matrix, and per-IP sliding-window rate limiting ([`../lib/auth.js`](../lib/auth.js), [`../lib/middleware.js`](../lib/middleware.js)).
   - **Domain 2:** Web Application Security Layer across PHP PDO prepared statements (`SELECT ... FOR UPDATE`), `cost=12` bcrypt hashing, strict CSP, double-submit CSRF tokens, and SHA-256 tamper-evident hash-chained audit ledger ([`../api/auth.php`](../api/auth.php), [`../api/packages.php`](../api/packages.php), [`../lib/audit-chain.js`](../lib/audit-chain.js), [`../database/schema.sql`](../database/schema.sql)).
   - **Domain 3:** Formal comparative queueing model and empirical load benchmark contrasting REST HTTP Polling, Server-Sent Events (`/api/stream`), and zero-dependency RFC 6455 WebSockets (`/api/ws`).
2. [`benchmark/ws-server-adapter.js`](benchmark/ws-server-adapter.js) — Zero-dependency RFC 6455 WebSocket upgrade and frame encoder/decoder integrated into [`../server.js`](../server.js).
3. [`benchmark/bench-transports.js`](benchmark/bench-transports.js) & [`benchmark/report-formatter.js`](benchmark/report-formatter.js) — Reproducible multi-client empirical load harness generating JSON, CSV, Markdown, and SVG reports under [`benchmark/results/`](benchmark/results/).

---

## Reproducing Security Tests & Benchmark Results

All checks and benchmarks use zero external npm dependencies (`node >= 18`):

```bash
cd FinalProject

# 1. Syntax checks across server, client, security & storage modules
npm run check

# 2. Functional + CIS 583 security-hardening test suites (16 test cases)
npm test

# 3. Re-run live multi-transport throughput & latency benchmark
npm run bench
```

Generated empirical artifacts:
- [`benchmark/results/BENCHMARK_REPORT.md`](benchmark/results/BENCHMARK_REPORT.md)
- [`benchmark/results/summary.csv`](benchmark/results/summary.csv)
- [`benchmark/results/results.json`](benchmark/results/results.json)
- [`benchmark/results/latency-comparison.svg`](benchmark/results/latency-comparison.svg)
