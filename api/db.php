<?php
// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco
// Phase 3 / Security Layer - Hardened PDO Connection & Headers
// Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
// ========================================================

header('Content-Type: application/json; charset=utf-8');

$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
$allowedOrigins = ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:8000', 'http://127.0.0.1:8000'];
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

function campuseco_b64url(string $data): string {
    return rtrim(strtr(base64_encode($data), '+/', '-_'), '=');
}

function campuseco_issue_jwt(array $user): string {
    $secret = getenv('CAMPUSECO_SECRET') ?: 'dev-only-change-in-production-32chars!';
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
