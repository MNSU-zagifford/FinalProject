-- ========================================================
-- CIS 483 / 583 - Term Project: MNSU CampusEco
-- Phase 3: Task 3.4 - Relational Database Schema
-- Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
-- Database: MySQL / MariaDB (Normalized Relational Schema)
-- ========================================================

CREATE DATABASE IF NOT EXISTS `mnsu_campuseco`;
USE `mnsu_campuseco`;

DROP TABLE IF EXISTS `delivery_events`;
DROP TABLE IF EXISTS `packages`;
DROP TABLE IF EXISTS `vehicles`;
DROP TABLE IF EXISTS `users`;

-- 1. Authorized Platform Users (Bcrypt Password Hashing — Task 3.4)
CREATE TABLE `users` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `username` VARCHAR(50) NOT NULL UNIQUE,
    `email` VARCHAR(120) NOT NULL UNIQUE,
    `password_hash` VARCHAR(255) NOT NULL,          -- PHP password_hash(..., PASSWORD_BCRYPT)
    `role` ENUM('operator', 'courier', 'recipient') NOT NULL DEFAULT 'recipient',
    `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 2. Electric Delivery Fleet
CREATE TABLE `vehicles` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `cart_code` VARCHAR(20) NOT NULL UNIQUE,        -- e.g. 'cart04'
    `name` VARCHAR(50) NOT NULL,                    -- e.g. 'EcoCart 04'
    `battery_level` INT NOT NULL DEFAULT 100,       -- 0 to 100%
    `status` ENUM('Available', 'On Delivery', 'Charging', 'Maintenance') DEFAULT 'Available'
);

-- 3. Campus Packages (vehicles -> packages Foreign Key)
CREATE TABLE `packages` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `tracking_number` VARCHAR(30) NOT NULL UNIQUE,  -- e.g. 'PKG10234'
    `destination` VARCHAR(120) NOT NULL,            -- e.g. 'Julia Sears Residence Hall'
    `assigned_vehicle_id` INT NULL,
    `size` ENUM('Small', 'Medium', 'Large') DEFAULT 'Medium',
    `weight` DECIMAL(5,2) DEFAULT 1.00,
    `priority` ENUM('Normal', 'Urgent') DEFAULT 'Normal',
    `status` ENUM('Received', 'Loaded', 'En Route', 'Delivered') DEFAULT 'Received',
    `signed_by` VARCHAR(100) NULL,                  -- Electronic recipient sign-off
    `signed_at` VARCHAR(40) NULL,
    `preferred_location` VARCHAR(80) NULL,
    `handoff_mode` VARCHAR(80) NULL,
    `recipient_email` VARCHAR(120) NULL,
    `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (`assigned_vehicle_id`) REFERENCES `vehicles`(`id`) ON DELETE SET NULL
);

-- 4. Delivery Events Audit Log (packages -> delivery_events Foreign Key)
CREATE TABLE `delivery_events` (
    `id` INT AUTO_INCREMENT PRIMARY KEY,
    `package_id` INT NOT NULL,
    `kind` ENUM('Registration', 'Status', 'Delivery') NOT NULL,
    `detail` VARCHAR(255) NOT NULL,
    `logged_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (`package_id`) REFERENCES `packages`(`id`) ON DELETE CASCADE
);

-- Seed Authorized Operators & Couriers (bcrypt cost=10 hashes)
INSERT INTO `users` (`username`, `email`, `password_hash`, `role`) VALUES
('hub_operator', 'hub.ops@mnsu.edu', '$2y$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi', 'operator'),
('ecocart_driver', 'courier04@mnsu.edu', '$2y$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi', 'courier');

-- Seed Fleet & Packages (Matches Live Demo)
INSERT INTO `vehicles` (`cart_code`, `name`, `battery_level`, `status`) VALUES
('cart04', 'EcoCart 04', 82, 'On Delivery'),
('cart07', 'EcoCart 07', 95, 'Available');

INSERT INTO `packages` (`tracking_number`, `destination`, `assigned_vehicle_id`, `size`, `weight`, `priority`, `status`, `signed_by`, `signed_at`) VALUES
('PKG10234', 'Julia Sears Residence Hall', 1, 'Medium', 4.5, 'Normal', 'Loaded', NULL, NULL),
('PKG12345', 'Preska Residence Hall', 1, 'Small', 2.0, 'Normal', 'Received', NULL, NULL),
('PKG39281', 'Centennial Student Union — Locker Array A', 1, 'Small', 1.2, 'Urgent', 'En Route', NULL, NULL),
('PKG57321', 'Memorial Library', NULL, 'Large', 12.0, 'Normal', 'Received', NULL, NULL),
('PKG84920', 'Armstrong Hall', 1, 'Medium', 3.8, 'Normal', 'Delivered', 'Dr. S. Alkhushayni', '09:40 AM');

INSERT INTO `delivery_events` (`package_id`, `kind`, `detail`) VALUES
(1, 'Registration', 'Checked in at Ellis Hub'),
(1, 'Status', 'Loaded onto EcoCart 04'),
(2, 'Registration', 'Checked in at Ellis Hub');
