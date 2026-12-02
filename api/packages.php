<?php
// ========================================================
// CIS 483 / 583 - MNSU CampusEco
// Phase 3: Task 3.4 - Packages API Endpoint (PDO Transactions)
// Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
// ========================================================

require_once __DIR__ . '/db.php';

$method = $_SERVER['REQUEST_METHOD'];

if ($method === 'OPTIONS') {
    http_response_code(200);
    exit();
}

// Fallback sample data if MySQL database is not connected
if (!$pdo) {
    echo json_encode([
        'status' => 'mock',
        'packages' => [
            ['tracking' => 'PKG10234', 'destination' => 'Julia Sears Residence Hall', 'priority' => 'Normal', 'status' => 'Loaded', 'signedBy' => null],
            ['tracking' => 'PKG39281', 'destination' => 'Centennial Student Union — Locker Array A', 'priority' => 'Urgent', 'status' => 'En Route', 'signedBy' => null],
            ['tracking' => 'PKG57321', 'destination' => 'Memorial Library', 'priority' => 'Normal', 'status' => 'Received', 'signedBy' => null]
        ]
    ]);
    exit();
}

// 1. GET: Fetch all packages
if ($method === 'GET') {
    $stmt = $pdo->query('SELECT tracking_number AS tracking, destination, size, weight, priority, status, signed_by AS signedBy, signed_at AS signedAt FROM packages ORDER BY id DESC');
    $rows = $stmt->fetchAll();
    echo json_encode(['status' => 'success', 'packages' => $rows]);
    exit();
}

// 2. POST: Add a new package with transaction & audit event
if ($method === 'POST') {
    $data = json_decode(file_get_contents('php://input'), true) ?? [];

    if (empty($data['tracking']) || empty($data['destination'])) {
        http_response_code(400);
        echo json_encode(['error' => 'Tracking number and destination are required.']);
        exit();
    }

    try {
        $pdo->beginTransaction();
        $stmt = $pdo->prepare('INSERT INTO packages (tracking_number, destination, size, weight, priority, status) VALUES (:tracking, :dest, :size, :weight, :priority, "Received")');
        $stmt->execute([
            ':tracking' => strtoupper(trim($data['tracking'])),
            ':dest'     => trim($data['destination']),
            ':size'     => $data['size'] ?? 'Medium',
            ':weight'   => $data['weight'] ?? 1.0,
            ':priority' => $data['priority'] ?? 'Normal'
        ]);

        $pkgId = (int)$pdo->lastInsertId();
        $evStmt = $pdo->prepare('INSERT INTO delivery_events (package_id, kind, detail) VALUES (:pid, "Registration", :detail)');
        $evStmt->execute([
            ':pid'    => $pkgId,
            ':detail' => 'Checked in at Ellis Hub → ' . trim($data['destination'])
        ]);
        $pdo->commit();

        http_response_code(201);
        echo json_encode(['status' => 'success', 'message' => 'Package added successfully']);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        http_response_code(409);
        echo json_encode(['error' => 'Tracking number already exists.']);
    }
    exit();
}

// 3. PUT: Update package status & optional electronic sign-off
if ($method === 'PUT') {
    $data = json_decode(file_get_contents('php://input'), true) ?? [];
    $tracking = strtoupper(trim((string)($data['tracking'] ?? '')));

    if ($tracking === '') {
        http_response_code(400);
        echo json_encode(['error' => 'Tracking number is required.']);
        exit();
    }

    $pdo->beginTransaction();
    $stmt = $pdo->prepare('UPDATE packages SET status = COALESCE(:status, status), signed_by = COALESCE(:signedBy, signed_by), signed_at = COALESCE(:signedAt, signed_at) WHERE tracking_number = :tracking');
    $stmt->execute([
        ':status'   => $data['status'] ?? null,
        ':signedBy' => isset($data['signedBy']) ? trim((string)$data['signedBy']) : null,
        ':signedAt' => $data['signedAt'] ?? null,
        ':tracking' => $tracking
    ]);
    $pdo->commit();

    echo json_encode(['status' => 'success', 'message' => 'Status updated']);
    exit();
}

// 4. DELETE: Cancel & remove package by tracking number
if ($method === 'DELETE') {
    $tracking = strtoupper(trim((string)($_GET['tracking'] ?? '')));
    if ($tracking === '') {
        http_response_code(400);
        echo json_encode(['error' => 'Tracking number is required.']);
        exit();
    }

    $stmt = $pdo->prepare('DELETE FROM packages WHERE tracking_number = :tracking');
    $stmt->execute([':tracking' => $tracking]);
    if ($stmt->rowCount() === 0) {
        http_response_code(404);
        echo json_encode(['error' => 'Package not found.']);
        exit();
    }

    echo json_encode(['status' => 'success', 'deleted' => $tracking]);
    exit();
}
