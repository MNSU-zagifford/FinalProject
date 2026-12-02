<?php
// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco
// Hardened PDO Connection, HS256 JWT RBAC & SHA-256 Audit Helper
// Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
// ========================================================

header('Content-Type: application/json; charset=utf-8');

$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
$allowedOrigins = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:8000',
    'http://127.0.0.1:8000'
];
if ($origin !== '' && in_array($origin, $allowedOrigins, true)) {
    header("Access-Control-Allow-Origin: $origin");
    header('Access-Control-Allow-Credentials: true');
    header('Vary: Origin');
}

header('Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type, Authorization, X-CSRF-Token');
header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
header('Referrer-Policy: strict-origin-when-cross-origin');
header('Permissions-Policy: geolocation=(), microphone=(), camera=()');
header('Cache-Control: no-store');

// Least-privilege credentials sourced from environment
$host = getenv('DB_HOST') ?: '127.0.0.1';
$dbname = getenv('DB_NAME') ?: 'mnsu_campuseco';
$username = getenv('DB_USER') ?: 'campuseco_app';
$password = getenv('DB_PASS') !== false ? getenv('DB_PASS') : '';

try {
    $pdo = new PDO("mysql:host=$host;dbname=$dbname;charset=utf8mb4", $username, $password, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES => false,
        PDO::MYSQL_ATTR_FOUND_ROWS => true
    ]);
} catch (PDOException $e) {
    $pdo = null;
}

function campuseco_secret(): string {
    $env = getenv('CAMPUSECO_SECRET');
    if (is_string($env) && strlen($env) >= 32) {
        return $env;
    }
    $secretFile = dirname(__DIR__) . '/database/.secret';
    if (is_readable($secretFile)) {
        $fileSecret = trim((string)file_get_contents($secretFile));
        if (strlen($fileSecret) >= 32) {
            return $fileSecret;
        }
    }
    return 'dev-only-change-in-production-32chars!';
}

function campuseco_b64url(string $data): string {
    return rtrim(strtr(base64_encode($data), '+/', '-_'), '=');
}

function campuseco_b64url_decode(string $str): string {
    $pad = 4 - (strlen($str) % 4 ?: 4);
    $normalized = strtr($str, '-_', '+/') . ($pad < 4 ? str_repeat('=', $pad) : '');
    $decoded = base64_decode($normalized, true);
    return $decoded === false ? '' : $decoded;
}

function campuseco_issue_jwt(array $user): string {
    $secret = campuseco_secret();
    $now = time();
    $header = campuseco_b64url(json_encode(['alg' => 'HS256', 'typ' => 'JWT']));
    $payload = campuseco_b64url(json_encode([
        'iss' => 'campuseco-auth',
        'aud' => 'campuseco-api',
        'sub' => (string)$user['id'],
        'jti' => bin2hex(random_bytes(16)),
        'iat' => $now,
        'nbf' => $now,
        'exp' => $now + 3600,
        'username' => $user['username'],
        'role' => $user['role']
    ]));
    $sig = campuseco_b64url(hash_hmac('sha256', "$header.$payload", $secret, true));
    return "$header.$payload.$sig";
}

function campuseco_auth_user(?PDO $pdo): ?array {
    $auth = $_SERVER['HTTP_AUTHORIZATION'] ?? '';
    $token = '';
    if (stripos($auth, 'Bearer ') === 0) {
        $token = trim(substr($auth, 7));
    } elseif (!empty($_COOKIE['campuseco_token'])) {
        $token = (string)$_COOKIE['campuseco_token'];
    }
    if ($token === '') {
        return null;
    }

    $parts = explode('.', $token);
    if (count($parts) !== 3) {
        return null;
    }
    [$h64, $p64, $s64] = $parts;
    $expected = campuseco_b64url(hash_hmac('sha256', "$h64.$p64", campuseco_secret(), true));
    if (!hash_equals($expected, $s64)) {
        return null;
    }

    $header = json_decode(campuseco_b64url_decode($h64), true);
    $claims = json_decode(campuseco_b64url_decode($p64), true);
    if (!is_array($header) || !is_array($claims)) {
        return null;
    }
    if (($header['alg'] ?? '') !== 'HS256' || ($header['typ'] ?? '') !== 'JWT') {
        return null;
    }

    $now = time();
    if (($claims['iss'] ?? '') !== 'campuseco-auth' || ($claims['aud'] ?? '') !== 'campuseco-api') {
        return null;
    }
    if (empty($claims['jti']) || empty($claims['sub']) || ($claims['exp'] ?? 0) <= $now || ($claims['nbf'] ?? 0) > $now + 5) {
        return null;
    }

    if ($pdo) {
        $rev = $pdo->prepare('SELECT 1 FROM token_revocations WHERE jti = :jti AND expires_at > UTC_TIMESTAMP() LIMIT 1');
        $rev->execute([':jti' => (string)$claims['jti']]);
        if ($rev->fetch()) {
            return null;
        }
    }

    return $claims;
}

function campuseco_require_role(?PDO $pdo, array $allowedRoles): array {
    $user = campuseco_auth_user($pdo);
    if (!$user) {
        http_response_code(401);
        echo json_encode(['error' => 'Authentication required. Please sign in as staff.']);
        exit();
    }
    if (!in_array($user['role'] ?? '', $allowedRoles, true)) {
        http_response_code(403);
        echo json_encode(['error' => 'Forbidden: insufficient role permissions.']);
        exit();
    }
    return $user;
}

function campuseco_mask_email(?string $email): ?string {
    if ($email === null || $email === '') {
        return null;
    }
    $parts = explode('@', $email);
    if (count($parts) !== 2) {
        return '***';
    }
    return substr($parts[0], 0, 2) . '***@' . $parts[1];
}

function campuseco_resolve_zone_id(PDO $pdo, string $destination): int {
    $d = strtolower($destination);
    $code = 'ML';
    if (str_contains($d, 'trafton') || str_contains($d, 'armstrong') || str_contains($d, 'wissink')) {
        $code = 'TSC';
    } elseif (str_contains($d, 'julia') || str_contains($d, 'preska') || str_contains($d, 'residence')) {
        $code = 'JSR';
    } elseif (str_contains($d, 'union') || str_contains($d, 'csu') || str_contains($d, 'locker')) {
        $code = 'CSU';
    }
    $stmt = $pdo->prepare('SELECT id FROM campus_zones WHERE zone_code = :c LIMIT 1');
    $stmt->execute([':c' => $code]);
    $row = $stmt->fetch();
    return $row ? (int)$row['id'] : 2;
}

function campuseco_append_audit(PDO $pdo, ?int $packageId, string $tracking, string $actor, string $kind, string $detail): void {
    $last = $pdo->query('SELECT chain_index, event_hash FROM delivery_events ORDER BY chain_index DESC LIMIT 1 FOR UPDATE')->fetch();
    $index = $last ? ((int)$last['chain_index'] + 1) : 0;
    $prevHash = $last ? (string)$last['event_hash'] : str_repeat('0', 64);
    $at = gmdate('Y-m-d\TH:i:s.000\Z');
    $canonical = implode('|', [$index, $at, $kind, $tracking, $actor, $detail, $prevHash]);
    $eventHash = hash('sha256', $canonical);

    $ins = $pdo->prepare(
        'INSERT INTO delivery_events (chain_index, package_id, package_tracking, actor, kind, detail, prev_hash, event_hash, logged_at)
         VALUES (:idx, :pid, :trk, :actor, :kind, :detail, :prev, :hash, :at)'
    );
    $ins->execute([
        ':idx'    => $index,
        ':pid'    => $packageId,
        ':trk'    => $tracking,
        ':actor'  => $actor,
        ':kind'   => $kind,
        ':detail' => substr($detail, 0, 255),
        ':prev'   => $prevHash,
        ':hash'   => $eventHash,
        ':at'     => $at
    ]);
}
