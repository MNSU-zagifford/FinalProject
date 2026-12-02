<?php
// ========================================================
// CIS 483 / 583 - MNSU CampusEco
// Phase 3: Task 3.4 - Vehicle Status & Battery API Endpoint
// Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
// ========================================================

require_once __DIR__ . '/db.php';

$method = $_SERVER['REQUEST_METHOD'];

if ($method === 'OPTIONS') {
    http_response_code(200);
    exit();
}

// Fallback if MySQL is offline
if (!$pdo) {
    echo json_encode([
        'status' => 'mock',
        'vehicle' => ['cart_code' => 'cart04', 'name' => 'EcoCart 04', 'battery' => 82, 'status' => 'On Delivery']
    ]);
    exit();
}

// 1. GET: Fetch fleet vehicle(s)
if ($method === 'GET') {
    $stmt = $pdo->query('SELECT cart_code, name, battery_level AS battery, status FROM vehicles ORDER BY id ASC');
    $rows = $stmt->fetchAll();
    echo json_encode(['status' => 'success', 'vehicle' => $rows[0] ?? null, 'vehicles' => $rows]);
    exit();
}

// 2. PUT: Update specified vehicle battery and status with bounds validation
if ($method === 'PUT') {
    $data = json_decode(file_get_contents('php://input'), true);
    if (!is_array($data)) {
        http_response_code(400);
        echo json_encode(['error' => 'Invalid JSON payload.']);
        exit();
    }

    $cartCode = trim((string)($data['cart_code'] ?? 'cart04'));
    $battery = isset($data['battery']) ? intval($data['battery']) : null;
    $status = trim((string)($data['status'] ?? 'Available'));
    $allowedStatuses = ['Available', 'On Delivery', 'Charging', 'Maintenance'];

    if ($battery === null || $battery < 0 || $battery > 100) {
        http_response_code(400);
        echo json_encode(['error' => 'Battery level must be between 0 and 100.']);
        exit();
    }
    if (!in_array($status, $allowedStatuses, true)) {
        http_response_code(400);
        echo json_encode(['error' => 'Invalid vehicle status.']);
        exit();
    }

    $stmt = $pdo->prepare('UPDATE vehicles SET battery_level = :battery, status = :status WHERE cart_code = :code');
    $stmt->execute([
        ':battery' => $battery,
        ':status'  => $status,
        ':code'    => $cartCode
    ]);

    if ($stmt->rowCount() === 0) {
        http_response_code(404);
        echo json_encode(['error' => 'Vehicle cart_code not found.']);
        exit();
    }

    echo json_encode(['status' => 'success', 'message' => 'Vehicle updated']);
    exit();
}

http_response_code(405);
echo json_encode(['error' => 'Method not allowed.']);
