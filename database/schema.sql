-- ========================================================
-- CIS 483 / CIS 583 - Term Project: MNSU CampusEco
-- Hardened Relational Database Schema (InnoDB, Hash-Chained Audit Ledger)
-- Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
-- Database: MySQL / MariaDB
-- ========================================================

CREATE DATABASE IF NOT EXISTS `mnsu_campuseco`
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;
USE `mnsu_campuseco`;

DROP TABLE IF EXISTS `delivery_events`;
DROP TABLE IF EXISTS `token_revocations`;
DROP TABLE IF EXISTS `packages`;
DROP TABLE IF EXISTS `vehicles`;
DROP TABLE IF EXISTS `users`;

-- 1. Authorized Platform Users (Bcrypt Cost 12)
CREATE TABLE `users` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `username` VARCHAR(50) NOT NULL UNIQUE,
    `email` VARCHAR(120) NOT NULL UNIQUE,
    `password_hash` VARCHAR(255) NOT NULL,
    `role` ENUM('operator', 'courier', 'recipient') NOT NULL DEFAULT 'recipient',
    `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

-- 2. JWT Revocation Denylist (CIS 583 Security Domain 1)
CREATE TABLE `token_revocations` (
    `jti` CHAR(36) PRIMARY KEY,
    `expires_at` DATETIME NOT NULL,
    `revoked_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX `idx_rev_exp` (`expires_at`)
) ENGINE=InnoDB;

-- 3. Electric Delivery Fleet
CREATE TABLE `vehicles` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `cart_code` VARCHAR(20) NOT NULL UNIQUE,
    `name` VARCHAR(50) NOT NULL,
    `battery_level` INT NOT NULL DEFAULT 100,
    `status` ENUM('Available', 'On Delivery', 'Charging', 'Maintenance') DEFAULT 'Available'
) ENGINE=InnoDB;

-- 4. Campus Packages (Soft-delete ready to preserve audit trail)
CREATE TABLE `packages` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `tracking_number` VARCHAR(30) NOT NULL UNIQUE,
    `destination` VARCHAR(120) NOT NULL,
    `assigned_vehicle_id` INT NULL,
    `size` ENUM('Small', 'Medium', 'Large') DEFAULT 'Medium',
    `weight` DECIMAL(5,2) DEFAULT 1.00,
    `priority` ENUM('Normal', 'Urgent') DEFAULT 'Normal',
    `status` ENUM('Received', 'Loaded', 'En Route', 'Delivered') DEFAULT 'Received',
    `signed_by` VARCHAR(100) NULL,
    `signed_at` VARCHAR(40) NULL,
    `preferred_location` VARCHAR(80) NULL,
    `handoff_mode` VARCHAR(80) NULL,
    `recipient_email` VARCHAR(120) NULL,
    `deleted_at` TIMESTAMP NULL DEFAULT NULL,
    `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (`assigned_vehicle_id`) REFERENCES `vehicles`(`id`) ON DELETE SET NULL
) ENGINE=InnoDB;

-- 5. Tamper-Evident Hash-Chained Delivery Events (ON DELETE RESTRICT)
CREATE TABLE `delivery_events` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `chain_index` BIGINT UNSIGNED NOT NULL UNIQUE,
    `package_id` INT NOT NULL,
    `package_tracking` VARCHAR(30) NOT NULL,
    `actor` VARCHAR(50) NOT NULL,
    `kind` ENUM('Registration', 'Status', 'Delivery') NOT NULL,
    `detail` VARCHAR(255) NOT NULL,
    `prev_hash` CHAR(64) NOT NULL,
    `event_hash` CHAR(64) NOT NULL,
    `logged_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (`package_id`) REFERENCES `packages`(`id`) ON DELETE RESTRICT
) ENGINE=InnoDB;

-- Seed Fleet & Packages
INSERT INTO `vehicles` (`cart_code`, `name`, `battery_level`, `status`) VALUES
('cart04', 'EcoCart 04', 82, 'On Delivery'),
('cart07', 'EcoCart 07', 95, 'Available'),
('cart11', 'EcoCart 11', 76, 'Available');

INSERT INTO `packages` (`tracking_number`, `destination`, `assigned_vehicle_id`, `size`, `weight`, `priority`, `status`, `signed_by`, `signed_at`) VALUES
('PKG10234', 'Julia Sears Residence Hall', 1, 'Medium', 4.5, 'Normal', 'Loaded', NULL, NULL),
('PKG12345', 'Preska Residence Hall', NULL, 'Small', 2.0, 'Normal', 'Received', NULL, NULL),
('PKG39281', 'Centennial Student Union — Locker Array A', 1, 'Small', 1.2, 'Urgent', 'En Route', NULL, NULL),
('PKG57321', 'Memorial Library', NULL, 'Large', 12.0, 'Normal', 'Received', NULL, NULL),
('PKG84920', 'Armstrong Hall', 1, 'Medium', 3.8, 'Normal', 'Delivered', 'Dr. S. Alkhushayni', '09:40 AM');
