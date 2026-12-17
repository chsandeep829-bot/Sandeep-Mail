import { createClient } from "@libsql/client";
import { readFile } from "node:fs/promises";

const url = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;
if (!url || !authToken) {
  console.error("Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN before running migrations.");
  process.exit(1);
}
const client = createClient({ url, authToken });
try {
  for (const file of ["0001_initial.sql", "0002_seed_email_templates.sql", "0003_contacts.sql", "0004_campaigns.sql"]) {
    const migration = await readFile(new URL("../migrations/" + file, import.meta.url), "utf8");
    const statements = migration.split(";").map(s => s.trim()).filter(Boolean);
    for (const sql of statements) await client.execute(sql);
    console.log(`Applied ${statements.length} statements from ${file}.`);
  }
} finally {
  await client.close();
}
