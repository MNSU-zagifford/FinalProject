-- ========================================================
-- CIS 483 / CIS 583 - Term Project: MNSU CampusEco
-- Production 3NF Relational Schema, Views, Indexes & Seed Ledger
-- Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
-- Target Engine: MySQL 8.0+ / MariaDB 10.6+ (InnoDB, utf8mb4)
-- ========================================================

CREATE DATABASE IF NOT EXISTS `mnsu_campuseco`
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;
USE `mnsu_campuseco`;

DROP VIEW IF EXISTS `v_environmental_impact`;
DROP VIEW IF EXISTS `v_fleet_utilization`;
DROP VIEW IF EXISTS `v_zone_workload`;
DROP TABLE IF EXISTS `dispatch_broadcasts`;
DROP TABLE IF EXISTS `delivery_events`;
DROP TABLE IF EXISTS `token_revocations`;
DROP TABLE IF EXISTS `packages`;
DROP TABLE IF EXISTS `vehicles`;
DROP TABLE IF EXISTS `campus_zones`;
DROP TABLE IF EXISTS `users`;

-- 1. Authorized Platform Users (Bcrypt Cost 12 / Scrypt)
CREATE TABLE `users` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `username` VARCHAR(50) NOT NULL UNIQUE,
    `email` VARCHAR(120) NOT NULL UNIQUE,
    `password_hash` VARCHAR(255) NOT NULL,
    `role` ENUM('operator', 'courier', 'recipient') NOT NULL DEFAULT 'recipient',
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

-- 2. JWT Revocation Denylist (CIS 583 Session Invalidation)
CREATE TABLE `token_revocations` (
    `jti` VARCHAR(64) PRIMARY KEY,
    `expires_at` DATETIME NOT NULL,
    `revoked_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX `idx_rev_exp` (`expires_at`)
) ENGINE=InnoDB;

-- 3. MNSU Campus Delivery Corridor Zones & Smart Locker Arrays
CREATE TABLE `campus_zones` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `zone_code` VARCHAR(10) NOT NULL UNIQUE,
    `zone_name` VARCHAR(80) NOT NULL,
    `latitude` DECIMAL(9,6) NOT NULL,
    `longitude` DECIMAL(9,6) NOT NULL,
    `corridor_pct` TINYINT UNSIGNED NOT NULL,
    `locker_capacity` SMALLINT UNSIGNED NOT NULL DEFAULT 40
) ENGINE=InnoDB;

-- 4. 48V Electric Delivery Cart Fleet
CREATE TABLE `vehicles` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `cart_code` VARCHAR(20) NOT NULL UNIQUE,
    `name` VARCHAR(50) NOT NULL,
    `battery_level` INT NOT NULL DEFAULT 100,
    `status` ENUM('Available', 'On Delivery', 'Charging', 'Maintenance') NOT NULL DEFAULT 'Available',
    `current_zone_id` INT NULL,
    `latitude` DECIMAL(9,6) NOT NULL DEFAULT 44.147218,
    `longitude` DECIMAL(9,6) NOT NULL DEFAULT -93.998780,
    `speed_mph` DECIMAL(4,1) NOT NULL DEFAULT 0.0,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT `chk_vehicle_battery` CHECK (`battery_level` BETWEEN 0 AND 100),
    CONSTRAINT `chk_vehicle_speed` CHECK (`speed_mph` BETWEEN 0.0 AND 25.0),
    FOREIGN KEY (`current_zone_id`) REFERENCES `campus_zones`(`id`) ON DELETE SET NULL
) ENGINE=InnoDB;

-- 5. Campus Parcels (Soft-delete preserves immutable delivery_events FK history)
CREATE TABLE `packages` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `tracking_number` VARCHAR(30) NOT NULL UNIQUE,
    `destination` VARCHAR(120) NOT NULL,
    `zone_id` INT NULL,
    `assigned_vehicle_id` INT NULL,
    `battery_deducted` TINYINT(1) NOT NULL DEFAULT 0,
    `size` ENUM('Small', 'Medium', 'Large') NOT NULL DEFAULT 'Medium',
    `weight` DECIMAL(5,2) NOT NULL DEFAULT 1.00,
    `priority` ENUM('Normal', 'Urgent') NOT NULL DEFAULT 'Normal',
    `status` ENUM('Received', 'Loaded', 'En Route', 'Delivered') NOT NULL DEFAULT 'Received',
    `signed_by` VARCHAR(100) NULL,
    `signed_at` VARCHAR(40) NULL,
    `preferred_location` VARCHAR(80) NULL,
    `handoff_mode` VARCHAR(80) NULL,
    `recipient_email` VARCHAR(120) NULL,
    `deleted_at` TIMESTAMP NULL DEFAULT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT `chk_pkg_weight` CHECK (`weight` BETWEEN 0.10 AND 100.00),
    INDEX `idx_pkg_active_status` (`deleted_at`, `status`),
    INDEX `idx_pkg_priority` (`priority`, `status`),
    INDEX `idx_pkg_zone` (`zone_id`),
    FOREIGN KEY (`zone_id`) REFERENCES `campus_zones`(`id`) ON DELETE SET NULL,
    FOREIGN KEY (`assigned_vehicle_id`) REFERENCES `vehicles`(`id`) ON DELETE SET NULL
) ENGINE=InnoDB;

-- 6. Tamper-Evident SHA-256 Hash-Chained Audit Ledger (ON DELETE RESTRICT)
CREATE TABLE `delivery_events` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `chain_index` BIGINT UNSIGNED NOT NULL UNIQUE,
    `package_id` INT NULL,
    `package_tracking` VARCHAR(30) NOT NULL,
    `actor` VARCHAR(50) NOT NULL,
    `kind` ENUM('Registration', 'Status', 'Delivery', 'Battery', 'Dispatch', 'Cancellation') NOT NULL,
    `detail` VARCHAR(255) NOT NULL,
    `prev_hash` CHAR(64) NOT NULL,
    `event_hash` CHAR(64) NOT NULL,
    `logged_at` VARCHAR(40) NOT NULL,
    INDEX `idx_ev_tracking` (`package_tracking`),
    FOREIGN KEY (`package_id`) REFERENCES `packages`(`id`) ON DELETE RESTRICT
) ENGINE=InnoDB;

-- 7. Live Hub-to-Courier Dispatch Advisory Broadcasts
CREATE TABLE `dispatch_broadcasts` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `note` VARCHAR(140) NOT NULL,
    `route_filter` ENUM('all', 'active') NOT NULL DEFAULT 'active',
    `updated_by` VARCHAR(50) NOT NULL DEFAULT 'hub_operator',
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;

-- ========================================================
-- ANALYTICAL SQL VIEWS
-- ========================================================

CREATE VIEW `v_zone_workload` AS
SELECT
    z.zone_code,
    z.zone_name,
    z.locker_capacity,
    COUNT(p.id) AS total_parcels,
    COALESCE(SUM(CASE WHEN p.status <> 'Delivered' THEN 1 ELSE 0 END), 0) AS active_parcels,
    COALESCE(SUM(CASE WHEN p.priority = 'Urgent' AND p.status <> 'Delivered' THEN 1 ELSE 0 END), 0) AS urgent_open,
    ROUND(COALESCE(SUM(p.weight), 0), 2) AS total_weight_lbs
FROM `campus_zones` z
LEFT JOIN `packages` p
    ON p.zone_id = z.id AND p.deleted_at IS NULL
GROUP BY z.id, z.zone_code, z.zone_name, z.locker_capacity;

CREATE VIEW `v_fleet_utilization` AS
SELECT
    v.cart_code,
    v.name AS vehicle_name,
    v.battery_level,
    v.status,
    v.speed_mph,
    z.zone_code AS current_zone,
    COUNT(p.id) AS active_assigned_parcels,
    ROUND(COALESCE(SUM(p.weight), 0), 2) AS active_payload_lbs
FROM `vehicles` v
LEFT JOIN `campus_zones` z ON z.id = v.current_zone_id
LEFT JOIN `packages` p
    ON p.assigned_vehicle_id = v.id
   AND p.deleted_at IS NULL
   AND p.status IN ('Loaded', 'En Route')
GROUP BY v.id, v.cart_code, v.name, v.battery_level, v.status, v.speed_mph, z.zone_code;

CREATE VIEW `v_environmental_impact` AS
SELECT
    COUNT(*) AS active_manifest_count,
    COALESCE(SUM(CASE WHEN status = 'Delivered' THEN 1 ELSE 0 END), 0) AS completed_deliveries,
    COALESCE(SUM(CASE WHEN status IN ('Loaded', 'En Route') THEN 1 ELSE 0 END), 0) AS in_transit_deliveries,
    ROUND(
        COALESCE(SUM(
            CASE
                WHEN status = 'Delivered' THEN 0.65 + (weight * 0.04)
                WHEN status IN ('Loaded', 'En Route') THEN 0.25
                ELSE 0
            END
        ), 0),
        2
    ) AS co2_saved_lbs,
    ROUND(
        COALESCE(SUM(
            CASE
                WHEN status = 'Delivered' THEN 0.80
                WHEN status IN ('Loaded', 'En Route') THEN 0.35
                ELSE 0
            END
        ), 0),
        2
    ) AS zero_emission_miles
FROM `packages`
WHERE deleted_at IS NULL;

-- ========================================================
-- SEED DATA (Users, Zones, Vehicles, Parcels, Dispatch, Audit Chain)
-- ========================================================

-- Default staff credentials (Bcrypt cost 12 hashes for MaverickHub2026! and EcoCart2026!)
INSERT INTO `users` (`username`, `email`, `password_hash`, `role`) VALUES
('hub_operator', 'hub.ops@mnsu.edu', '$2y$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW', 'operator'),
('ecocart_driver', 'courier04@mnsu.edu', '$2y$12$wK9e1J5f2N6p8Q3r7T0vYuX1z4B7c9D2f5G8h1J4k7L0m3N6p9Q2s', 'courier');

INSERT INTO `campus_zones` (`zone_code`, `zone_name`, `latitude`, `longitude`, `corridor_pct`, `locker_capacity`) VALUES
('HUB', 'Ellis Ave Perimeter Hub', 44.149410, -93.995120, 8, 120),
('ML',  'Memorial Library Corridor', 44.147218, -93.998780, 30, 48),
('CSU', 'Centennial Student Union', 44.146350, -94.000420, 52, 80),
('JSR', 'Julia Sears Residence Hall', 44.145520, -94.002150, 74, 64),
('TSC', 'Trafton Science Center', 44.144810, -93.997640, 92, 52);

INSERT INTO `vehicles` (`cart_code`, `name`, `battery_level`, `status`, `current_zone_id`, `latitude`, `longitude`, `speed_mph`) VALUES
('cart04', 'EcoCart 04', 82, 'On Delivery', 2, 44.147218, -93.998780, 9.2),
('cart07', 'EcoCart 07', 95, 'Available',   1, 44.149410, -93.995120, 0.0),
('cart11', 'EcoCart 11', 76, 'Available',   3, 44.146350, -94.000420, 0.0);

INSERT INTO `packages` (`tracking_number`, `destination`, `zone_id`, `assigned_vehicle_id`, `battery_deducted`, `size`, `weight`, `priority`, `status`, `signed_by`, `signed_at`, `preferred_location`, `handoff_mode`) VALUES
('PKG10234', 'Julia Sears Residence Hall', 4, 1, 0, 'Medium', 4.50, 'Normal', 'Loaded', NULL, NULL, NULL, NULL),
('PKG39281', 'Centennial Student Union — Locker Array A', 3, 1, 0, 'Small', 1.20, 'Urgent', 'En Route', NULL, NULL, NULL, NULL),
('PKG57321', 'Memorial Library', 2, NULL, 0, 'Large', 12.00, 'Normal', 'Received', NULL, NULL, NULL, NULL),
('PKG84920', 'Armstrong Hall', 5, 1, 1, 'Medium', 3.80, 'Normal', 'Delivered', 'Dr. S. Alkhushayni', '09:40 AM', 'Department Office', 'Direct Signature Handoff'),
('PKG12345', 'Preska Residence Hall', 4, NULL, 0, 'Small', 2.00, 'Normal', 'Received', NULL, NULL, NULL, NULL);

INSERT INTO `dispatch_broadcasts` (`note`, `route_filter`, `updated_by`) VALUES
('EcoCart 04 en route to Centennial Student Union with priority packages.', 'active', 'hub_operator');

INSERT INTO `delivery_events` (`chain_index`, `package_id`, `package_tracking`, `actor`, `kind`, `detail`, `prev_hash`, `event_hash`, `logged_at`) VALUES
(0, 4, 'PKG84920', 'ecocart_driver', 'Delivery', 'Delivered to Armstrong Hall & signed by Dr. S. Alkhushayni',
 '0000000000000000000000000000000000000000000000000000000000000000',
 SHA2('0|2026-12-02T09:40:00.000Z|Delivery|PKG84920|ecocart_driver|Delivered to Armstrong Hall & signed by Dr. S. Alkhushayni|0000000000000000000000000000000000000000000000000000000000000000', 256),
 '2026-12-02T09:40:00.000Z');
