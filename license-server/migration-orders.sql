-- Migration pour une base D1 « stockfish-licenses » déjà créée avec l'ancien schéma.
-- Ajoute la table orders (bons de commande) et ses index.
-- À exécuter UNE SEULE FOIS dans la console D1 (ou via wrangler d1 execute).
-- Peut être exécuté avant ou après migration-engine.sql : les deux migrations sont indépendantes.

CREATE TABLE IF NOT EXISTS orders (
  id              TEXT PRIMARY KEY,
  ref             TEXT NOT NULL UNIQUE,       -- référence CMD-AAAAMMJJ-XXXX affichée au client
  pseudo          TEXT NOT NULL DEFAULT '',  -- pseudo choisi par le client
  email           TEXT NOT NULL,              -- e-mail du client (minuscules)
  plan_id         TEXT NOT NULL,              -- jour | semaine | mois | an
  plan_name       TEXT NOT NULL,              -- libellé au moment de la commande
  duration_label  TEXT NOT NULL,              -- ex. « 7 jours »
  addon           INTEGER NOT NULL DEFAULT 0 CHECK (addon IN (0, 1)), -- option moteur complet (+2 €)
  total_cents     INTEGER NOT NULL CHECK (total_cents >= 0),          -- montant total en centimes d'euro
  currency        TEXT NOT NULL DEFAULT 'EUR',
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'cancelled')),
  created_at      INTEGER NOT NULL,           -- horodatage serveur en millisecondes (UTC)
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders (created_at);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_email ON orders(email);
CREATE INDEX IF NOT EXISTS idx_orders_pseudo ON orders(pseudo);
