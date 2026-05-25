# Shopify Lead Harvester

Automatically collects customers with phone numbers from multiple Shopify stores (orders + abandoned carts) every 10 minutes.

---

## Setup & Run

### Local
```bash
npm install
npm start
```
Open `http://localhost:3000`

### EC2 (Ubuntu)
```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
git clone <your-repo> && cd shopify-leads
npm install
sudo npm install -g pm2
pm2 start server.js --name shopify-leads
pm2 startup && pm2 save
```
Open `http://your-ec2-ip:3000`

---

## Shopify Token Permissions Required
When creating your Shopify Admin API token, enable:
- `read_orders`
- `read_checkouts`

---

## API Endpoints

### Stores

#### GET /api/stores
Returns all added stores with lead count.

**Response**
```json
[
  {
    "id": 1,
    "shop_url": "mystore.myshopify.com",
    "last_fetched_at": "2026-05-25T10:00:00.000Z",
    "created_at": "2026-05-25T08:00:00.000Z",
    "lead_count": 42
  }
]
```

---

#### POST /api/stores
Add a new Shopify store. Triggers an immediate sync on add.

**Request**
```json
{
  "shop_url": "mystore.myshopify.com",
  "access_token": "shpat_xxxxxxxxxxxxxxxxxxxxxxxx"
}
```

**Response**
```json
{ "success": true, "storeId": 1 }
```

---

#### DELETE /api/stores/:id
Delete a store and all its leads.

```
DELETE /api/stores/1
```

**Response**
```json
{ "success": true }
```

---

### Leads

#### GET /api/leads
Get all visible leads (manual leads within 12-hour delay are hidden).

**Query Params (all optional)**

| Param | Description |
|-------|-------------|
| `storeId` | Filter by store ID |
| `type` | `order` or `abandoned_cart` |
| `search` | Search by name, phone, or email |

**Examples**
```
GET /api/leads
GET /api/leads?type=order
GET /api/leads?storeId=1&type=abandoned_cart
GET /api/leads?search=rahul
```

**Response**
```json
[
  {
    "id": 5,
    "store_id": 1,
    "shopify_id": "order_123456789",
    "type": "order",
    "name": "Rahul Sharma",
    "email": "rahul@example.com",
    "phone": "+919876543210",
    "shopify_created_at": "2026-05-25T08:30:00.000Z",
    "created_at": "2026-05-25T08:35:00.000Z",
    "shop_url": "mystore.myshopify.com",
    "raw_data": { ...full shopify object... }
  }
]
```

---

#### POST /api/leads/pop/order
Returns the oldest order lead for a specific store and removes it from the list.

**Request**
```json
{ "shop_url": "mystore.myshopify.com" }
```

**Response (lead found)**
```json
{
  "id": 5,
  "type": "order",
  "name": "Rahul Sharma",
  "phone": "+919876543210",
  "email": "rahul@example.com",
  "shopify_created_at": "2026-05-25T08:30:00.000Z",
  "shop_url": "mystore.myshopify.com",
  "raw_data": { ...full shopify object... }
}
```

**Response (empty)**
```json
{ "message": "No new order found." }
```

---

#### POST /api/leads/pop/abandoned_cart
Returns the oldest abandoned cart lead for a specific store and removes it from the list.

**Request**
```json
{ "shop_url": "mystore.myshopify.com" }
```

**Response (lead found)**
```json
{
  "id": 8,
  "type": "abandoned_cart",
  "name": "Priya Patel",
  "phone": "+919812345678",
  "email": "priya@example.com",
  "shopify_created_at": "2026-05-25T09:00:00.000Z",
  "shop_url": "mystore.myshopify.com",
  "raw_data": { ...full shopify object... }
}
```

**Response (empty)**
```json
{ "message": "No new abandoned cart found." }
```

---

#### POST /api/leads/manual/order
Manually add an order lead. It will be hidden for 12 hours before appearing in the list or pop endpoints.

**Request**
```json
{
  "shop_url": "mystore.myshopify.com",
  "phone": "+919876543210",
  "name": "Rahul Sharma",
  "email": "rahul@example.com",
  "address": "123 MG Road, Mumbai",
  "note": "any extra field you want stored"
}
```

**Response**
```json
{
  "success": true,
  "message": "Lead saved as \"order\". It will appear in the list after 12 hours.",
  "visible_at": "2026-05-25T22:00:00.000Z"
}
```

---

#### POST /api/leads/manual/abandoned_cart
Manually add an abandoned cart lead. Hidden for 12 hours before appearing.

**Request**
```json
{
  "shop_url": "mystore.myshopify.com",
  "phone": "+919812345678",
  "name": "Priya Patel",
  "email": "priya@example.com",
  "cart_items": "Red Shoes x1, Blue Bag x2"
}
```

**Response**
```json
{
  "success": true,
  "message": "Lead saved as \"abandoned_cart\". It will appear in the list after 12 hours.",
  "visible_at": "2026-05-25T22:00:00.000Z"
}
```

---

#### POST /api/sync-all
Manually trigger a sync for all stores immediately.

**Response**
```json
{ "success": true }
```

---

## How It Works

- Syncs every 10 minutes automatically via cron
- Only stores customers who have a phone number
- Each store has its own independent lead queue
- `pop` endpoints return oldest first (FIFO), newest always added at bottom
- Manual leads have a 12-hour delay before they appear anywhere
- All raw Shopify data is stored in `raw_data` field (full JSON)
- Database: SQLite file at `./shopify_leads.db`
