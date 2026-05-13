const express = require('express');
const db = require('../db/database');
const { authAdmin, authClient } = require('../middleware/auth');

const router = express.Router();

let stripe;
try {
  stripe = require('stripe')(process.env.STRIPE_SECRET_KEY || '');
} catch { stripe = null; }

const PLANS = {
  monthly: { price_id: process.env.STRIPE_PRICE_MONTHLY || '', amount: 99.90, label: 'Mensal' },
  annual:  { price_id: process.env.STRIPE_PRICE_ANNUAL  || '', amount: 990.00, label: 'Anual' },
};

// ── Create Stripe checkout for client ─────────────────────────────
router.post('/checkout', authAdmin, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Stripe não configurado. Adicione STRIPE_SECRET_KEY no .env.' });

  const { clientId, plan = 'monthly' } = req.body;
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
  if (!client) return res.status(404).json({ error: 'Cliente não encontrado.' });

  const planInfo = PLANS[plan];
  if (!planInfo.price_id) return res.status(400).json({ error: `Configure STRIPE_PRICE_${plan.toUpperCase()} no .env.` });

  try {
    // Create or get Stripe customer
    let customerId = db.prepare('SELECT stripe_customer_id FROM subscriptions WHERE client_id = ? LIMIT 1').get(clientId)?.stripe_customer_id;

    if (!customerId) {
      const customer = await stripe.customers.create({ email: client.email, name: client.name, metadata: { client_id: clientId } });
      customerId = customer.id;
    }

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      payment_method_types: ['card'],
      line_items: [{ price: planInfo.price_id, quantity: 1 }],
      mode: 'subscription',
      success_url: `${process.env.APP_URL || 'http://localhost:3000'}/admin?payment=success&client=${clientId}`,
      cancel_url:  `${process.env.APP_URL || 'http://localhost:3000'}/admin?payment=cancelled`,
      metadata: { client_id: clientId, plan }
    });

    res.json({ checkout_url: session.url, session_id: session.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Stripe webhook ────────────────────────────────────────────────
router.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe) return res.status(503).send('Stripe not configured');

  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || '';

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  const data = event.data.object;

  switch (event.type) {
    case 'checkout.session.completed': {
      const clientId = data.metadata?.client_id;
      const plan = data.metadata?.plan || 'monthly';
      if (!clientId) break;

      const sub = await stripe.subscriptions.retrieve(data.subscription);
      const periodEnd = new Date(sub.current_period_end * 1000).toISOString();
      const periodStart = new Date(sub.current_period_start * 1000).toISOString();

      db.prepare(`
        INSERT OR REPLACE INTO subscriptions (client_id, stripe_customer_id, stripe_subscription_id, stripe_price_id, status, current_period_start, current_period_end)
        VALUES (?, ?, ?, ?, 'active', ?, ?)
      `).run(clientId, data.customer, data.subscription, sub.items.data[0]?.price?.id, periodStart, periodEnd);

      db.prepare("UPDATE clients SET status='active', plan=?, updated_at=datetime('now') WHERE id=?").run(plan, clientId);
      break;
    }

    case 'invoice.paid': {
      const sub = db.prepare('SELECT client_id FROM subscriptions WHERE stripe_subscription_id = ?').get(data.subscription);
      if (!sub) break;

      db.prepare(`
        INSERT INTO invoices (client_id, stripe_invoice_id, amount, status, description, paid_at)
        VALUES (?, ?, ?, 'paid', 'Mensalidade LPPharma', datetime('now'))
      `).run(sub.client_id, data.id, data.amount_paid / 100);

      const subscription = await stripe.subscriptions.retrieve(data.subscription);
      const periodEnd = new Date(subscription.current_period_end * 1000).toISOString();
      db.prepare("UPDATE subscriptions SET status='active', current_period_end=?, updated_at=datetime('now') WHERE stripe_subscription_id=?")
        .run(periodEnd, data.subscription);
      break;
    }

    case 'invoice.payment_failed': {
      const sub = db.prepare('SELECT client_id FROM subscriptions WHERE stripe_subscription_id = ?').get(data.subscription);
      if (!sub) break;

      db.prepare(`
        INSERT INTO invoices (client_id, stripe_invoice_id, amount, status, description)
        VALUES (?, ?, ?, 'failed', 'Mensalidade LPPharma - FALHOU')
      `).run(sub.client_id, data.id, data.amount_due / 100);

      db.prepare("UPDATE subscriptions SET status='past_due' WHERE stripe_subscription_id=?").run(data.subscription);
      break;
    }

    case 'customer.subscription.deleted': {
      const sub = db.prepare('SELECT client_id FROM subscriptions WHERE stripe_subscription_id = ?').get(data.id);
      if (!sub) break;
      db.prepare("UPDATE subscriptions SET status='cancelled' WHERE stripe_subscription_id=?").run(data.id);
      db.prepare("UPDATE clients SET status='suspended', updated_at=datetime('now') WHERE id=?").run(sub.client_id);
      break;
    }
  }

  res.json({ received: true });
});

// ── Cancel subscription (admin) ───────────────────────────────────
router.post('/cancel/:clientId', authAdmin, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Stripe não configurado.' });

  const sub = db.prepare('SELECT * FROM subscriptions WHERE client_id = ? AND status = "active" ORDER BY created_at DESC LIMIT 1').get(req.params.clientId);
  if (!sub?.stripe_subscription_id) return res.status(404).json({ error: 'Assinatura ativa não encontrada.' });

  try {
    await stripe.subscriptions.update(sub.stripe_subscription_id, { cancel_at_period_end: true });
    db.prepare("UPDATE subscriptions SET cancel_at_period_end=1 WHERE id=?").run(sub.id);
    res.json({ success: true, message: 'Assinatura será cancelada ao final do período.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Get subscription status ───────────────────────────────────────
router.get('/status/:clientId', authAdmin, (req, res) => {
  const sub = db.prepare('SELECT * FROM subscriptions WHERE client_id = ? ORDER BY created_at DESC LIMIT 1').get(req.params.clientId);
  const invoices = db.prepare('SELECT * FROM invoices WHERE client_id = ? ORDER BY created_at DESC LIMIT 10').all(req.params.clientId);
  res.json({ subscription: sub, invoices });
});

module.exports = router;
