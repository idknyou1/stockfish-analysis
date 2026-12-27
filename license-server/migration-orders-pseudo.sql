-- Migration: add pseudo (username) to orders.
-- Run this once on an existing D1 database that already has the orders table.
-- Safe to run before deploying the worker that reads/writes pseudo.
-- Note: SQLite/D1 does not support ADD COLUMN IF NOT EXISTS; run once.

ALTER TABLE orders ADD COLUMN pseudo TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_orders_pseudo ON orders(pseudo);
