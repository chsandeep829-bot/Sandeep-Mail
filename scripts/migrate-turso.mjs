import { createClient } from "@libsql/client";
import { readFile } from "node:fs/promises";

const url = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;
if (!url || !authToken) {
  console.error("Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN before running migrations.");
  process.exit(1);
}

// Split only on SQL statement terminators outside quoted strings/comments.
// Email-template HTML contains CSS semicolons, which must remain untouched.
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
        // SQL escapes a quote inside a string by doubling it.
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
  for (const file of ["0001_initial.sql", "0002_seed_email_templates.sql", "0003_contacts.sql", "0004_campaigns.sql"]) {
    const migration = await readFile(new URL("../migrations/" + file, import.meta.url), "utf8");
    const statements = splitSqlStatements(migration);
    for (const sql of statements) await client.execute(sql);
    console.log(`Applied ${statements.length} statements from ${file}.`);
  }
} finally {
  await client.close();
}
