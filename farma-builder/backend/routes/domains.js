const express = require('express');
const axios = require('axios');
const db = require('../db/database');
const { authAdmin, authClient } = require('../middleware/auth');

const router = express.Router();

const CF_TOKEN   = process.env.CF_TOKEN   || '';
const CF_ACCOUNT = process.env.CF_ACCOUNT || '';
const CF_HEADERS = () => ({ Authorization: `Bearer ${CF_TOKEN}`, 'Content-Type': 'application/json' });

// Supported TLDs with prices (cost + markup)
const SUPPORTED_TLDS = {
  'com':   { cost: 9.15,  price: 49.90,  label: '.com' },
  'shop':  { cost: 3.98,  price: 39.90,  label: '.shop' },
  'online':{ cost: 2.99,  price: 29.90,  label: '.online' },
  'store': { cost: 5.99,  price: 44.90,  label: '.store' },
  'site':  { cost: 2.99,  price: 29.90,  label: '.site' },
  'digital':{ cost: 3.98, price: 34.90,  label: '.digital' },
  'health':{ cost: 9.99,  price: 59.90,  label: '.health' },
};

// ── List supported TLDs ───────────────────────────────────────────
router.get('/tlds', (req, res) => {
  const tlds = Object.entries(SUPPORTED_TLDS).map(([tld, info]) => ({
    tld: '.' + tld,
    price: info.price,
    label: info.label
  }));
  res.json(tlds);
});

// ── Check domain availability ─────────────────────────────────────
router.get('/check/:domain', async (req, res) => {
  const domain = req.params.domain.toLowerCase().trim();
  const parts = domain.split('.');
  if (parts.length < 2) return res.status(400).json({ error: 'Domínio inválido.' });

  const tld = parts.slice(1).join('.');
  if (!SUPPORTED_TLDS[tld] && !SUPPORTED_TLDS[parts[parts.length - 1]]) {
    return res.status(400).json({ error: `TLD .${tld} não suportado.` });
  }

  // Check if already in our DB
  const existing = db.prepare('SELECT id, status FROM domains WHERE domain = ?').get(domain);
  if (existing) return res.json({ available: false, reason: 'already_registered' });

  try {
    // Check via Cloudflare Registrar
    const r = await axios.get(
      `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/registrar/domains/${domain}`,
      { headers: CF_HEADERS() }
    ).catch(() => null);

    if (r?.data?.result) {
      return res.json({ available: false, reason: 'registered_elsewhere' });
    }

    // Check via Cloudflare availability API
    const avail = await axios.post(
      `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/registrar/domains/search_available`,
      { query: domain },
      { headers: CF_HEADERS() }
    );

    const result = avail.data.result?.find(d => d.name === domain);
    const tldKey = parts[parts.length - 1];
    const tldInfo = SUPPORTED_TLDS[tld] || SUPPORTED_TLDS[tldKey];

    res.json({
      available: result?.available ?? true,
      domain,
      price: tldInfo?.price || 49.90,
      tld: '.' + tld
    });
  } catch (err) {
    // Fallback — assume available if API fails
    const tldKey = parts[parts.length - 1];
    const tldInfo = SUPPORTED_TLDS[tld] || SUPPORTED_TLDS[tldKey];
    res.json({ available: true, domain, price: tldInfo?.price || 49.90, tld: '.' + tld, note: 'availability_not_verified' });
  }
});

// ── Register domain (admin) ───────────────────────────────────────
router.post('/register', authAdmin, async (req, res) => {
  const { clientId, domain, years = 1 } = req.body;
  if (!clientId || !domain) return res.status(400).json({ error: 'clientId e domain são obrigatórios.' });

  const client = db.prepare('SELECT id FROM clients WHERE id = ?').get(clientId);
  if (!client) return res.status(404).json({ error: 'Cliente não encontrado.' });

  const parts = domain.toLowerCase().split('.');
  const tld = parts.slice(1).join('.');
  const tldKey = parts[parts.length - 1];
  const tldInfo = SUPPORTED_TLDS[tld] || SUPPORTED_TLDS[tldKey];
  if (!tldInfo) return res.status(400).json({ error: `TLD não suportado.` });

  const existing = db.prepare('SELECT id FROM domains WHERE domain = ?').get(domain);
  if (existing) return res.status(409).json({ error: 'Domínio já registrado.' });

  try {
    // Register via Cloudflare Registrar
    const regRes = await axios.post(
      `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/registrar/domains`,
      {
        name: domain,
        years,
        type: 'new',
        privacy_protection: false
      },
      { headers: CF_HEADERS() }
    );

    const regData = regRes.data.result;
    const expiresAt = new Date();
    expiresAt.setFullYear(expiresAt.getFullYear() + years);

    const result = db.prepare(`
      INSERT INTO domains (client_id, domain, tld, registrar, status, registered_at, expires_at, price_paid)
      VALUES (?, ?, ?, 'cloudflare', 'active', datetime('now'), ?, ?)
    `).run(clientId, domain, '.' + tld, expiresAt.toISOString(), tldInfo.price * years);

    db.prepare('INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?, ?)')
      .run('admin', req.admin.id, 'register_domain', 'domain', result.lastInsertRowid, JSON.stringify({ domain, clientId }));

    res.json({ success: true, domain, expires_at: expiresAt.toISOString(), domain_id: result.lastInsertRowid });
  } catch (err) {
    const msg = err.response?.data?.errors?.[0]?.message || err.message;
    res.status(500).json({ error: 'Erro ao registrar domínio: ' + msg });
  }
});

// ── List client domains (admin or client) ─────────────────────────
router.get('/client/:clientId', authAdmin, (req, res) => {
  const domains = db.prepare('SELECT * FROM domains WHERE client_id = ? ORDER BY created_at DESC').all(req.params.clientId);
  res.json(domains);
});

// ── Client: see own domains ───────────────────────────────────────
router.get('/mine', authClient, (req, res) => {
  const domains = db.prepare('SELECT id, domain, tld, status, registered_at, expires_at, auto_renew FROM domains WHERE client_id = ? ORDER BY created_at DESC').all(req.client.id);
  res.json(domains);
});

// ── Toggle auto-renew (client) ────────────────────────────────────
router.post('/:id/auto-renew', authClient, (req, res) => {
  const domain = db.prepare('SELECT * FROM domains WHERE id = ? AND client_id = ?').get(req.params.id, req.client.id);
  if (!domain) return res.status(404).json({ error: 'Domínio não encontrado.' });
  const newVal = domain.auto_renew ? 0 : 1;
  db.prepare('UPDATE domains SET auto_renew = ? WHERE id = ?').run(newVal, req.params.id);
  res.json({ auto_renew: !!newVal });
});

// ── Configure DNS for a domain (add to Cloudflare + set records) ──
router.post('/:id/configure-dns', authAdmin, async (req, res) => {
  const { netlifySubdomain } = req.body;
  const domain = db.prepare('SELECT * FROM domains WHERE id = ?').get(req.params.id);
  if (!domain) return res.status(404).json({ error: 'Domínio não encontrado.' });

  try {
    // Add zone to Cloudflare
    const zoneRes = await axios.post('https://api.cloudflare.com/client/v4/zones', {
      name: domain.domain,
      account: { id: CF_ACCOUNT },
      jump_start: false
    }, { headers: CF_HEADERS() }).catch(async () => {
      // Zone might already exist
      const existing = await axios.get('https://api.cloudflare.com/client/v4/zones', {
        headers: CF_HEADERS(), params: { name: domain.domain }
      });
      return { data: { result: existing.data.result?.[0] ? { id: existing.data.result[0].id, name_servers: existing.data.result[0].name_servers } : null } };
    });

    const zone = zoneRes.data.result;
    if (!zone) throw new Error('Não foi possível criar/encontrar zona no Cloudflare.');

    const cfZoneId = zone.id;
    const nameservers = zone.name_servers || [];

    // Add DNS records
    const cname = `${netlifySubdomain}.netlify.app`;
    const base = `https://api.cloudflare.com/client/v4/zones/${cfZoneId}/dns_records`;

    // Remove conflicting records
    const existingRecs = await axios.get(base, { headers: CF_HEADERS(), params: { per_page: 100 } });
    for (const rec of existingRecs.data.result || []) {
      if (['A', 'CNAME', 'AAAA'].includes(rec.type)) {
        await axios.delete(`${base}/${rec.id}`, { headers: CF_HEADERS() }).catch(() => {});
      }
    }

    await axios.post(base, { type: 'CNAME', name: 'www', content: cname, ttl: 1, proxied: false }, { headers: CF_HEADERS() });
    await axios.post(base, { type: 'A', name: '@', content: '75.2.60.5', ttl: 1, proxied: false }, { headers: CF_HEADERS() });
    await axios.post(base, { type: 'A', name: '@', content: '99.83.190.102', ttl: 1, proxied: false }, { headers: CF_HEADERS() });

    // Update domain in DB with zone_id
    db.prepare('UPDATE domains SET cf_zone_id = ?, status = ? WHERE id = ?').run(cfZoneId, 'active', domain.id);

    res.json({ success: true, nameservers, zone_id: cfZoneId, cname });
  } catch (err) {
    res.status(500).json({ error: err.response?.data?.errors?.[0]?.message || err.message });
  }
});

module.exports = router;
