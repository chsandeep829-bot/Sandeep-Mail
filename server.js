const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const required = ['JWT_SECRET', 'ADMIN_EMAIL', 'ADMIN_PASSWORD'];
for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}
if (process.env.JWT_SECRET.length < 32) {
  console.error('JWT_SECRET must contain at least 32 characters.');
  process.exit(1);
}

const app = express();
const port = Number(process.env.PORT || 3000);
const dbPath = process.env.DATABASE_PATH || path.join(__dirname, 'data', 'sandeep-mail.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS mail_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recipient TEXT NOT NULL,
    sender TEXT NOT NULL,
    subject TEXT NOT NULL,
    status TEXT NOT NULL,
    postal_message_id TEXT,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    last_used_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    revoked_at TEXT
  );
  CREATE TABLE IF NOT EXISTS templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    subject TEXT NOT NULL,
    html TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);
const mailLogColumns = db.prepare('PRAGMA table_info(mail_logs)').all().map(column => column.name);
if (!mailLogColumns.includes('delivery_status')) db.exec("ALTER TABLE mail_logs ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'pending'");
if (!mailLogColumns.includes('delivery_details')) db.exec('ALTER TABLE mail_logs ADD COLUMN delivery_details TEXT');
if (!mailLogColumns.includes('delivered_at')) db.exec('ALTER TABLE mail_logs ADD COLUMN delivered_at TEXT');
if (!mailLogColumns.includes('delivery_updated_at')) db.exec('ALTER TABLE mail_logs ADD COLUMN delivery_updated_at TEXT');
db.exec(`
  CREATE TABLE IF NOT EXISTS postal_webhook_events (
    event_hash TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    postal_message_id TEXT,
    received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

const adminEmail = process.env.ADMIN_EMAIL.trim().toLowerCase();
const adminHash = bcrypt.hashSync(process.env.ADMIN_PASSWORD, 12);
const tokenSecret = process.env.JWT_SECRET;
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: 'draft-7', legacyHeaders: false });
const apiSendLimiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false });
app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], connectSrc: ["'self'"], imgSrc: ["'self'", 'data:'] } } }));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  try {
    const payload = jwt.verify(token, tokenSecret);
    if (payload.email !== adminEmail) throw new Error('Invalid user');
    req.user = payload;
    next();
  } catch {
    res.status(401).json({ error: 'Authentication required.' });
  }
}
function cleanText(value, max = 500) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}
function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}
function apiKeyAuth(req, res, next) {
  const raw = req.headers['x-api-key'];
  if (typeof raw !== 'string' || !raw.startsWith('sm_live_')) {
    return res.status(401).json({ error: 'A valid X-API-Key header is required.' });
  }
  const digest = crypto.createHash('sha256').update(raw).digest('hex');
  const row = db.prepare('SELECT id, key_hash FROM api_keys WHERE prefix = ? AND revoked_at IS NULL').get(raw.slice(0, 24));
  if (!row) return res.status(401).json({ error: 'Invalid or revoked API key.' });
  const expected = Buffer.from(row.key_hash, 'hex');
  const actual = Buffer.from(digest, 'hex');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return res.status(401).json({ error: 'Invalid or revoked API key.' });
  }
  db.prepare('UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?').run(row.id);
  req.apiKeyId = row.id;
  next();
}
function postalUrl() {
  const base = (process.env.POSTAL_BASE_URL || '').replace(/\/+$/, '');
  if (!/^https:\/\//i.test(base)) throw new Error('Configure POSTAL_BASE_URL with your HTTPS Postal URL.');
  return base + '/api/v1/send/message';
}

app.get('/health', (_req, res) => res.json({ ok: true, service: 'Sandeep Mail', time: new Date().toISOString() }));
app.post('/api/auth/login', loginLimiter, async (req, res) => {
  const email = cleanText(req.body.email, 254).toLowerCase();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const emailOk = email === adminEmail;
  const passwordOk = await bcrypt.compare(password, adminHash);
  if (!emailOk || !passwordOk) return res.status(401).json({ error: 'Invalid email or password.' });
  const token = jwt.sign({ email: adminEmail }, tokenSecret, { expiresIn: '8h', issuer: 'sandeep-mail' });
  res.json({ token, user: { email: adminEmail }, expiresIn: 28800 });
});
app.get('/api/auth/me', auth, (req, res) => res.json({ user: { email: req.user.email } }));

app.get('/api/keys', auth, (_req, res) => {
  const keys = db.prepare('SELECT id, name, prefix, last_used_at, created_at FROM api_keys WHERE revoked_at IS NULL ORDER BY id DESC').all();
  res.json({ keys });
});
app.post('/api/keys', auth, (req, res) => {
  const name = cleanText(req.body.name, 80);
  if (!name) return res.status(400).json({ error: 'Enter a name for this API key.' });
  const secret = 'sm_live_' + crypto.randomBytes(32).toString('hex');
  const prefix = secret.slice(0, 24);
  const digest = crypto.createHash('sha256').update(secret).digest('hex');
  const result = db.prepare('INSERT INTO api_keys (name, prefix, key_hash) VALUES (?, ?, ?)').run(name, prefix, digest);
  res.status(201).json({ id: result.lastInsertRowid, name, prefix, apiKey: secret, warning: 'Copy this key now. It cannot be shown again.' });
});
app.delete('/api/keys/:id', auth, (req, res) => {
  const result = db.prepare('UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND revoked_at IS NULL').run(Number(req.params.id));
  if (!result.changes) return res.status(404).json({ error: 'Active API key not found.' });
  res.json({ ok: true });
});

app.get('/api/dashboard', auth, (_req, res) => {
  const total = db.prepare('SELECT COUNT(*) AS n FROM mail_logs').get().n;
  const sent = db.prepare("SELECT COUNT(*) AS n FROM mail_logs WHERE status = 'sent'").get().n;
  const failed = db.prepare("SELECT COUNT(*) AS n FROM mail_logs WHERE status = 'failed'").get().n;
  const delivered = db.prepare("SELECT COUNT(*) AS n FROM mail_logs WHERE delivery_status = 'delivered'").get().n;
  const bounced = db.prepare("SELECT COUNT(*) AS n FROM mail_logs WHERE delivery_status = 'bounced'").get().n;
  const recent = db.prepare('SELECT id, recipient, sender, subject, status, delivery_status, delivery_details, postal_message_id, error, created_at FROM mail_logs ORDER BY id DESC LIMIT 30').all();
  res.json({ stats: { total, sent, failed, delivered, bounced }, recent, postalConfigured: Boolean(process.env.POSTAL_BASE_URL && process.env.POSTAL_API_KEY) });
});

app.post('/api/send', auth, async (req, res) => {
  const to = cleanText(req.body.to, 254);
  const subject = cleanText(req.body.subject, 200);
  const html = typeof req.body.html === 'string' ? req.body.html.slice(0, 200000) : '';
  const textBody = typeof req.body.text === 'string' ? req.body.text.slice(0, 100000) : '';
  const from = cleanText(req.body.from || process.env.DEFAULT_FROM_EMAIL, 254);
  const fromName = cleanText(req.body.fromName || process.env.POSTAL_FROM_NAME || 'Sandeep Mail', 100);
  if (!validEmail(to) || !validEmail(from) || !subject || (!html && !textBody)) {
    return res.status(400).json({ error: 'Provide valid recipient/from addresses, a subject, and an HTML or text body.' });
  }
  if (!process.env.POSTAL_API_KEY) return res.status(503).json({ error: 'Postal is not configured. Set POSTAL_BASE_URL and POSTAL_API_KEY.' });
  let postalResult;
  try {
    const response = await fetch(postalUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Server-API-Key': process.env.POSTAL_API_KEY },
      body: JSON.stringify({ to: [to], from, sender: fromName, subject, html_body: html || undefined, plain_body: textBody || undefined })
    });
    postalResult = await response.json().catch(() => ({}));
    if (!response.ok || postalResult.status === 'error') {
      const message = cleanText(postalResult.message || postalResult.error || `Postal returned HTTP ${response.status}`, 500);
      db.prepare("INSERT INTO mail_logs (recipient,sender,subject,status,error) VALUES (?,?,?,'failed',?)").run(to, from, subject, message);
      return res.status(502).json({ error: message });
    }
    const messageId = cleanText(postalResult.message_id || postalResult.data?.message_id || '', 200);
    db.prepare("INSERT INTO mail_logs (recipient,sender,subject,status,postal_message_id) VALUES (?,?,?,'sent',?)").run(to, from, subject, messageId);
    res.json({ ok: true, message: 'Accepted by Postal for delivery.', messageId });
  } catch (error) {
    const message = cleanText(error.message || 'Postal request failed.', 500);
    db.prepare("INSERT INTO mail_logs (recipient,sender,subject,status,error) VALUES (?,?,?,'failed',?)").run(to, from, subject, message);
    res.status(502).json({ error: message });
  }
});


app.post('/api/v1/emails', apiSendLimiter, apiKeyAuth, async (req, res) => {
  const to = cleanText(req.body.to, 254);
  const subject = cleanText(req.body.subject, 200);
  const html = typeof req.body.html === 'string' ? req.body.html.slice(0, 200000) : '';
  const textBody = typeof req.body.text === 'string' ? req.body.text.slice(0, 100000) : '';
  const from = cleanText(req.body.from || process.env.DEFAULT_FROM_EMAIL, 254);
  const fromName = cleanText(req.body.fromName || process.env.POSTAL_FROM_NAME || 'Sandeep Mail', 100);
  if (!validEmail(to) || !validEmail(from) || !subject || (!html && !textBody)) {
    return res.status(400).json({ error: 'Provide valid recipient/from addresses, a subject, and an HTML or text body.' });
  }
  if (!process.env.POSTAL_API_KEY) return res.status(503).json({ error: 'Postal is not configured.' });
  try {
    const response = await fetch(postalUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Server-API-Key': process.env.POSTAL_API_KEY },
      body: JSON.stringify({ to: [to], from, sender: fromName, subject, html_body: html || undefined, plain_body: textBody || undefined })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.status === 'error') {
      const message = cleanText(result.message || result.error || `Postal returned HTTP ${response.status}`, 500);
      db.prepare("INSERT INTO mail_logs (recipient,sender,subject,status,error) VALUES (?,?,?,'failed',?)").run(to, from, subject, message);
      return res.status(502).json({ error: message });
    }
    const messageId = cleanText(result.message_id || result.data?.message_id || '', 200);
    db.prepare("INSERT INTO mail_logs (recipient,sender,subject,status,postal_message_id) VALUES (?,?,?,'sent',?)").run(to, from, subject, messageId);
    return res.status(202).json({ ok: true, message: 'Accepted by Postal for delivery.', messageId });
  } catch (error) {
    const message = cleanText(error.message || 'Postal request failed.', 500);
    db.prepare("INSERT INTO mail_logs (recipient,sender,subject,status,error) VALUES (?,?,?,'failed',?)").run(to, from, subject, message);
    return res.status(502).json({ error: message });
  }
});

app.get('/api/templates', auth, (_req, res) => {
  res.json({ templates: db.prepare('SELECT * FROM templates ORDER BY updated_at DESC').all() });
});
app.post('/api/templates', auth, (req, res) => {
  const name = cleanText(req.body.name, 100);
  const subject = cleanText(req.body.subject, 200);
  const html = typeof req.body.html === 'string' ? req.body.html.slice(0, 200000) : '';
  if (!name || !subject || !html) return res.status(400).json({ error: 'Name, subject, and HTML are required.' });
  const result = db.prepare('INSERT INTO templates (name,subject,html) VALUES (?,?,?)').run(name, subject, html);
  res.status(201).json({ id: result.lastInsertRowid });
});
app.delete('/api/templates/:id', auth, (req, res) => {
  const result = db.prepare('DELETE FROM templates WHERE id = ?').run(Number(req.params.id));
  if (!result.changes) return res.status(404).json({ error: 'Template not found.' });
  res.json({ ok: true });
});


// Legacy Postal webhooks do not document signed request headers. Protect this endpoint
// with a long random URL secret and HTTPS; never expose the webhook URL publicly.
app.post('/webhooks/postal/:secret', (req, res) => {
  const configured = process.env.POSTAL_WEBHOOK_SECRET || '';
  const supplied = typeof req.params.secret === 'string' ? req.params.secret : '';
  const expectedBuffer = Buffer.from(configured);
  const suppliedBuffer = Buffer.from(supplied);
  if (expectedBuffer.length < 32 || expectedBuffer.length !== suppliedBuffer.length ||
      !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)) {
    return res.status(404).json({ error: 'Not found.' });
  }

  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
  if (!body) return res.status(400).json({ error: 'Invalid webhook payload.' });
  const bounced = body.original_message && body.bounce;
  const message = bounced ? body.original_message : body.message;
  const eventType = bounced ? 'MessageBounced' : cleanText(body.status, 80);
  const statusMap = {
    Sent: 'delivered',
    SoftFail: 'delayed',
    HardFail: 'failed',
    Bounced: 'bounced',
    Held: 'held',
    MessageSent: 'delivered',
    Delayed: 'delayed',
    MessageDelayed: 'delayed',
    DeliveryFailed: 'failed',
    MessageDeliveryFailed: 'failed',
    Held: 'held',
    MessageHeld: 'held',
    MessageBounced: 'bounced'
  };
  const deliveryStatus = statusMap[eventType];
  if (!deliveryStatus || !message || typeof message !== 'object') {
    return res.status(202).json({ ok: true, ignored: true });
  }
  const messageId = cleanText(message.message_id, 254);
  if (!messageId) return res.status(202).json({ ok: true, ignored: true });

  const eventHash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const inserted = db.prepare('INSERT OR IGNORE INTO postal_webhook_events (event_hash,event_type,postal_message_id) VALUES (?,?,?)')
    .run(eventHash, eventType, messageId);
  if (!inserted.changes) return res.status(200).json({ ok: true, duplicate: true });

  const details = cleanText(body.details || body.output || (bounced ? body.bounce?.subject : ''), 1000);
  const eventSeconds = Number(body.timestamp || (bounced ? body.bounce?.timestamp : 0) || 0);
  const eventAt = new Date(eventSeconds > 0 ? eventSeconds * 1000 : Date.now()).toISOString();
  const deliveredAt = deliveryStatus === 'delivered' ? eventAt : null;
  const update = db.prepare("UPDATE mail_logs SET delivery_status = ?, delivery_details = ?, delivery_updated_at = ?, delivered_at = CASE WHEN ? = 'delivered' THEN COALESCE(?, delivered_at) ELSE delivered_at END WHERE postal_message_id = ? AND (delivery_updated_at IS NULL OR delivery_updated_at <= ?)")
    .run(deliveryStatus, details || null, eventAt, deliveryStatus, deliveredAt, messageId, eventAt);
  res.status(200).json({ ok: true, matched: update.changes });
});

app.get('/api/logs', auth, (req, res) => {
  const requestedPage = Number.parseInt(req.query.page, 10) || 1;
  const requestedLimit = Number.parseInt(req.query.limit, 10) || 20;
  const limit = Math.min(100, Math.max(1, requestedLimit));
  const status = ['sent', 'failed'].includes(req.query.status) ? req.query.status : '';
  const deliveryStatus = ['pending', 'delivered', 'delayed', 'bounced', 'failed', 'held'].includes(req.query.deliveryStatus) ? req.query.deliveryStatus : '';
  const query = cleanText(req.query.q, 120);
  const clauses = [];
  const params = [];
  if (status) { clauses.push('status = ?'); params.push(status); }
  if (deliveryStatus) { clauses.push('delivery_status = ?'); params.push(deliveryStatus); }
  if (query) {
    clauses.push("(recipient LIKE ? OR sender LIKE ? OR subject LIKE ? OR postal_message_id LIKE ? OR error LIKE ?)");
    const term = '%' + query + '%';
    params.push(term, term, term, term, term);
  }
  const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
  const total = db.prepare('SELECT COUNT(*) AS n FROM mail_logs' + where).get(...params).n;
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(Math.max(1, requestedPage), pages);
  const rows = db.prepare('SELECT id,recipient,sender,subject,status,delivery_status,delivery_details,postal_message_id,error,created_at FROM mail_logs' + where + ' ORDER BY id DESC LIMIT ? OFFSET ?').all(...params, limit, (page - 1) * limit);
  res.json({ rows, pagination: { page, limit, total, pages, hasPrevious: page > 1, hasNext: page < pages } });
});

app.get('/api/logs/export', auth, (_req, res) => {
  const rows = db.prepare('SELECT id,recipient,sender,subject,status,delivery_status,delivery_details,postal_message_id,error,created_at FROM mail_logs ORDER BY id DESC LIMIT 5000').all();
  const columns = ['id','recipient','sender','subject','status','delivery_status','delivery_details','postal_message_id','error','created_at'];
  const csv = [columns.join(','), ...rows.map(row => columns.map(k => '"' + String(row[k] ?? '').replace(/"/g, '""') + '"').join(','))].join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="sandeep-mail-logs.csv"');
  res.send(csv);
});

app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.listen(port, '0.0.0.0', () => console.log(`Sandeep Mail listening on port ${port}`));
