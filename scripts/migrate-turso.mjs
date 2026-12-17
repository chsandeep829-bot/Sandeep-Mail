import { createClient } from "@libsql/client";

const url = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;
if (!url || !authToken) {
  console.error("Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN before running migrations.");
  process.exit(1);
}
const client = createClient({ url, authToken });
const migration = await import("node:fs/promises").then(fs => fs.readFile(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8"));
const statements = migration.split(";").map(s => s.trim()).filter(Boolean);
for (const sql of statements) await client.execute(sql);
console.log(`Applied ${statements.length} idempotent Turso schema statements.`);
await client.close();