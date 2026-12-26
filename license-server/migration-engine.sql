-- Migration pour une base D1 « stockfish-licenses » déjà créée avec l'ancien schéma.
-- Ajoute la colonne engine : les clés existantes deviennent des clés « lite ».
-- À exécuter UNE SEULE FOIS dans la console D1 (ou via wrangler d1 execute).
-- Ne pas relancer schema.sql sur une base existante : CREATE TABLE IF NOT EXISTS ne modifie pas les tables.

ALTER TABLE licenses ADD COLUMN engine TEXT NOT NULL DEFAULT 'lite';

CREATE INDEX IF NOT EXISTS idx_licenses_engine ON licenses (engine);
