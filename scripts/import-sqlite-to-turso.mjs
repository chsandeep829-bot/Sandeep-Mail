import Database from "better-sqlite3";
import { createClient } from "@libsql/client";

const file = process.argv[2];
if (!file) {
  console.error("Usage: npm run db:import-sqlite -- /path/to/sandeep-mail.db");
  process.exit(1);
}
const url = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;
if (!url || !authToken) {
  console.error("Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN in your local environment.");
  process.exit(1);
}
const source = new Database(file, { readonly: true, fileMustExist: true });
const target = createClient({ url, authToken });
const columns = table => new Set(source.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
const hasTable = name => Boolean(source.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
let imported = { mail_logs: 0, api_keys: 0, templates: 0, postal_webhook_events: 0 };

try {
  if (hasTable("mail_logs")) {
    const cols = columns("mail_logs");
    for (const row of source.prepare("SELECT * FROM mail_logs ORDER BY id").iterate()) {
      const get = (key, fallback = null) => cols.has(key) ? row[key] : fallback;
      await target.execute({
        sql: "INSERT OR IGNORE INTO mail_logs (id,recipient,sender,subject,status,postal_message_id,error,created_at,delivery_status,delivery_details,delivered_at,delivery_updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        args: [row.id,row.recipient,row.sender,row.subject,row.status,get("postal_message_id"),get("error"),get("created_at"),get("delivery_status","pending"),get("delivery_details"),get("delivered_at"),get("delivery_updated_at")]
      });
      imported.mail_logs++;
    }
  }
  if (hasTable("api_keys")) {
    for (const row of source.prepare("SELECT * FROM api_keys ORDER BY id").iterate()) {
      await target.execute({sql:"INSERT OR IGNORE INTO api_keys (id,name,prefix,key_hash,last_used_at,created_at,revoked_at) VALUES (?,?,?,?,?,?,?)",args:[row.id,row.name,row.prefix,row.key_hash,row.last_used_at,row.created_at,row.revoked_at]});
      imported.api_keys++;
    }
  }
  if (hasTable("templates")) {
    for (const row of source.prepare("SELECT * FROM templates ORDER BY id").iterate()) {
      await target.execute({sql:"INSERT OR IGNORE INTO templates (id,name,subject,html,created_at,updated_at) VALUES (?,?,?,?,?,?)",args:[row.id,row.name,row.subject,row.html,row.created_at,row.updated_at]});
      imported.templates++;
    }
  }
  if (hasTable("postal_webhook_events")) {
    for (const row of source.prepare("SELECT * FROM postal_webhook_events").iterate()) {
      await target.execute({sql:"INSERT OR IGNORE INTO postal_webhook_events (event_hash,event_type,postal_message_id,received_at) VALUES (?,?,?,?)",args:[row.event_hash,row.event_type,row.postal_message_id,row.received_at]});
      imported.postal_webhook_events++;
    }
  }
  console.log("SQLite import finished. Rows processed (existing IDs were ignored):", JSON.stringify(imported));
} finally {
  source.close();
  await target.close();
}
