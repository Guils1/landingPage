const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db/database');
const { authAdmin, authClient } = require('../middleware/auth');

const router = express.Router();

// ── List all clients (admin) ──────────────────────────────────────
router.get('/', authAdmin, (req, res) => {
  const clients = db.prepare(`
    SELECT c.id, c.name, c.email, c.phone, c.cnpj, c.status, c.plan, c.plan_price, c.created_at,
           COUNT(s.id) as sites_count,
           GROUP_CONCAT(s.custom_domain) as domains
    FROM clients c
    LEFT JOIN sites s ON s.client_id = c.id
    GROUP BY c.id
    ORDER BY c.created_at DESC
  `).all();
  res.json(clients);
});

// ── Get single client (admin) ─────────────────────────────────────
router.get('/:id', authAdmin, (req, res) => {
  const client = db.prepare('SELECT id, name, email, phone, cnpj, razao_social, status, plan, plan_price, created_at FROM clients WHERE id = ?').get(req.params.id);
  if (!client) return res.status(404).json({ error: 'Cliente não encontrado.' });

  const sites = db.prepare('SELECT * FROM sites WHERE client_id = ?').all(req.params.id);
  const domains = db.prepare('SELECT * FROM domains WHERE client_id = ?').all(req.params.id);
  const subscription = db.prepare('SELECT * FROM subscriptions WHERE client_id = ? ORDER BY created_at DESC LIMIT 1').get(req.params.id);
  const invoices = db.prepare('SELECT * FROM invoices WHERE client_id = ? ORDER BY created_at DESC LIMIT 10').all(req.params.id);

  res.json({ ...client, sites, domains, subscription, invoices });
});

// ── Create client (admin) ─────────────────────────────────────────
router.post('/', authAdmin, (req, res) => {
  const { name, email, password, phone, cnpj, razao_social, plan, plan_price } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'Nome, email e senha são obrigatórios.' });

  const existing = db.prepare('SELECT id FROM clients WHERE email = ?').get(email);
  if (existing) return res.status(409).json({ error: 'Email já cadastrado.' });

  const hash = bcrypt.hashSync(password, 10);
  const result = db.prepare(`
    INSERT INTO clients (name, email, password, phone, cnpj, razao_social, plan, plan_price)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(name, email, hash, phone || null, cnpj || null, razao_social || null, plan || 'monthly', plan_price || 99.90);

  db.prepare('INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?, ?)')
    .run('admin', req.admin.id, 'create_client', 'client', result.lastInsertRowid, JSON.stringify({ name, email }));

  res.status(201).json({ id: result.lastInsertRowid, name, email });
});

// ── Update client (admin) ─────────────────────────────────────────
router.put('/:id', authAdmin, (req, res) => {
  const { name, email, phone, cnpj, razao_social, status, plan, plan_price } = req.body;
  const client = db.prepare('SELECT id FROM clients WHERE id = ?').get(req.params.id);
  if (!client) return res.status(404).json({ error: 'Cliente não encontrado.' });

  db.prepare(`
    UPDATE clients SET name=?, email=?, phone=?, cnpj=?, razao_social=?, status=?, plan=?, plan_price=?, updated_at=datetime('now')
    WHERE id=?
  `).run(name, email, phone||null, cnpj||null, razao_social||null, status||'active', plan||'monthly', plan_price||99.90, req.params.id);

  db.prepare('INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id) VALUES (?, ?, ?, ?, ?)')
    .run('admin', req.admin.id, 'update_client', 'client', req.params.id);

  res.json({ success: true });
});

// ── Reset client password (admin) ─────────────────────────────────
router.post('/:id/reset-password', authAdmin, (req, res) => {
  const { newPassword } = req.body;
  if (!newPassword || newPassword.length < 8) return res.status(400).json({ error: 'Senha deve ter pelo menos 8 caracteres.' });

  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare("UPDATE clients SET password=?, updated_at=datetime('now') WHERE id=?").run(hash, req.params.id);
  res.json({ success: true });
});

// ── Suspend / reactivate client (admin) ──────────────────────────
router.post('/:id/suspend', authAdmin, (req, res) => {
  db.prepare("UPDATE clients SET status='suspended', updated_at=datetime('now') WHERE id=?").run(req.params.id);
  res.json({ success: true });
});

router.post('/:id/reactivate', authAdmin, (req, res) => {
  db.prepare("UPDATE clients SET status='active', updated_at=datetime('now') WHERE id=?").run(req.params.id);
  res.json({ success: true });
});

// ── Client: get own dashboard data ───────────────────────────────
router.get('/me/dashboard', authClient, (req, res) => {
  const client = db.prepare('SELECT id, name, email, phone, status, plan, plan_price, created_at FROM clients WHERE id = ?').get(req.client.id);
  const sites = db.prepare('SELECT id, netlify_url, custom_domain, domain_status, status, created_at FROM sites WHERE client_id = ?').all(req.client.id);
  const domains = db.prepare('SELECT id, domain, status, registered_at, expires_at, auto_renew FROM domains WHERE client_id = ?').all(req.client.id);
  const subscription = db.prepare('SELECT status, current_period_end, cancel_at_period_end FROM subscriptions WHERE client_id = ? ORDER BY created_at DESC LIMIT 1').get(req.client.id);
  const invoices = db.prepare('SELECT amount, status, description, due_date, paid_at, created_at FROM invoices WHERE client_id = ? ORDER BY created_at DESC LIMIT 5').all(req.client.id);

  res.json({ client, sites, domains, subscription, invoices });
});

module.exports = router;
