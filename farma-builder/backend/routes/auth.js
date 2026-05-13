const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db/database');
const { signToken, authAdmin, authClient } = require('../middleware/auth');

const router = express.Router();

// ── Admin login ───────────────────────────────────────────────────
router.post('/admin/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email e senha são obrigatórios.' });

  const admin = db.prepare('SELECT * FROM admins WHERE email = ?').get(email);
  if (!admin || !bcrypt.compareSync(password, admin.password)) {
    return res.status(401).json({ error: 'Credenciais inválidas.' });
  }

  const token = signToken({ id: admin.id, email: admin.email, name: admin.name, role: 'admin' });
  res.json({ token, admin: { id: admin.id, name: admin.name, email: admin.email } });
});

// ── Client login ──────────────────────────────────────────────────
router.post('/client/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email e senha são obrigatórios.' });

  const client = db.prepare('SELECT * FROM clients WHERE email = ?').get(email);
  if (!client || !bcrypt.compareSync(password, client.password)) {
    return res.status(401).json({ error: 'Credenciais inválidas.' });
  }
  if (client.status === 'suspended') {
    return res.status(403).json({ error: 'Conta suspensa. Entre em contato com o suporte.' });
  }

  const token = signToken({ id: client.id, email: client.email, name: client.name, role: 'client' });
  res.json({ token, client: { id: client.id, name: client.name, email: client.email, status: client.status } });
});

// ── Get current admin ─────────────────────────────────────────────
router.get('/admin/me', authAdmin, (req, res) => {
  const admin = db.prepare('SELECT id, name, email, created_at FROM admins WHERE id = ?').get(req.admin.id);
  res.json(admin);
});

// ── Get current client ────────────────────────────────────────────
router.get('/client/me', authClient, (req, res) => {
  const client = db.prepare('SELECT id, name, email, phone, cnpj, status, plan, plan_price, created_at FROM clients WHERE id = ?').get(req.client.id);
  res.json(client);
});

// ── Change password (client) ──────────────────────────────────────
router.post('/client/change-password', authClient, (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Campos obrigatórios.' });
  if (newPassword.length < 8) return res.status(400).json({ error: 'Senha deve ter pelo menos 8 caracteres.' });

  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.client.id);
  if (!bcrypt.compareSync(currentPassword, client.password)) {
    return res.status(401).json({ error: 'Senha atual incorreta.' });
  }

  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare('UPDATE clients SET password = ?, updated_at = datetime("now") WHERE id = ?').run(hash, req.client.id);
  res.json({ success: true });
});

module.exports = router;
