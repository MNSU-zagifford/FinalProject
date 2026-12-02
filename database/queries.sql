-- ========================================================
-- CIS 483 / CIS 583 - MNSU CampusEco SQL Query & Analytics Catalog
-- Operational Transactions, Window-Function Audit Verification & BI Reports
-- Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
-- ========================================================

-- Q1. Active Manifest Lookup with Joined EcoCart & Campus Zone Metadata
SELECT
    p.tracking_number AS tracking,
    p.destination,
    z.zone_code,
    z.zone_name,
    v.name AS assignedVehicle,
    p.size,
    p.weight,
    p.priority,
    p.status,
    p.signed_by AS signedBy,
    p.signed_at AS signedAt,
    p.preferred_location AS preferredLocation,
    p.handoff_mode AS handoffMode
FROM packages p
LEFT JOIN campus_zones z ON z.id = p.zone_id
LEFT JOIN vehicles v ON v.id = p.assigned_vehicle_id
WHERE p.deleted_at IS NULL
ORDER BY
    CASE WHEN p.priority = 'Urgent' AND p.status <> 'Delivered' THEN 0 ELSE 1 END,
    p.id DESC;

-- Q2. Pessimistic Row-Locked Parcel Status Advance (MySQL InnoDB Transaction)
-- Prevents lost updates when a Hub Operator and Courier update the same barcode concurrently.
-- Q2. Pessimistic Row-Locked Parcel Status Advance
-- Only packages currently Loaded can advance to En Route.
-- Prevents invalid status transitions and concurrent lost updates.

START TRANSACTION;

SELECT
    id,
    status,
    signed_by,
    assigned_vehicle_id,
    battery_deducted
FROM packages
WHERE tracking_number = 'PKG10234'
    AND deleted_at IS NULL
FOR UPDATE;

UPDATE packages
SET status = 'En Route',
    assigned_vehicle_id = COALESCE(assigned_vehicle_id, 1)
WHERE tracking_number = 'PKG10234'
    AND deleted_at IS NULL
    AND status = 'Loaded';

COMMIT;

-- Q4. Improved Cryptographic Hash-Chain Continuity Verification
-- Detects missing initial events, sequence gaps and broken hash links.
-- Returns zero broken links for an empty audit ledger.

SELECT
    COUNT(*) AS total_events,
    COALESCE(SUM(
        CASE
            WHEN previous_index IS NULL
                AND chain_index <> 0 THEN 1

            WHEN chain_index = 0
                AND prev_hash <> REPEAT('0', 64) THEN 1

            WHEN chain_index > 0
                AND (
                    expected_prev_hash IS NULL
                    OR prev_hash <> expected_prev_hash
                    OR chain_index <> previous_index + 1
                ) THEN 1

            ELSE 0
        END
    ), 0) AS broken_chain_links
FROM (
    SELECT
        chain_index,
        prev_hash,
        event_hash,
        LAG(event_hash) OVER (
            ORDER BY chain_index ASC
        ) AS expected_prev_hash,
        LAG(chain_index) OVER (
            ORDER BY chain_index ASC
        ) AS previous_index
    FROM delivery_events
) audit_window;
-- Q5. Campus Corridor Zone Congestion & Smart Locker Capacity Utilization
SELECT
    z.zone_code,
    z.zone_name,
    z.locker_capacity,
    COUNT(p.id) AS total_parcels,
    COALESCE(SUM(CASE WHEN p.status <> 'Delivered' THEN 1 ELSE 0 END), 0) AS open_parcels,
    COALESCE(SUM(CASE WHEN p.priority = 'Urgent' AND p.status <> 'Delivered' THEN 1 ELSE 0 END), 0) AS urgent_backlog,
    ROUND(
        (COALESCE(SUM(CASE WHEN p.status <> 'Delivered' THEN 1 ELSE 0 END), 0) * 100.0) / NULLIF(z.locker_capacity, 0),
        1
    ) AS locker_utilization_pct
FROM campus_zones z
LEFT JOIN packages p ON p.zone_id = z.id AND p.deleted_at IS NULL
GROUP BY z.id, z.zone_code, z.zone_name, z.locker_capacity
ORDER BY z.corridor_pct ASC;

-- Q6. Electric Cart Fleet Payload, Battery Reserve & Dispatch Readiness
SELECT
    v.cart_code,
    v.name,
    v.battery_level,
    v.status,
    CASE
        WHEN v.battery_level < 20 THEN 'CRITICAL_SWAP'
        WHEN v.battery_level < 40 THEN 'RECHARGE_SOON'
        ELSE 'ROUTE_READY'
    END AS battery_health,
    COUNT(p.id) AS active_parcels,
    ROUND(COALESCE(SUM(p.weight), 0), 2) AS active_payload_lbs
FROM vehicles v
LEFT JOIN packages p
    ON p.assigned_vehicle_id = v.id
   AND p.deleted_at IS NULL
   AND p.status IN ('Loaded', 'En Route')
GROUP BY v.id, v.cart_code, v.name, v.battery_level, v.status
ORDER BY v.id ASC;

-- Q7. Urgent Parcel Queue Priority Ranking (Window Function RANK)
SELECT
    p.tracking_number,
    p.destination,
    p.priority,
    p.status,
    p.weight,
    RANK() OVER (
        ORDER BY
            CASE p.priority WHEN 'Urgent' THEN 0 ELSE 1 END,
            CASE p.status WHEN 'En Route' THEN 0 WHEN 'Loaded' THEN 1 ELSE 2 END,
            p.created_at ASC
    ) AS dispatch_queue_rank
FROM packages p
WHERE p.deleted_at IS NULL AND p.status <> 'Delivered';

-- Q8. Campus Carbon Footprint & Diesel Van Replacement Analytics
SELECT * FROM v_environmental_impact;

-- Q9. Staff Actor Audit Activity Breakdown
SELECT
    actor,
    kind,
    COUNT(*) AS action_count,
    MAX(logged_at) AS latest_event_at
FROM delivery_events
GROUP BY actor, kind
ORDER BY action_count DESC;

-- Q10. Expired Revoked JWT Token Cleanup Maintenance Query
DELETE FROM token_revocations
WHERE expires_at <= UTC_TIMESTAMP();
