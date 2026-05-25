const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const cron = require('node-cron');
const axios = require('axios');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Initialize SQLite database
const db = new sqlite3.Database('./shopify_leads.db');

// Database wrappers for async/await
const dbQuery = (query, params = []) => {
  return new Promise((resolve, reject) => {
    db.all(query, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
};

 
const dbRun = (query, params = []) => {
  return new Promise((resolve, reject) => {
    db.run(query, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
};

async function initDb() {
  await dbRun(`
    CREATE TABLE IF NOT EXISTS stores (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_url TEXT UNIQUE,
      access_token TEXT,
      last_fetched_at TEXT,
      created_at TEXT
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_id INTEGER,
      shopify_id TEXT UNIQUE,
      type TEXT, -- 'order' or 'abandoned_cart'
      name TEXT,
      email TEXT,
      phone TEXT,
      shopify_created_at TEXT,
      created_at TEXT,
      raw_data TEXT, -- full JSON from Shopify
      visible_at TEXT, -- NULL means visible immediately, otherwise show after this time
      FOREIGN KEY(store_id) REFERENCES stores(id)
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `);

  // Add columns if upgrading from older version
  await dbRun(`ALTER TABLE leads ADD COLUMN raw_data TEXT`).catch(() => {});
  await dbRun(`ALTER TABLE leads ADD COLUMN visible_at TEXT`).catch(() => {});
}

// Utility to extract contact info with fallback fields
function extractContactInfo(item) {
  const customer = item.customer || {};
  const billing = item.billing_address || {};
  const shipping = item.shipping_address || {};

  // Check all potential locations for a phone number
  const phoneCandidates = [
    item.phone,
    customer.phone,
    billing.phone,
    shipping.phone
  ].map(p => p ? String(p).trim() : null).filter(Boolean);

  const phone = phoneCandidates.length > 0 ? phoneCandidates[0] : null;
  const email = item.email || customer.email || null;

  // Extract name
  let firstName = customer.first_name || billing.first_name || shipping.first_name || '';
  let lastName = customer.last_name || billing.last_name || shipping.last_name || '';
  let name = `${firstName} ${lastName}`.trim();
  if (!name && email) {
    name = email.split('@')[0];
  }
  if (!name) {
    name = "Shopify Customer";
  }

  return { name, email, phone };
}

// Core Syncing function
async function syncStore(store) {
  const { id: storeId, shop_url, access_token, last_fetched_at } = store;
  console.log(`[Sync] Starting sync for ${shop_url}...`);

  // Default to the last 24 hours if the store was just added
  let sinceTime = last_fetched_at;
  if (!sinceTime) {
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    sinceTime = oneDayAgo.toISOString();
  }

  const nowStr = new Date().toISOString();

  // 1. Sync Orders
  try {
    const ordersUrl = `https://${shop_url}/admin/api/2025-01/orders.json?created_at_min=${sinceTime}&status=any&limit=250`;
    const response = await axios.get(ordersUrl, {
      headers: { 'X-Shopify-Access-Token': access_token }
    });
    const orders = response.data.orders || [];
    let savedOrders = 0;

    for (const order of orders) {
      const contact = extractContactInfo(order);
      if (contact.phone) {
        const res = await dbRun(`
          INSERT OR IGNORE INTO leads (store_id, shopify_id, type, name, email, phone, shopify_created_at, created_at, raw_data)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [storeId, `order_${order.id}`, 'order', contact.name, contact.email, contact.phone, order.created_at, nowStr, JSON.stringify(order)]);
        if (res.changes > 0) savedOrders++;
      }
    }
    console.log(`[Sync] ${shop_url}: Imported ${savedOrders} new order leads.`);
  } catch (error) {
    console.error(`[Sync Error] Failed to fetch orders for ${shop_url}:`, error.response?.data || error.message);
  }

  // 2. Sync Abandoned Checkouts
  try {
    const checkoutsUrl = `https://${shop_url}/admin/api/2025-01/checkouts.json?created_at_min=${sinceTime}&limit=250`;
    const response = await axios.get(checkoutsUrl, {
      headers: { 'X-Shopify-Access-Token': access_token }
    });
    const checkouts = response.data.checkouts || [];
    let savedCheckouts = 0;

    for (const checkout of checkouts) {
      const contact = extractContactInfo(checkout);
      if (contact.phone) {
        const res = await dbRun(`
          INSERT OR IGNORE INTO leads (store_id, shopify_id, type, name, email, phone, shopify_created_at, created_at, raw_data)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [storeId, `checkout_${checkout.id}`, 'abandoned_cart', contact.name, contact.email, contact.phone, checkout.created_at, nowStr, JSON.stringify(checkout)]);
        if (res.changes > 0) savedCheckouts++;
      }
    }
    console.log(`[Sync] ${shop_url}: Imported ${savedCheckouts} new abandoned cart leads.`);
  } catch (error) {
    console.error(`[Sync Error] Failed to fetch checkouts for ${shop_url}:`, error.response?.data || error.message);
  }

  // Update last sync time
  await dbRun(`UPDATE stores SET last_fetched_at = ? WHERE id = ?`, [nowStr, storeId]);
}

// Dispatch up to 5 orders + 5 abandoned carts in one bulk POST, then delete them
async function dispatchLeads() {
  const WEBHOOK_URL = 'https://52.66.99.71.nip.io/api/webhook/shopify';
  const now = new Date().toISOString();

  const orders = await dbQuery(`
    SELECT l.*, s.shop_url FROM leads l
    JOIN stores s ON l.store_id = s.id
    WHERE l.type = 'order' AND (l.visible_at IS NULL OR l.visible_at <= ?)
    ORDER BY l.shopify_created_at ASC LIMIT 5
  `, [now]);

  const abandoned = await dbQuery(`
    SELECT l.*, s.shop_url FROM leads l
    JOIN stores s ON l.store_id = s.id
    WHERE l.type = 'abandoned_cart' AND (l.visible_at IS NULL OR l.visible_at <= ?)
    ORDER BY l.shopify_created_at ASC LIMIT 5
  `, [now]);

  if (orders.length === 0 && abandoned.length === 0) {
    console.log('[Dispatch] No leads to dispatch.');
    return;
  }

  const parseRaw = (lead) => ({ ...lead, raw_data: lead.raw_data ? JSON.parse(lead.raw_data) : null });

  const payload = {
    dispatched_at: now,
    orders: orders.map(parseRaw),
    abandoned_carts: abandoned.map(parseRaw)
  };

  try {
    await axios.post(WEBHOOK_URL, payload, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 10000
    });

    // Delete only after successful send
    const allIds = [...orders, ...abandoned].map(l => l.id);
    await dbRun(`DELETE FROM leads WHERE id IN (${allIds.join(',')})`);
    console.log(`[Dispatch] Sent ${orders.length} orders + ${abandoned.length} abandoned carts → deleted from DB.`);
  } catch (err) {
    console.error('[Dispatch] Failed to send to webhook:', err.message);
    // Keep leads in DB, will retry next cycle
  }
}

// Global Sync Trigger
let isSyncing = false;
async function syncAllStores() {
  if (isSyncing) {
    console.log('[Sync] Sync already in progress, skipping scheduler trigger.');
    return;
  }
  isSyncing = true;
  try {
    const stores = await dbQuery('SELECT * FROM stores');
    for (const store of stores) {
      await syncStore(store);
    }
  } catch (err) {
    console.error('[Sync] Error during scheduled sync:', err);
  } finally {
    isSyncing = false;
  }
}

// REST API Endpoints
app.get('/api/stores', async (req, res) => {
  try {
    const stores = await dbQuery(`
      SELECT s.*, (SELECT COUNT(*) FROM leads WHERE store_id = s.id) as lead_count 
      FROM stores s
    `);
    res.json(stores);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/stores', async (req, res) => {
  let { shop_url, access_token } = req.body;
  if (!shop_url || !access_token) {
    return res.status(400).json({ error: 'Shop URL and Access Token are required.' });
  }

  // Sanitize the URL input
  shop_url = shop_url.trim().replace(/^https?:\/\//, '').replace(/\/$/, '');

  try {
    const result = await dbRun(
      'INSERT INTO stores (shop_url, access_token, created_at) VALUES (?, ?, ?)',
      [shop_url, access_token, new Date().toISOString()]
    );
    
    // Perform an initial sync in the background for this store immediately
    const newStore = { id: result.lastID, shop_url, access_token, last_fetched_at: null };
    syncStore(newStore).catch(err => console.error('[Sync] Initial sync error:', err));

    res.json({ success: true, storeId: result.lastID });
  } catch (err) {
    if (err.message.includes('UNIQUE constraint failed')) {
      return res.status(400).json({ error: 'This Shopify store is already added.' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/stores/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await dbRun('DELETE FROM leads WHERE store_id = ?', [id]);
    await dbRun('DELETE FROM stores WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/leads', async (req, res) => {
  const { storeId, type, search } = req.query;
  let query = `
    SELECT l.*, s.shop_url 
    FROM leads l 
    JOIN stores s ON l.store_id = s.id 
    WHERE (l.visible_at IS NULL OR l.visible_at <= ?)
  `;
  const params = [new Date().toISOString()];

  if (storeId) {
    query += ` AND l.store_id = ?`;
    params.push(storeId);
  }
  if (type) {
    query += ` AND l.type = ?`;
    params.push(type);
  }
  if (search) {
    query += ` AND (l.name LIKE ? OR l.email LIKE ? OR l.phone LIKE ?)`;
    const val = `%${search}%`;
    params.push(val, val, val);
  }

  query += ` ORDER BY l.shopify_created_at ASC`;

  try {
    const leads = await dbQuery(query, params);
    res.json(leads);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


app.post('/api/leads/pop/order', async (req, res) => {
  const { shop_url } = req.body;
  if (!shop_url) return res.status(400).json({ error: 'shop_url is required.' });

  const cleanUrl = shop_url.trim().replace(/^https?:\/\//, '').replace(/\/$/, '');
  try {
    const rows = await dbQuery(`
      SELECT l.*, s.shop_url FROM leads l
      JOIN stores s ON l.store_id = s.id
      WHERE l.type = 'order'
        AND s.shop_url = ?
        AND (l.visible_at IS NULL OR l.visible_at <= ?)
      ORDER BY l.shopify_created_at ASC
      LIMIT 1
    `, [cleanUrl, new Date().toISOString()]);

    if (rows.length === 0) return res.status(404).json({ message: 'No new order found.' });
    const lead = rows[0];
    await dbRun('DELETE FROM leads WHERE id = ?', [lead.id]);
    lead.raw_data = lead.raw_data ? JSON.parse(lead.raw_data) : null;
    res.json(lead);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/leads/pop/abandoned_cart', async (req, res) => {
  const { shop_url } = req.body;
  if (!shop_url) return res.status(400).json({ error: 'shop_url is required.' });

  const cleanUrl = shop_url.trim().replace(/^https?:\/\//, '').replace(/\/$/, '');
  try {
    const rows = await dbQuery(`
      SELECT l.*, s.shop_url FROM leads l
      JOIN stores s ON l.store_id = s.id
      WHERE l.type = 'abandoned_cart'
        AND s.shop_url = ?
        AND (l.visible_at IS NULL OR l.visible_at <= ?)
      ORDER BY l.shopify_created_at ASC
      LIMIT 1
    `, [cleanUrl, new Date().toISOString()]);

    if (rows.length === 0) return res.status(404).json({ message: 'No new abandoned cart found.' });
    const lead = rows[0];
    await dbRun('DELETE FROM leads WHERE id = ?', [lead.id]);
    lead.raw_data = lead.raw_data ? JSON.parse(lead.raw_data) : null;
    res.json(lead);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Shared helper for manual lead insertion with 12-hour delay
async function insertManualLead(type, body, res) {
  let { shop_url, name, phone, email } = body;
  if (!shop_url || !phone) {
    return res.status(400).json({ error: 'shop_url and phone are required.' });
  }

  const cleanUrl = shop_url.trim().replace(/^https?:\/\//, '').replace(/\/$/, '');
  try {
    const stores = await dbQuery('SELECT * FROM stores WHERE shop_url = ?', [cleanUrl]);
    if (stores.length === 0) return res.status(404).json({ error: `Store "${cleanUrl}" not found. Add it first.` });

    const store = stores[0];
    const nowStr = new Date().toISOString();
    const visibleAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
    const shopifyId = `manual_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    await dbRun(`
      INSERT INTO leads (store_id, shopify_id, type, name, email, phone, shopify_created_at, created_at, raw_data, visible_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [store.id, shopifyId, type, name || 'Manual Entry', email || null, phone, nowStr, nowStr, JSON.stringify(body), visibleAt]);

    res.json({ success: true, message: `Lead saved as "${type}". It will appear in the list after 12 hours.`, visible_at: visibleAt });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// POST /api/leads/manual/order — manually add an order lead (visible after 12 hours)
app.post('/api/leads/manual/order', (req, res) => insertManualLead('order', req.body, res));

// POST /api/leads/manual/abandoned_cart — manually add an abandoned cart lead (visible after 12 hours)
app.post('/api/leads/manual/abandoned_cart', (req, res) => insertManualLead('abandoned_cart', req.body, res));

app.post('/api/sync-all', async (req, res) => {
  try {
    await syncAllStores();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Run backgrounds cron jobs every 10 minutes
cron.schedule('*/10 * * * *', async () => {
  console.log('[Scheduler] Triggering automatic 10-minute sync + dispatch...');
  await syncAllStores();
  await dispatchLeads();
});

// Initialize database and start the server
initDb().then(() => {
  app.listen(PORT, () => {
    console.log(`[Server] Live at http://localhost:${PORT}`);
    // Run an initial sync cycle for all stores at startup
    syncAllStores().catch(err => console.error('[Sync] Failed starting sync:', err));
  });
});