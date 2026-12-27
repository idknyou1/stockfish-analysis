-- Stockfish License — schéma Cloudflare D1 (base « stockfish-licenses »)
-- À exécuter une fois dans la console D1 (ou via wrangler d1 execute).

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS licenses (
  id               TEXT PRIMARY KEY,
  license_key      TEXT NOT NULL UNIQUE,
  note             TEXT NOT NULL DEFAULT '',
  engine           TEXT NOT NULL DEFAULT 'lite' CHECK (engine IN ('lite', 'full')), -- moteur autorisé par la clé : lite ou full uniquement
  created_at       INTEGER NOT NULL,          -- horodatage en millisecondes (UTC)
  expires_at       INTEGER NOT NULL,          -- created_at + duration_seconds * 1000
  revoked_at       INTEGER,                   -- NULL tant que la clé n'est pas révoquée
  max_activations  INTEGER NOT NULL DEFAULT 1 CHECK (max_activations >= 0), -- 0 = illimité
  duration_seconds INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_licenses_expires_at ON licenses (expires_at);
CREATE INDEX IF NOT EXISTS idx_licenses_engine ON licenses (engine);

CREATE TABLE IF NOT EXISTS activations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  license_id    TEXT NOT NULL,
  install_id    TEXT NOT NULL,                -- identifiant aléatoire de l'installation de l'extension
  activated_at  INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  user_agent    TEXT NOT NULL DEFAULT '',
  UNIQUE (license_id, install_id),
  FOREIGN KEY (license_id) REFERENCES licenses (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_activations_license ON activations (license_id);

-- Bons de commande créés depuis la page de vente (page /commandes, protégée par ADMIN_TOKEN).
-- Le montant et le libellé de l'offre sont recalculés par le Worker à partir de ORDER_PLANS.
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
