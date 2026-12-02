# MNSU CampusEco — Graduate Security & Real-Time Transport Technical Appendix (CIS 583 Alignment)

**Course:** CIS 483 / CIS 583: Web Applications and User Interface Design  
**University:** Minnesota State University, Mankato  
**Instructor:** Dr. Suboh Alkhushayni  
**Authors:** Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula (Equal 25% Contribution)

---

## Executive Summary

While the undergraduate capstone establishes three connected portals over HTTP/JSON, operating a university-wide logistics platform under adversarial network conditions and multi-client concurrency introduces architectural risks across authentication, data integrity, and transport scaling. This technical appendix documents the production security engineering and empirical transport evaluation built into the `MNSU-CampusEco` repository, unifying all three graduate domains defined in Section 5 of the course specification:

1. **Comprehensive API Security Implementation (Domain 1):** Cryptographically hardened `HS256` JSON Web Tokens (`iss`, `aud`, `sub`, `jti`, `nbf`, `exp`), non-blocking `crypto.scrypt` password verification, server-persisted `jti` revocation via `POST /api/auth/logout`, strict Role-Based Access Control (`operator`, `courier`, `recipient`), and sliding-window per-IP rate limiting (`429 Too Many Requests`).
2. **Web Application Security Layer & Tamper-Evident Ledger (Domain 2):** Hardened PHP 8.x PDO transactions (`SELECT ... FOR UPDATE`), `PASSWORD_BCRYPT` (`cost = 12`) hashing, strict `Content-Security-Policy` (eliminating inline scripts, inline styles, and SVG `data:` URIs), constant-time double-submit CSRF validation (`X-CSRF-Token`), XSS-safe `textContent` DOM rendering, allowlisted static file serving, and a canonical SHA-256 hash-chained audit ledger (`GET /api/audit/verify`).
3. **Emerging Real-Time Transport Assessment & Empirical Benchmark (Domain 3):** Analytical latency/bandwidth comparison and reproducible empirical benchmarking on Node.js `v25.2.1` (`darwin arm64`, 10 cores) across `N ∈ {10, 50, 100}` concurrent clients comparing HTTP REST Polling (`500 ms` and `1000 ms`), Server-Sent Events (`/api/stream`), and a zero-dependency RFC 6455 WebSocket adapter (`/api/ws`). Under `N = 100` concurrent observers at 5 mutations/sec, median (`p50`) state propagation latency drops from **665.29 ms** (`polling-1000ms`) and **278.21 ms** (`polling-500ms`) down to **12.50 ms** for SSE and **6.92 ms** for WebSockets (**96.1× speedup** vs 1-second polling, with `11.36 ms` `p99` tail latency vs `1630.33 ms`).

---

## 1. Threat Model & Identified Baseline Vulnerabilities

Before hardening, a systematic white-box audit of the prototype revealed seven concrete security and integrity exposures:

| Risk ID | Attack Vector | Baseline Weakness | Hardened Control |
| :--- | :--- | :--- | :--- |
| **T1** | Unauthenticated / Forged JWT (`alg: none`) | Prototype token verifier omitted protected header checks, lacked `iss`/`aud`/`jti`, and could not revoke logged-out tokens. | Strict header guard (`alg === "HS256" && typ === "JWT"`), mandatory `iss`/`aud`/`nbf`/`exp`, and atomic `jti` denylist persisted across restarts ([`lib/auth.js`](../lib/auth.js)). |
| **T2** | Case-Insensitive Static Secret Disclosure | Project-root static serving checked lowercase substrings (`/database/`), allowing macOS/Windows `GET /DATABASE/store.json` or `GET /server.js` leaks. | Explicit `PUBLIC_ALLOWLIST` of 9 frontend assets with canonical `path.resolve` containment returning `403` for all code, database, and dotfiles ([`server.js`](../server.js)). |
| **T3** | Cross-Site Request Forgery & MIME Smuggling | Mutations accepted missing/non-JSON `Content-Type` and validated no CSRF header alongside session cookies. | Mandatory `Content-Type: application/json` (`415`), `Origin` allowlist checks, and constant-time double-submit `campuseco_csrf` vs `X-CSRF-Token` validation (`403`) ([`lib/middleware.js`](../lib/middleware.js)). |
| **T4** | Signature Overwrite & Early Sign-Off Tampering | Unauthenticated `PUT /api/packages` could mark `"Received"` hub inventory `"Delivered"`, forge `signedBy`, and overwrite prior signatures. | Unauthenticated sign-off blocked while parcel is `"Received"` (`409`), existing signatures locked immutably (`409`), and fleet battery decremented once per completed delivery. |
| **T5** | Reflected / DOM XSS & Unsafe Inline Evaluation | Toast helper wrote unescaped error strings into `.innerHTML`; portals used inline `<script>` / `style=""`. | Replaced with `.textContent` across all portals, extracted external scripts ([`shared-ui.js`](../shared-ui.js), [`home-health.js`](../home-health.js)), enabled AngularJS `ng-csp`, and enforced strict CSP (`object-src 'none'`). |
| **T6** | Brute-Force Login & Synchronous `scrypt` Event-Loop Stall | `crypto.scryptSync` blocked the single Node event loop per login with zero throttling. | Promisified non-blocking `crypto.scrypt` (`N=16384, r=8, p=1`) paired with sliding-window per-IP rate limiting (`10/min` login, `5/5m` register, `429 + Retry-After`). |
| **T7** | Silent Audit Log Wipe & Cascade Deletion | Event array capped at 50 entries; MySQL `ON DELETE CASCADE` deleted history when removing packages. | Append-only canonical SHA-256 hash chain in `auditLog` + `verifyAuditChain()`, paired with InnoDB `ON DELETE RESTRICT` and `deleted_at` soft-delete schema ([`lib/audit-chain.js`](../lib/audit-chain.js), [`database/schema.sql`](../database/schema.sql)). |

---

## 2. Domain 1: Hardened JWT API Architecture & Session Governance

### 2.1 Non-Blocking Password Hashing & Token Lifecycle
Credentials in [`lib/storage.js`](../lib/storage.js) and [`lib/auth.js`](../lib/auth.js) never persist plaintext passwords. Password derivation uses `crypto.scrypt` with a 16-byte cryptographically random salt (`N = 16384, r = 8, p = 1`, 64-byte derived key) stored in `$`-delimited form (`scrypt$<saltHex>$<derivedHex>`). Verification executes off the main JavaScript event loop via `verifyPasswordAsync()` and compares digests using `crypto.timingSafeEqual()` to neutralize timing side channels.

Upon authentication (`POST /api/auth/login` or `POST /api/auth/register`), the server emits an `HS256` token containing standard RFC 7519 claims:

```json
{
  "alg": "HS256",
  "typ": "JWT"
}
.
{
  "iss": "campuseco-auth",
  "aud": "campuseco-api",
  "sub": "1",
  "jti": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  "iat": 1796182900,
  "nbf": 1796182900,
  "exp": 1796186500,
  "username": "hub_operator",
  "role": "operator"
}
```

Browser clients receive `campuseco_token` in an `HttpOnly; SameSite=Strict; Path=/` cookie alongside a readable `campuseco_csrf` double-submit token, eliminating URL query-string token leakage (`?token=...` removed from CSV export in favor of `fetch` + `Authorization: Bearer` + client `Blob` download). Calling `POST /api/auth/logout` extracts `jti` + `exp`, persists the `jti` into `store.revokedTokens` (pruning expired entries automatically on save), and clears cookies.

### 2.2 Role-Based Access Control (RBAC) Enforcement Matrix

| Endpoint & Method | `operator` | `courier` | Unauthenticated / `recipient` | Rejected Codes |
| :--- | :---: | :---: | :---: | :--- |
| `GET /api/state`, `/api/packages`, `/api/vehicles`, `/api/telemetry`, `/api/dispatch` | Full | Full | Masked `recipientEmail` (`ab***@mnsu.edu`) | `404` unknown tracking |
| `POST /api/auth/register` | Can provision roles | Forces `recipient` | Forces `recipient` (blocks escalation) | `400`, `409`, `429` |
| `POST /api/packages`, `DELETE /api/packages`, `POST /api/dispatch`, `GET /api/audit/verify` | Allowed | **Denied** | **Denied** | `401` (anon), `403` (wrong role) |
| `PUT /api/packages` (status/destination), `PUT /api/vehicles`, `GET /api/packages/export.csv` | Allowed | Allowed | **Denied** | `401`, `403`, `404` |
| `PUT /api/packages` (electronic `signedBy` or preferences) | Allowed | Allowed | Allowed only if not `"Received"` & unsigned | `400`, `409` (re-sign blocked) |

---

## 3. Domain 2: Defense-in-Depth Web Security & Hash-Chained Audit Ledger

### 3.1 PHP 8.x PDO Layer & Schema Parity
In [`api/db.php`](../api/db.php), [`api/auth.php`](../api/auth.php), and [`api/packages.php`](../api/packages.php), all SQL queries execute exclusively through emulated-prepare-disabled native PDO prepared statements (`PDO::ATTR_EMULATE_PREPARES => false`, `PDO::MYSQL_ATTR_FOUND_ROWS => true`). Least-privilege database credentials (`DB_USER=campuseco_app`) load via environment variables, and database connectivity failures fail closed (`503 Service Unavailable`) rather than silently falling back to hardcoded mock secrets. Registration enforces `PASSWORD_BCRYPT` (`cost = 12`) with transparent `password_needs_rehash()` upgrades on login, while `PUT /api/packages.php` locks target rows using `SELECT ... FOR UPDATE` inside InnoDB transactions.

### 3.2 Canonical SHA-256 Tamper-Evident Audit Chain
To prevent post-hoc alteration or truncation of custody records (`Registration`, `Status`, `Delivery`), [`lib/audit-chain.js`](../lib/audit-chain.js) appends every system event to an immutable hash chain seeded by the 64-zero genesis digest ($H_0 = \texttt{0}^{64}$):

$$C_k = \text{seq}_k \mathbin{\Vert} \texttt{"|"} \mathbin{\Vert} \text{at}_k \mathbin{\Vert} \texttt{"|"} \mathbin{\Vert} \text{kind}_k \mathbin{\Vert} \texttt{"|"} \mathbin{\Vert} \text{tracking}_k \mathbin{\Vert} \texttt{"|"} \mathbin{\Vert} \text{actor}_k \mathbin{\Vert} \texttt{"|"} \mathbin{\Vert} \text{detail}_k \mathbin{\Vert} \texttt{"|"} \mathbin{\Vert} H_{k-1}$$

$$H_k = \text{SHA-256}_{\text{hex}}(C_k)$$

Operators invoke `GET /api/audit/verify` (and the landing page surfaces live audit verification via `/api/health`) to recompute every linkage digest sequentially. Modifying a single byte of any historical entry immediately breaks validation at exact sequence number `brokenAtSeq` (`409 tampered`), as proven deterministically in [`tests/security-hardening.test.js`](../tests/security-hardening.test.js).

---

## 4. Domain 3: Comparative Analysis of Real-Time Logistics Transports

### 4.1 Architectural Comparison: REST Polling vs. SSE vs. WebSockets (vs. GraphQL Subscriptions)

Campus logistics coordinators exhibit highly asymmetric message flows: dozens of dashboards and student tracking tabs observe infrequent discrete parcel state updates ($\lambda \approx 1\text{–}10\text{ mutations/s}$). Selecting a synchronization transport directly governs tail visibility latency, redundant server CPU cycles, and campus wireless bandwidth consumption:

1. **HTTP REST Polling (`GET /api/state` every $\Delta t$):**
   - *Model:* Under independent client phase jitter, the time between server state commit and client poll obeys $U(0, \Delta t)$, yielding theoretical expected propagation latency $E[L_{\text{poll}}] \approx \Delta t / 2 + T_{\text{proc}}$ and tail $L_{p99} \approx \Delta t$. Server HTTP request rate $R_{\text{poll}} = N / \Delta t$ scales linearly with subscriber count $N$ **even when $\lambda = 0$ (zero package changes)**.
2. **Server-Sent Events (`GET /api/stream`, HTTP/1.1 `text/event-stream`):**
   - *Model:* Uses a single long-lived HTTP response per client. Because CampusEco's state propagation from server to operator/courier/recipient browsers is unidirectional (writes use standard `POST`/`PUT` REST verbs with full CSRF/JWT enforcement), SSE avoids protocol upgrades, traverses standard campus proxies transparently, and pushes state mutations immediately in $O(1)$ propagation steps ($E[L_{\text{sse}}] \approx T_{\text{serialize}} + T_{\text{writev}}$).
3. **WebSockets (RFC 6455, `/api/ws`):**
   - *Model:* Upgrades TCP via HTTP `101 Switching Protocols` once per client and broadcasts a single pre-serialized RFC 6455 binary frame (`0x81`) across all open sockets, eliminating per-connection text formatting overhead (`event: ...\ndata: ...\n\n`) and enabling sub-millisecond full-duplex telemetry frames.
4. **GraphQL Over HTTP / Subscriptions:**
   - *Trade-off Assessment:* GraphQL minimizes over-fetching when clients query deeply nested relational subgraphs, whereas CampusEco exchanges flat, cacheable JSON projections (`packages`, `vehicles`, `events`, `dispatch`) under 15 KB. Adopting GraphQL subscriptions still runs atop RFC 6455 WebSockets (`graphql-ws`) or SSE while adding parser/resolver/depth-limiting attack surfaces without reducing push fan-out latency. Consequently, native SSE for browser UIs paired with RFC 6455 WebSockets for high-frequency IoT fleet streams delivers superior operational simplicity and latency.

### 4.2 Empirical Benchmark Methodology & Hardware Baseline

All measurements were executed directly on the target Node.js runtime via [`benchmark/bench-transports.js`](benchmark/bench-transports.js):
- **Platform:** Node.js `v25.2.1` on `darwin` (`arm64`, 10 cores)
- **Workload:** Authenticated `PUT /api/packages` state transitions at ~5 mutations/sec (`2 s` active measurement window + transport-tail drain per cell, across $N \in \{10, 50, 100\}$ concurrent subscribers)
- **Instrumentation:** Monotonic `process.hrtime.bigint()` timestamps captured immediately before each mutation commit (`version = k`) and paired against each client socket's first observed delivery of `version >= k`, alongside exact wire bytes transferred, HTTP request counts, `process.cpuUsage()`, and peak RSS memory.

### 4.3 Measured Results

| Transport | Clients ($N$) | Samples | $p50$ (ms) | $p95$ (ms) | $p99$ (ms) | Max (ms) | Wire Traffic (KB) | HTTP Reqs | Server CPU (ms) | RSS (MB) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `polling-1000ms` | 10 | 110 | 648.24 | 1349.89 | 1549.72 | 1649.75 | 150.8 | 24 | 76.2 | 86.6 |
| `polling-500ms` | 10 | 110 | 267.62 | 500.32 | 651.76 | 701.51 | 436.4 | 48 | 108.0 | 90.7 |
| `sse` | 10 | 110 | **3.33** | 4.39 | **4.79** | 4.87 | 1385.0 | 10 | 52.4 | 73.1 |
| `websocket` | 10 | 110 | **2.75** | 17.94 | **18.26** | 18.33 | 1779.2 | 10 | 57.4 | 79.8 |
| `polling-1000ms` | 50 | 550 | 660.04 | 1369.58 | 1629.86 | 1729.72 | 2036.3 | 119 | 139.2 | 83.0 |
| `polling-500ms` | 50 | 550 | 276.62 | 512.65 | 690.61 | 741.10 | 4038.2 | 236 | 189.5 | 93.5 |
| `sse` | 50 | 550 | **7.82** | 10.65 | **11.75** | 12.18 | 10177.5 | 50 | 134.8 | 109.6 |
| `websocket` | 50 | 550 | **4.91** | 7.46 | **8.14** | 8.50 | 10188.5 | 50 | **91.1** | 115.0 |
| `polling-1000ms` | 100 | 1100 | 665.29 | 1376.11 | 1630.33 | 1739.49 | 4056.0 | 237 | 178.9 | 112.2 |
| `polling-500ms` | 100 | 1100 | 278.21 | 515.65 | 689.37 | 745.18 | 8065.1 | 471 | 240.9 | 136.7 |
| `sse` | 100 | 1100 | **12.50** | 16.72 | **17.66** | 18.09 | 20380.3 | 100 | 213.1 | 157.2 |
| `websocket` | 100 | 1100 | **6.92** | 10.25 | **11.36** | 12.10 | 20415.1 | 100 | **142.6** | 164.4 |

![Latency Comparison Chart](benchmark/results/latency-comparison.svg)

### 4.4 Key Empirical Findings

1. **Orders-of-Magnitude Tail Latency Elimination:** At $N = 100$ active clients, `polling-1000ms` exhibits a `p99` propagation delay of **1630.33 ms** (meaning student tracking screens can miss or lag behind multiple rapid transitions), and even aggressive `polling-500ms` incurs **689.37 ms** `p99` latency while generating **471 HTTP request/response cycles** in 2 seconds. Switching to push reduces `p99` to **17.66 ms** on SSE (**92.3× faster**) and **11.36 ms** on WebSockets (**143.5× faster**).
2. **Pre-Serialized Frame Efficiency of WebSockets at Scale:** At $N = 10$, SSE (`3.33 ms`) and WebSockets (`2.75 ms`) perform nearly identically. By $N = 100$, however, encoding a single RFC 6455 frame buffer once in [`ws-server-adapter.js`](benchmark/ws-server-adapter.js) reduces server CPU utilization from **213.1 ms** (SSE) down to **142.6 ms** (**33.1% lower server CPU** than SSE and **40.8% lower** than 500ms polling), while cutting median delivery latency in half (`6.92 ms` vs `12.50 ms`).
3. **Zero Missed Transitions vs. Bandwidth Amplification:** Under `5 mutations/sec`, `polling-1000ms` observed every state only because `state.version` caught up asynchronously after significant staleness (`>1.6 s` tail); intermediate transient states (e.g., rapid `Loaded -> En Route` transitions) are **dropped silently** by polling intervals slower than $\lambda^{-1}$. Push transports delivered **100% of intermediate versions** in `< 18 ms`. (Total wire bytes under continuous 5/sec mutation load reflect full-snapshot fan-out across 11 mutations vs only 2–4 polls during 2s; applying delta patches `{ version, changedPackage }` would shrink SSE/WS wire volume by >90%—the primary recommended next optimization for multi-thousand-device scale).

---

## 5. Verification Summary

Both functional integration ([`tests/integration.test.js`](../tests/integration.test.js)) and adversarial security hardening ([`tests/security-hardening.test.js`](../tests/security-hardening.test.js)) suites pass **16/16 automated test cases** (`npm test`), validating HS256 JWT `alg=none` rejection, `jti` logout revocation, `403` CSRF protection, `415` content-type gating, `429` rate-limit throttling, `403/404` static path isolation, `409` signature immutability, atomic server-restart persistence, and single-byte audit ledger tamper detection.
