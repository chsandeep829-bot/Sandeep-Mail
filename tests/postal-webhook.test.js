const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const Database = require('better-sqlite3');

let child;
let db;
let tempDir;
let baseUrl;
const secret = 'test-webhook-secret-' + 'x'.repeat(40);
const messageId = 'test-message-id@example.test';

async function unusedPort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitForServer() {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (child.exitCode !== null) throw new Error('Sandeep Mail exited before becoming healthy.');
    try {
      const response = await fetch(baseUrl + '/health');
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error('Sandeep Mail did not become healthy in time.');
}

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandeep-mail-test-'));
  const port = await unusedPort();
  const databasePath = path.join(tempDir, 'test.db');
  baseUrl = 'http://127.0.0.1:' + port;
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: 'test-jwt-secret-' + 'z'.repeat(48),
      ADMIN_EMAIL: 'admin@example.test',
      ADMIN_PASSWORD: 'test-password-only',
      DATABASE_PATH: databasePath,
      POSTAL_WEBHOOK_SECRET: secret
    },
    stdio: 'ignore'
  });
  await waitForServer();
  db = new Database(databasePath);
  db.prepare("INSERT INTO mail_logs (recipient,sender,subject,status,postal_message_id) VALUES (?,?,?,'sent',?)")
    .run('recipient@example.test', 'sender@example.test', 'Webhook test', messageId);
});

test.after(() => {
  if (db) db.close();
  if (child && child.exitCode === null) child.kill('SIGTERM');
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test('rejects requests with an incorrect webhook secret', async () => {
  const response = await fetch(baseUrl + '/webhooks/postal/wrong-secret', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'Sent', message: { message_id: messageId } })
  });
  assert.equal(response.status, 404);
});

test('tracks delivery, ignores duplicates and prevents older events overwriting newer states', async () => {
  const url = baseUrl + '/webhooks/postal/' + secret;
  const delivered = {
    status: 'Sent',
    timestamp: 2000000000,
    details: 'Accepted by recipient server',
    message: { message_id: messageId, to: 'recipient@example.test' }
  };
  const first = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(delivered)
  });
  assert.equal(first.status, 200);
  assert.equal(db.prepare('SELECT delivery_status FROM mail_logs WHERE postal_message_id = ?').get(messageId).delivery_status, 'delivered');

  const duplicate = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(delivered)
  });
  assert.equal((await duplicate.json()).duplicate, true);

  const staleDelay = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'SoftFail',
      timestamp: 1999999999,
      message: { message_id: messageId }
    })
  });
  assert.equal(staleDelay.status, 200);
  assert.equal(db.prepare('SELECT delivery_status FROM mail_logs WHERE postal_message_id = ?').get(messageId).delivery_status, 'delivered');

  const bounced = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      original_message: { message_id: messageId },
      bounce: { message_id: 'bounce-id@example.test', timestamp: 2000000001, subject: 'Delivery error' }
    })
  });
  assert.equal(bounced.status, 200);
  assert.equal(db.prepare('SELECT delivery_status FROM mail_logs WHERE postal_message_id = ?').get(messageId).delivery_status, 'bounced');
});
