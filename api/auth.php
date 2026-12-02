<?php
// ========================================================
// CIS 483 / 583 - MNSU CampusEco
// Phase 3: Task 3.4 - Secure User Authentication & Bcrypt Hashing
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

$data = json_decode(file_get_contents('php://input'), true) ?? [];
$action = $data['action'] ?? 'login';
$username = trim((string)($data['username'] ?? ''));
$password = (string)($data['password'] ?? '');

if ($username === '' || $password === '') {
    http_response_code(400);
    echo json_encode(['error' => 'Username and password are required.']);
    exit();
}

// Offline mock verification when MySQL is not running locally
if (!$pdo) {
    $demoHash = password_hash('maverick2026', PASSWORD_BCRYPT);
    echo json_encode([
        'status' => 'mock',
        'username' => htmlspecialchars($username, ENT_QUOTES, 'UTF-8'),
        'bcrypt_verified' => password_verify($password, $demoHash),
        'algorithm' => 'PASSWORD_BCRYPT'
    ]);
    exit();
}

// 1. Register new recipient account with bcrypt password hash (never accept unauthenticated staff role)
if ($action === 'register') {
    $email = filter_var(trim((string)($data['email'] ?? '')), FILTER_VALIDATE_EMAIL);
    if (!preg_match('/^[A-Za-z0-9_]{3,32}$/', $username)) {
        http_response_code(400);
        echo json_encode(['error' => 'Username must be 3-32 alphanumeric/underscore characters.']);
        exit();
    }
    if (strlen($password) < 8) {
        http_response_code(400);
        echo json_encode(['error' => 'Password must be at least 8 characters.']);
        exit();
    }
    $role = 'recipient';

    if (!$email) {
        http_response_code(400);
        echo json_encode(['error' => 'A valid campus email address is required.']);
        exit();
    }

    $passwordHash = password_hash($password, PASSWORD_BCRYPT);

    try {
        $pdo->beginTransaction();
        $stmt = $pdo->prepare('INSERT INTO users (username, email, password_hash, role) VALUES (:u, :e, :h, :r)');
        $stmt->execute([
            ':u' => $username,
            ':e' => $email,
            ':h' => $passwordHash,
            ':r' => $role
        ]);
        $pdo->commit();

        http_response_code(201);
        echo json_encode([
            'status' => 'success',
            'username' => htmlspecialchars($username, ENT_QUOTES, 'UTF-8'),
            'role' => $role
        ]);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        http_response_code(409);
        echo json_encode(['error' => 'Username or email already registered.']);
    }
    exit();
}

// 2. Authenticate existing user with password_verify()
$stmt = $pdo->prepare('SELECT id, username, email, password_hash, role FROM users WHERE username = :u LIMIT 1');
$stmt->execute([':u' => $username]);
$user = $stmt->fetch();

if (!$user || !password_verify($password, $user['password_hash'])) {
    http_response_code(401);
    echo json_encode(['error' => 'Invalid credentials.']);
    exit();
}

echo json_encode([
    'status' => 'success',
    'user' => [
        'id' => (int)$user['id'],
        'username' => htmlspecialchars($user['username'], ENT_QUOTES, 'UTF-8'),
        'email' => htmlspecialchars($user['email'], ENT_QUOTES, 'UTF-8'),
        'role' => $user['role']
    ]
]);
