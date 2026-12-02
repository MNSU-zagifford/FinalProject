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

// 1. GET: Fetch all packages or look up single tracking ID
if ($method === 'GET') {
    $qTrack = strtoupper(trim((string)($_GET['tracking'] ?? '')));
    if ($qTrack !== '') {
        $stmt = $pdo->prepare('SELECT tracking_number AS tracking, destination, size, weight, priority, status, signed_by AS signedBy, signed_at AS signedAt, preferred_location AS preferredLocation, handoff_mode AS handoffMode, recipient_email AS recipientEmail FROM packages WHERE tracking_number = :tracking LIMIT 1');
        $stmt->execute([':tracking' => $qTrack]);
        $row = $stmt->fetch();
        if (!$row) {
            http_response_code(404);
            echo json_encode(['error' => 'Tracking number not found.']);
            exit();
        }
        echo json_encode(['status' => 'success', 'package' => $row]);
        exit();
    }

    $stmt = $pdo->query('SELECT tracking_number AS tracking, destination, size, weight, priority, status, signed_by AS signedBy, signed_at AS signedAt, preferred_location AS preferredLocation, handoff_mode AS handoffMode, recipient_email AS recipientEmail FROM packages ORDER BY id DESC');
    $rows = $stmt->fetchAll();
    echo json_encode(['status' => 'success', 'packages' => $rows]);
    exit();
}

// 2. POST: Add a new package with transaction & audit event
if ($method === 'POST') {
    $data = json_decode(file_get_contents('php://input'), true);
    if (!is_array($data)) {
        http_response_code(400);
        echo json_encode(['error' => 'Invalid JSON payload.']);
        exit();
    }

    $tracking = strtoupper(trim((string)($data['tracking'] ?? '')));
    $destination = trim((string)($data['destination'] ?? ''));
    $weight = isset($data['weight']) ? floatval($data['weight']) : 1.0;

    if (!preg_match('/^[A-Z0-9_\-]{5,25}$/', $tracking) || $destination === '' || $weight < 0.1 || $weight > 100) {
        http_response_code(400);
        echo json_encode(['error' => 'Valid tracking ID, destination, and weight (0.1-100 lbs) are required.']);
        exit();
    }

    $size = in_array($data['size'] ?? '', ['Small', 'Medium', 'Large'], true) ? $data['size'] : 'Medium';
    $priority = in_array($data['priority'] ?? '', ['Normal', 'Urgent'], true) ? $data['priority'] : 'Normal';

    try {
        $pdo->beginTransaction();
        $stmt = $pdo->prepare('INSERT INTO packages (tracking_number, destination, size, weight, priority, status) VALUES (:tracking, :dest, :size, :weight, :priority, "Received")');
        $stmt->execute([
            ':tracking' => $tracking,
            ':dest'     => $destination,
            ':size'     => $size,
            ':weight'   => $weight,
            ':priority' => $priority
        ]);

        $pkgId = (int)$pdo->lastInsertId();
        $evStmt = $pdo->prepare('INSERT INTO delivery_events (package_id, kind, detail) VALUES (:pid, "Registration", :detail)');
        $evStmt->execute([
            ':pid'    => $pkgId,
            ':detail' => 'Checked in at Ellis Hub → ' . $destination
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

// 3. PUT: Update package status, delivery preferences, & electronic sign-off
if ($method === 'PUT') {
    $data = json_decode(file_get_contents('php://input'), true);
    if (!is_array($data)) {
        http_response_code(400);
        echo json_encode(['error' => 'Invalid JSON payload.']);
        exit();
    }

    $tracking = strtoupper(trim((string)($data['tracking'] ?? '')));
    if ($tracking === '') {
        http_response_code(400);
        echo json_encode(['error' => 'Tracking number is required.']);
        exit();
    }

    $status = $data['status'] ?? null;
    if ($status !== null && !in_array($status, ['Received', 'Loaded', 'En Route', 'Delivered'], true)) {
        http_response_code(400);
        echo json_encode(['error' => 'Invalid delivery status.']);
        exit();
    }

    $email = isset($data['recipientEmail']) && trim((string)$data['recipientEmail']) !== ''
        ? filter_var(trim((string)$data['recipientEmail']), FILTER_VALIDATE_EMAIL)
        : null;
    if (isset($data['recipientEmail']) && trim((string)$data['recipientEmail']) !== '' && !$email) {
        http_response_code(400);
        echo json_encode(['error' => 'Invalid recipient email address.']);
        exit();
    }

    try {
        $pdo->beginTransaction();
        $find = $pdo->prepare('SELECT id, status FROM packages WHERE tracking_number = :tracking LIMIT 1');
        $find->execute([':tracking' => $tracking]);
        $existing = $find->fetch();
        if (!$existing) {
            $pdo->rollBack();
            http_response_code(404);
            echo json_encode(['error' => 'Package not found.']);
            exit();
        }

        $signedBy = isset($data['signedBy']) ? trim((string)$data['signedBy']) : null;
        if ($signedBy !== null && $signedBy !== '') {
            $status = 'Delivered';
        }

        $stmt = $pdo->prepare('UPDATE packages SET status = COALESCE(:status, status), signed_by = COALESCE(:signedBy, signed_by), signed_at = COALESCE(:signedAt, signed_at), preferred_location = COALESCE(:prefLoc, preferred_location), handoff_mode = COALESCE(:handoff, handoff_mode), recipient_email = COALESCE(:email, recipient_email) WHERE id = :id');
        $stmt->execute([
            ':status'   => $status,
            ':signedBy' => $signedBy,
            ':signedAt' => $data['signedAt'] ?? null,
            ':prefLoc'  => isset($data['preferredLocation']) ? trim((string)$data['preferredLocation']) : null,
            ':handoff'  => isset($data['handoffMode']) ? trim((string)$data['handoffMode']) : null,
            ':email'    => $email,
            ':id'       => $existing['id']
        ]);

        $evDetail = $signedBy
            ? 'Electronically signed by ' . $signedBy
            : ($status ? 'Status → ' . $status : 'Delivery preferences updated');
        $evKind = $status === 'Delivered' ? 'Delivery' : 'Status';
        $evStmt = $pdo->prepare('INSERT INTO delivery_events (package_id, kind, detail) VALUES (:pid, :kind, :detail)');
        $evStmt->execute([':pid' => $existing['id'], ':kind' => $evKind, ':detail' => $evDetail]);

        $pdo->commit();
        echo json_encode(['status' => 'success', 'message' => 'Package updated']);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        http_response_code(500);
        echo json_encode(['error' => 'Database transaction failed.']);
    }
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

http_response_code(405);
echo json_encode(['error' => 'Method not allowed.']);
