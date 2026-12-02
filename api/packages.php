<?php
// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco
// Phase 3: Task 3.4 - Hardened Packages API Endpoint (PDO + Audit Chain)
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

$caller = campuseco_auth_user($pdo);
$isStaff = $caller && in_array($caller['role'] ?? '', ['operator', 'courier'], true);

// 1. GET: Fetch active packages or look up single tracking ID (with PII masking)
if ($method === 'GET') {
    $baseSql = 'SELECT p.tracking_number AS tracking, p.destination, v.name AS assignedVehicle,
                       p.size, p.weight, p.priority, p.status,
                       p.signed_by AS signedBy, p.signed_at AS signedAt,
                       p.preferred_location AS preferredLocation,
                       p.handoff_mode AS handoffMode,
                       p.recipient_email AS recipientEmail
                FROM packages p
                LEFT JOIN vehicles v ON v.id = p.assigned_vehicle_id
                WHERE p.deleted_at IS NULL';

    $qTrack = strtoupper(trim((string)($_GET['tracking'] ?? '')));
    if ($qTrack !== '') {
        $stmt = $pdo->prepare($baseSql . ' AND p.tracking_number = :tracking LIMIT 1');
        $stmt->execute([':tracking' => $qTrack]);
        $row = $stmt->fetch();
        if (!$row) {
            http_response_code(404);
            echo json_encode(['error' => 'Tracking number not found.']);
            exit();
        }
        if (!$isStaff) {
            $row['recipientEmail'] = campuseco_mask_email($row['recipientEmail']);
        }
        echo json_encode(['status' => 'success', 'package' => $row]);
        exit();
    }

    $rows = $pdo->query($baseSql . ' ORDER BY p.id DESC')->fetchAll();
    if (!$isStaff) {
        foreach ($rows as &$r) {
            $r['recipientEmail'] = campuseco_mask_email($r['recipientEmail']);
        }
        unset($r);
    }
    echo json_encode(['status' => 'success', 'packages' => $rows]);
    exit();
}

// 2. POST: Register incoming parcel (Operator RBAC + Transaction + Hash-Chained Event)
if ($method === 'POST') {
    $staff = campuseco_require_role($pdo, ['operator']);
    $data = json_decode(file_get_contents('php://input'), true);
    if (!is_array($data)) {
        http_response_code(400);
        echo json_encode(['error' => 'Invalid JSON payload.']);
        exit();
    }

    $tracking = strtoupper(trim((string)($data['tracking'] ?? '')));
    $destination = trim((string)($data['destination'] ?? ''));
    $weight = isset($data['weight']) && is_numeric($data['weight']) ? floatval($data['weight']) : -1;

    if (!preg_match('/^[A-Z0-9_\-]{5,25}$/', $tracking) || $destination === '' || strlen($destination) > 120 || $weight < 0.1 || $weight > 100) {
        http_response_code(400);
        echo json_encode(['error' => 'Valid tracking ID, destination, and weight (0.1-100 lbs) are required.']);
        exit();
    }

    $size = in_array($data['size'] ?? '', ['Small', 'Medium', 'Large'], true) ? $data['size'] : 'Medium';
    $priority = in_array($data['priority'] ?? '', ['Normal', 'Urgent'], true) ? $data['priority'] : 'Normal';

    try {
        $pdo->beginTransaction();
        $zoneId = campuseco_resolve_zone_id($pdo, $destination);
        $stmt = $pdo->prepare(
            'INSERT INTO packages (tracking_number, destination, zone_id, size, weight, priority, status)
             VALUES (:tracking, :dest, :zid, :size, :weight, :priority, "Received")'
        );
        $stmt->execute([
            ':tracking' => $tracking,
            ':dest'     => $destination,
            ':zid'      => $zoneId,
            ':size'     => $size,
            ':weight'   => $weight,
            ':priority' => $priority
        ]);

        $pkgId = (int)$pdo->lastInsertId();
        campuseco_append_audit($pdo, $pkgId, $tracking, $staff['username'], 'Registration', "Checked in at Ellis Hub -> $destination");
        $pdo->commit();

        http_response_code(201);
        echo json_encode(['status' => 'success', 'message' => 'Package added successfully']);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        http_response_code(409);
        echo json_encode(['error' => "Tracking number \"$tracking\" already exists."]);
    }
    exit();
}

// 3. PUT: Update package status (Staff RBAC) OR recipient preferences / e-sign-off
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

    $signedBy = isset($data['signedBy']) ? trim((string)$data['signedBy']) : null;
    $hasPrefUpdate = isset($data['preferredLocation']) || isset($data['handoffMode']) || isset($data['recipientEmail']);
    $status = $data['status'] ?? null;

    if ($status !== null && !in_array($status, ['Received', 'Loaded', 'En Route', 'Delivered'], true)) {
        http_response_code(400);
        echo json_encode(['error' => 'Invalid delivery status.']);
        exit();
    }

    // Staff status changes require operator or courier role
    if ($status !== null && ($signedBy === null || $signedBy === '') && !$hasPrefUpdate) {
        $caller = campuseco_require_role($pdo, ['operator', 'courier']);
    }

    $email = null;
    if (isset($data['recipientEmail']) && trim((string)$data['recipientEmail']) !== '') {
        $email = filter_var(trim((string)$data['recipientEmail']), FILTER_VALIDATE_EMAIL);
        if (!$email) {
            http_response_code(400);
            echo json_encode(['error' => 'Invalid recipient email address.']);
            exit();
        }
    }

    try {
        $pdo->beginTransaction();
        $find = $pdo->prepare('SELECT id, status, signed_by, assigned_vehicle_id, battery_deducted FROM packages WHERE tracking_number = :tracking AND deleted_at IS NULL FOR UPDATE');
        $find->execute([':tracking' => $tracking]);
        $existing = $find->fetch();
        if (!$existing) {
            $pdo->rollBack();
            http_response_code(404);
            echo json_encode(['error' => 'Package not found.']);
            exit();
        }

        if ($signedBy !== null && $signedBy !== '') {
            if (!empty($existing['signed_by'])) {
                $pdo->rollBack();
                http_response_code(409);
                echo json_encode(['error' => 'Package signature is already locked and cannot be overwritten.']);
                exit();
            }
            if ($existing['status'] === 'Received' && !$isStaff) {
                $pdo->rollBack();
                http_response_code(400);
                echo json_encode(['error' => 'Package must be Loaded or En Route before recipient sign-off.']);
                exit();
            }
            $status = 'Delivered';
        }

        $assignedVid = $existing['assigned_vehicle_id'];
        if (($status === 'Loaded' || $status === 'En Route') && !$assignedVid) {
            $vRow = $pdo->query('SELECT id FROM vehicles ORDER BY id ASC LIMIT 1')->fetch();
            $assignedVid = $vRow ? (int)$vRow['id'] : null;
        }

        $batteryDeducted = (int)$existing['battery_deducted'];
        if ($status === 'Delivered' && !$batteryDeducted && $assignedVid) {
            $pdo->prepare('UPDATE vehicles SET battery_level = GREATEST(0, battery_level - 2) WHERE id = :vid')
                ->execute([':vid' => $assignedVid]);
            $batteryDeducted = 1;
        }

        $stmt = $pdo->prepare(
            'UPDATE packages
             SET status = COALESCE(:status, status),
                 assigned_vehicle_id = :vid,
                 battery_deducted = :bded,
                 signed_by = COALESCE(:signedBy, signed_by),
                 signed_at = COALESCE(:signedAt, signed_at),
                 preferred_location = COALESCE(:prefLoc, preferred_location),
                 handoff_mode = COALESCE(:handoff, handoff_mode),
                 recipient_email = COALESCE(:email, recipient_email)
             WHERE id = :id'
        );
        $stmt->execute([
            ':status'   => $status,
            ':vid'      => $assignedVid,
            ':bded'     => $batteryDeducted,
            ':signedBy' => ($signedBy !== '') ? $signedBy : null,
            ':signedAt' => $data['signedAt'] ?? null,
            ':prefLoc'  => isset($data['preferredLocation']) ? trim((string)$data['preferredLocation']) : null,
            ':handoff'  => isset($data['handoffMode']) ? trim((string)$data['handoffMode']) : null,
            ':email'    => $email,
            ':id'       => $existing['id']
        ]);

        $actor = $caller['username'] ?? ($signedBy ?: 'recipient');
        $evDetail = ($signedBy !== null && $signedBy !== '')
            ? "Electronically signed by $signedBy"
            : ($status ? "Status -> $status" : 'Delivery preferences updated');
        $evKind = $status === 'Delivered' ? 'Delivery' : 'Status';
        campuseco_append_audit($pdo, (int)$existing['id'], $tracking, $actor, $evKind, $evDetail);

        $pdo->commit();
        echo json_encode(['status' => 'success', 'message' => 'Package updated']);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        http_response_code(500);
        echo json_encode(['error' => 'Database transaction failed.']);
    }
    exit();
}

// 4. DELETE: Soft-delete parcel (Operator RBAC + preserves ON DELETE RESTRICT audit history)
if ($method === 'DELETE') {
    $staff = campuseco_require_role($pdo, ['operator']);
    $tracking = strtoupper(trim((string)($_GET['tracking'] ?? '')));
    if ($tracking === '') {
        http_response_code(400);
        echo json_encode(['error' => 'Tracking number is required.']);
        exit();
    }

    try {
        $pdo->beginTransaction();
        $find = $pdo->prepare('SELECT id FROM packages WHERE tracking_number = :tracking AND deleted_at IS NULL FOR UPDATE');
        $find->execute([':tracking' => $tracking]);
        $pkg = $find->fetch();
        if (!$pkg) {
            $pdo->rollBack();
            http_response_code(404);
            echo json_encode(['error' => 'Package not found.']);
            exit();
        }

        $pdo->prepare('UPDATE packages SET deleted_at = CURRENT_TIMESTAMP WHERE id = :id')
            ->execute([':id' => $pkg['id']]);
        campuseco_append_audit($pdo, (int)$pkg['id'], $tracking, $staff['username'], 'Cancellation', "Cancelled at Central Hub");
        $pdo->commit();

        echo json_encode(['status' => 'success', 'deleted' => $tracking]);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        http_response_code(500);
        echo json_encode(['error' => 'Failed to cancel package.']);
    }
    exit();
}

http_response_code(405);
echo json_encode(['error' => 'Method not allowed.']);
