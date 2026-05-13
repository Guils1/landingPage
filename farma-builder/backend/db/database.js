const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '../data/lppharma.db');

// Ensure data directory exists
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);

// Enable WAL mode for better performance
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ── Schema ────────────────────────────────────────────────────────
db.exec(`
  -- Admin users (LPPharma team)
  CREATE TABLE IF NOT EXISTS admins (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT    NOT NULL,
    email       TEXT    NOT NULL UNIQUE,
    password    TEXT    NOT NULL,
    created_at  TEXT    DEFAULT (datetime('now'))
  );

  -- Clients (farmácias)
  CREATE TABLE IF NOT EXISTS clients (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT    NOT NULL,
    email           TEXT    NOT NULL UNIQUE,
    password        TEXT    NOT NULL,
    phone           TEXT,
    cnpj            TEXT,
    razao_social    TEXT,
    status          TEXT    DEFAULT 'active',  -- active, suspended, cancelled
    plan            TEXT    DEFAULT 'monthly', -- monthly, annual
    plan_price      REAL    DEFAULT 99.90,
    created_at      TEXT    DEFAULT (datetime('now')),
    updated_at      TEXT    DEFAULT (datetime('now'))
  );

  -- Sites
  CREATE TABLE IF NOT EXISTS sites (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id       INTEGER NOT NULL REFERENCES clients(id),
    site_id         TEXT    NOT NULL UNIQUE,  -- internal UUID
    netlify_site_id TEXT,
    netlify_url     TEXT,
    custom_domain   TEXT,
    domain_status   TEXT    DEFAULT 'pending', -- pending, active, expired
    config          TEXT,   -- JSON with site config (colors, logo, etc)
    status          TEXT    DEFAULT 'active',  -- active, suspended
    created_at      TEXT    DEFAULT (datetime('now')),
    updated_at      TEXT    DEFAULT (datetime('now'))
  );

  -- Domains
  CREATE TABLE IF NOT EXISTS domains (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id       INTEGER NOT NULL REFERENCES clients(id),
    site_id         INTEGER REFERENCES sites(id),
    domain          TEXT    NOT NULL UNIQUE,
    tld             TEXT    NOT NULL,  -- .com, .shop, etc
    cf_zone_id      TEXT,
    registrar       TEXT    DEFAULT 'cloudflare',
    status          TEXT    DEFAULT 'pending',  -- pending, active, expired, failed
    registered_at   TEXT,
    expires_at      TEXT,
    auto_renew      INTEGER DEFAULT 1,
    price_paid      REAL,
    created_at      TEXT    DEFAULT (datetime('now'))
  );

  -- Subscriptions (Stripe)
  CREATE TABLE IF NOT EXISTS subscriptions (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id             INTEGER NOT NULL REFERENCES clients(id),
    stripe_customer_id    TEXT,
    stripe_subscription_id TEXT,
    stripe_price_id       TEXT,
    status                TEXT    DEFAULT 'active', -- active, past_due, cancelled
    current_period_start  TEXT,
    current_period_end    TEXT,
    cancel_at_period_end  INTEGER DEFAULT 0,
    created_at            TEXT    DEFAULT (datetime('now')),
    updated_at            TEXT    DEFAULT (datetime('now'))
  );

  -- Invoices
  CREATE TABLE IF NOT EXISTS invoices (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id       INTEGER NOT NULL REFERENCES clients(id),
    stripe_invoice_id TEXT,
    amount          REAL    NOT NULL,
    status          TEXT    DEFAULT 'pending', -- pending, paid, failed
    description     TEXT,
    due_date        TEXT,
    paid_at         TEXT,
    created_at      TEXT    DEFAULT (datetime('now'))
  );

  -- Audit log
  CREATE TABLE IF NOT EXISTS audit_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_type  TEXT    NOT NULL, -- admin, client
    actor_id    INTEGER NOT NULL,
    action      TEXT    NOT NULL,
    entity_type TEXT,
    entity_id   TEXT,
    details     TEXT,  -- JSON
    created_at  TEXT   DEFAULT (datetime('now'))
  );
`);

// ── Seed default admin if not exists ─────────────────────────────
const bcrypt = require('bcryptjs');
const adminEmail = process.env.ADMIN_EMAIL || 'admin@lppharma.com.br';
const adminPassword = process.env.ADMIN_PASSWORD || 'LPPharma@2025';
const existingAdmin = db.prepare('SELECT id FROM admins WHERE email = ?').get(adminEmail);

if (!existingAdmin) {
  const hash = bcrypt.hashSync(adminPassword, 10);
  db.prepare('INSERT INTO admins (name, email, password) VALUES (?, ?, ?)')
    .run('LPPharma Admin', adminEmail, hash);
  console.log(`✅ Admin criado: ${adminEmail} / ${adminPassword}`);
}

module.exports = db;
