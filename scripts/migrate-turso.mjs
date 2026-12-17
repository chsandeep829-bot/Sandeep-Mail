import { createClient } from "@libsql/client";
import { readFile } from "node:fs/promises";

const url = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;
if (!url || !authToken) {
  console.error("Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN before running migrations.");
  process.exit(1);
}

// Split only on SQL terminators outside quoted strings and comments.
// HTML email templates contain CSS semicolons that must be preserved.
function splitSqlStatements(source) {
  const statements = [];
  let current = "";
  let quote = null;
  let lineComment = false;
  let blockComment = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (lineComment) {
      if (ch === "\n") {
        lineComment = false;
        current += ch;
      }
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") {
        blockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (next === quote) {
          current += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "-" && next === "-") {
      lineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";") {
      if (current.trim()) statements.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }

  if (quote) throw new Error("Unterminated quoted string in SQL migration.");
  if (blockComment) throw new Error("Unterminated block comment in SQL migration.");
  if (current.trim()) statements.push(current.trim());
  return statements;
}

const client = createClient({ url, authToken });
try {
  for (const file of ["0001_initial.sql", "0002_seed_email_templates.sql", "0003_contacts.sql", "0004_campaigns.sql", "0005_multi_tenant_accounts.sql", "0006_email_jobs_and_events.sql", "0007_password_reset.sql", "0008_auth_rate_limits.sql", "0009_workspace_contacts_campaigns.sql"]) {
    const migration = await readFile(new URL("../migrations/" + file, import.meta.url), "utf8");
    const statements = splitSqlStatements(migration);
    for (const sql of statements) await client.execute(sql);
    console.log(`Applied ${statements.length} statements from ${file}.`);
  }
  // libSQL/SQLite does not support ADD COLUMN IF NOT EXISTS; inspect before altering.
  for (const [table, column] of [["api_keys", "workspace_id"], ["mail_logs", "workspace_id"], ["users", "session_version"], ["email_jobs", "campaign_id"]]) {
    const info = await client.execute("PRAGMA table_info(" + table + ")");
    if (!info.rows.some(row => row.name === column)) {
      await client.execute("ALTER TABLE " + table + " ADD COLUMN " + column + " INTEGER NOT NULL DEFAULT 0");
      console.log(`Added ${table}.${column}.`);
    }
  }
  await client.execute("CREATE INDEX IF NOT EXISTS idx_api_keys_workspace ON api_keys(workspace_id,revoked_at)");
  await client.execute("CREATE INDEX IF NOT EXISTS idx_mail_logs_workspace_created ON mail_logs(workspace_id,created_at)");
  await client.execute("CREATE INDEX IF NOT EXISTS idx_domains_workspace ON verified_domains(workspace_id)");
  await client.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_verified_domains_domain_unique ON verified_domains(domain)");
} finally {
  await client.close();
}
