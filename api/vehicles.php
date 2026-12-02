<?php
// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco
// Phase 3: Task 3.4 - Hardened Vehicle Status & Battery API Endpoint
// Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
// ========================================================

require_once __DIR__ . '/db.php';

$method = $_SERVER['REQUEST_METHOD'];

if ($method === 'OPTIONS') {
    http_response_code(200);
    exit();
}

if (!$pdo) {
    http_response_code(503);
    echo json_encode(['error' => 'Relational database unavailable. Failing closed.']);
    exit();
}

// 1. GET: Fetch fleet vehicles with live telemetry fields
if ($method === 'GET') {
    $stmt = $pdo->query(
        'SELECT cart_code AS id, cart_code, name, battery_level AS battery, status,
                latitude, longitude, speed_mph AS speedMph
         FROM vehicles ORDER BY id ASC'
    );
    $rows = $stmt->fetchAll();
    echo json_encode(['status' => 'success', 'vehicle' => $rows[0] ?? null, 'vehicles' => $rows]);
    exit();
}

// 2. PUT: Update specified vehicle battery and status (Courier/Operator RBAC + Audit Event)
if ($method === 'PUT') {
    $staff = campuseco_require_role($pdo, ['operator', 'courier']);
    $data = json_decode(file_get_contents('php://input'), true);
    if (!is_array($data)) {
        http_response_code(400);
        echo json_encode(['error' => 'Invalid JSON payload.']);
        exit();
    }

    $cartCode = trim((string)($data['id'] ?? $data['cart_code'] ?? ''));
    $battery = isset($data['battery']) && is_numeric($data['battery']) ? intval($data['battery']) : null;
    $status = trim((string)($data['status'] ?? ''));
    $allowedStatuses = ['Available', 'On Delivery', 'Charging', 'Maintenance'];

    if ($cartCode === '') {
        http_response_code(400);
        echo json_encode(['error' => 'Vehicle identifier (id or cart_code) is required.']);
        exit();
    }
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

    try {
        $pdo->beginTransaction();
        $find = $pdo->prepare('SELECT id, name FROM vehicles WHERE cart_code = :code FOR UPDATE');
        $find->execute([':code' => $cartCode]);
        $vehicle = $find->fetch();
        if (!$vehicle) {
            $pdo->rollBack();
            http_response_code(404);
            echo json_encode(['error' => 'Vehicle cart_code not found.']);
            exit();
        }

        $stmt = $pdo->prepare('UPDATE vehicles SET battery_level = :battery, status = :status WHERE id = :id');
        $stmt->execute([
            ':battery' => $battery,
            ':status'  => $status,
            ':id'      => $vehicle['id']
        ]);

        campuseco_append_audit(
            $pdo,
            null,
            $vehicle['name'],
            $staff['username'],
            'Battery',
            "{$vehicle['name']} reported {$battery}% ({$status})"
        );
        $pdo->commit();

        echo json_encode(['status' => 'success', 'message' => 'Vehicle updated']);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        http_response_code(500);
        echo json_encode(['error' => 'Vehicle update transaction failed.']);
    }
    exit();
}

http_response_code(405);
echo json_encode(['error' => 'Method not allowed.']);
