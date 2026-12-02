<?php
// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco
// Phase 3 / Security Layer - Bcrypt Auth, HS256 JWT & CSRF Parity
// Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
// ========================================================

require_once __DIR__ . '/db.php';

$method = $_SERVER['REQUEST_METHOD'];

if ($method === 'OPTIONS') {
    http_response_code(200);
    exit();
}

if ($method !== 'POST') {
    http_response_code(405);
    echo json_encode(['error' => 'Method not allowed. Use POST.']);
    exit();
}

if (!$pdo) {
    http_response_code(503);
    echo json_encode(['error' => 'Authentication database unavailable. Failing closed.']);
    exit();
}

$data = json_decode(file_get_contents('php://input'), true);
if (!is_array($data)) {
    http_response_code(400);
    echo json_encode(['error' => 'Invalid JSON payload.']);
    exit();
}

$action = $data['action'] ?? 'login';
$username = trim((string)($data['username'] ?? ''));
$password = (string)($data['password'] ?? '');

if ($username === '' || $password === '') {
    http_response_code(400);
    echo json_encode(['error' => 'Username and password are required.']);
    exit();
}

// 1. Register new recipient account (role locked to recipient)
if ($action === 'register') {
    $email = filter_var(trim((string)($data['email'] ?? '')), FILTER_VALIDATE_EMAIL);
    if (!preg_match('/^[A-Za-z0-9_]{3,32}$/', $username)) {
        http_response_code(400);
        echo json_encode(['error' => 'Username must be 3-32 alphanumeric/underscore characters.']);
        exit();
    }
    if (strlen($password) < 8 || strlen($password) > 128) {
        http_response_code(400);
        echo json_encode(['error' => 'Password must be 8-128 characters.']);
        exit();
    }
    if (!$email) {
        http_response_code(400);
        echo json_encode(['error' => 'A valid campus email address is required.']);
        exit();
    }

    $role = 'recipient';
    $passwordHash = password_hash($password, PASSWORD_BCRYPT, ['cost' => 12]);

    try {
        $pdo->beginTransaction();
        $stmt = $pdo->prepare('INSERT INTO users (username, email, password_hash, role) VALUES (:u, :e, :h, :r)');
        $stmt->execute([
            ':u' => $username,
            ':e' => strtolower($email),
            ':h' => $passwordHash,
            ':r' => $role
        ]);
        $uid = (int)$pdo->lastInsertId();
        $pdo->commit();

        $userObj = ['id' => $uid, 'username' => $username, 'email' => strtolower($email), 'role' => $role];
        $jwt = campuseco_issue_jwt($userObj);

        http_response_code(201);
        echo json_encode(['status' => 'success', 'token' => $jwt, 'user' => $userObj]);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        http_response_code(409);
        echo json_encode(['error' => 'Username or email already registered.']);
    }
    exit();
}

// 2. Authenticate existing user with bcrypt + transparent cost upgrade
$stmt = $pdo->prepare('SELECT id, username, email, password_hash, role FROM users WHERE LOWER(username) = LOWER(:u) LIMIT 1');
$stmt->execute([':u' => $username]);
$user = $stmt->fetch();

if (!$user || !password_verify($password, $user['password_hash'])) {
    http_response_code(401);
    echo json_encode(['error' => 'Invalid credentials.']);
    exit();
}

if (password_needs_rehash($user['password_hash'], PASSWORD_BCRYPT, ['cost' => 12])) {
    $newHash = password_hash($password, PASSWORD_BCRYPT, ['cost' => 12]);
    $up = $pdo->prepare('UPDATE users SET password_hash = :h WHERE id = :id');
    $up->execute([':h' => $newHash, ':id' => $user['id']]);
}

$userObj = [
    'id' => (int)$user['id'],
    'username' => $user['username'],
    'email' => $user['email'],
    'role' => $user['role']
];
$jwt = campuseco_issue_jwt($userObj);

echo json_encode(['status' => 'success', 'token' => $jwt, 'user' => $userObj]);
