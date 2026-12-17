import { createClient } from "@libsql/client/web";

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }
});
const clean = (v, max = 500) => typeof v === "string" ? v.trim().slice(0, max) : "";
const validEmail = v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const enc = value => new TextEncoder().encode(value);
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
const fromB64url = value => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4)), c => c.charCodeAt(0));
async function signToken(payload, secret) {
  const header = b64url(enc(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64url(enc(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey("raw", enc(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, enc(header + "." + body));
  return header + "." + body + "." + b64url(signature);
}
async function verifyToken(token, secret, adminEmail) {
  try {
    const [header, body, signature] = token.split(".");
    if (!header || !body || !signature) return null;
    const key = await crypto.subtle.importKey("raw", enc(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("HMAC", key, fromB64url(signature), enc(header + "." + body));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (payload.exp < Math.floor(Date.now() / 1000) || payload.email !== adminEmail) return null;
    return payload;
  } catch { return null; }
}
async function signUnsubscribe(contactId, secret) {
 const key=await crypto.subtle.importKey("raw",enc(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
 return b64url(await crypto.subtle.sign("HMAC",key,enc("unsubscribe:"+contactId)));
}
async function verifyUnsubscribe(contactId,token,secret) {
 try {
 const key=await crypto.subtle.importKey("raw",enc(secret),{name:"HMAC",hash:"SHA-256"},false,["verify"]);
 return await crypto.subtle.verify("HMAC",key,fromB64url(token),enc("unsubscribe:"+contactId));
 } catch { return false; }
}
function dbFor(env) {
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) throw new Error("Turso is not configured. Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN.");
  return createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
}
async function requireAdmin(request, env) {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token || !env.JWT_SECRET || !env.ADMIN_EMAIL) return null;
  return verifyToken(token, env.JWT_SECRET, env.ADMIN_EMAIL.trim().toLowerCase());
}
async function sha256(value) {
  const hash = await crypto.subtle.digest("SHA-256", enc(value));
  return [...new Uint8Array(hash)].map(v => v.toString(16).padStart(2, "0")).join("");
}
async function sendBrevo(env, { to, from, fromName, subject, html, text }) {
  if (!env.BREVO_API_KEY) throw new Error("Brevo API is not configured. Add BREVO_API_KEY as a Cloudflare Worker secret.");
  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "accept": "application/json", "api-key": env.BREVO_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      sender: { email: from, name: fromName },
      to: [{ email: to }],
      subject,
      ...(html ? { htmlContent: html } : {}),
      ...(text ? { textContent: text } : {})
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = clean(result.message || result.code || "Brevo rejected the email request.", 400);
    throw new Error(message);
  }
  return clean(result.messageId || "", 200);
}
function csvCell(value) { return '"' + String(value ?? "").replace(/"/g, '""') + '"'; }

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: {
      "access-control-allow-origin": url.origin, "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
      "access-control-allow-headers": "content-type,authorization,x-api-key"
    }});
    if (!path.startsWith("/api/") && !path.startsWith("/health") && !path.startsWith("/webhooks/")) {
      return env.ASSETS.fetch(request);
    }
    if (path === "/health" && method === "GET") return json({ ok: true, service: "Sandeep Mail", runtime: "cloudflare-workers", database: "turso", time: new Date().toISOString() });

    if (path === "/api/unsubscribe" && method === "GET") {
      const id=Number(url.searchParams.get("id")), token=clean(url.searchParams.get("token"),200);
      if(!Number.isSafeInteger(id)||id<1||!env.JWT_SECRET||!await verifyUnsubscribe(id,token,env.JWT_SECRET))
        return new Response("Invalid unsubscribe link.",{status:400,headers:{"content-type":"text/plain; charset=utf-8"}});
      let udb;
      try { udb=dbFor(env); await udb.execute({sql:"UPDATE contacts SET status='unsubscribed',unsubscribed_at=CURRENT_TIMESTAMP WHERE id=?",args:[id]}); return new Response("You have been unsubscribed.",{headers:{"content-type":"text/plain; charset=utf-8"}}); }
      catch { return new Response("Unable to process unsubscribe. Please try again later.",{status:503}); }
      finally { try{udb?.close()}catch{} }
    }
    let db;
    try { db = dbFor(env); } catch (e) { return json({ error: e.message }, 503); }
    try {
      if (path === "/api/auth/login" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const email = clean(body.email, 254).toLowerCase();
        const password = typeof body.password === "string" ? body.password : "";
        const expectedEmail = clean(env.ADMIN_EMAIL, 254).toLowerCase();
        if (!expectedEmail || !env.ADMIN_PASSWORD || !env.JWT_SECRET || env.JWT_SECRET.length < 32) return json({ error: "Admin runtime secrets are not configured." }, 503);
        if (email !== expectedEmail || password !== env.ADMIN_PASSWORD) return json({ error: "Invalid email or password." }, 401);
        const token = await signToken({ email: expectedEmail, iat: Math.floor(Date.now()/1000), exp: Math.floor(Date.now()/1000)+28800, iss: "sandeep-mail" }, env.JWT_SECRET);
        return json({ token, user: { email: expectedEmail }, expiresIn: 28800 });
      }

      const isPublicSend = path === "/api/v1/emails" && method === "POST";
      let user = null;
      if (!isPublicSend) {
        user = await requireAdmin(request, env);
        if (!user && !(path.startsWith("/webhooks/") && method === "POST")) return json({ error: "Authentication required." }, 401);
      }

      if (path === "/api/auth/me" && method === "GET") return json({ user: { email: user.email } });

      if (path === "/api/contacts" && method === "GET") {
        const q = clean(url.searchParams.get("q"), 120);
        const rows = q
          ? await db.execute({ sql: "SELECT id,email,first_name,last_name,status,created_at,unsubscribed_at FROM contacts WHERE email LIKE ? OR first_name LIKE ? OR last_name LIKE ? ORDER BY id DESC LIMIT 500", args: ["%"+q+"%","%"+q+"%","%"+q+"%"] })
          : await db.execute("SELECT id,email,first_name,last_name,status,created_at,unsubscribed_at FROM contacts ORDER BY id DESC LIMIT 500");
        return json({ contacts: rows.rows });
      }
      if (path === "/api/contacts" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const email = clean(body.email, 254).toLowerCase();
        const firstName = clean(body.firstName, 100);
        const lastName = clean(body.lastName, 100);
        if (!validEmail(email)) return json({ error: "Provide a valid contact email address." }, 400);
        if (body.consent !== true) return json({ error: "Confirm that this contact agreed to receive email from you." }, 400);
        try {
          const result = await db.execute({ sql: "INSERT INTO contacts (email,first_name,last_name,status,consent_at) VALUES (?,?,?,'subscribed',CURRENT_TIMESTAMP)", args: [email, firstName, lastName] });
          return json({ id: Number(result.lastInsertRowid), email, firstName, lastName, status: "subscribed" }, 201);
        } catch (error) {
          if (/unique/i.test(error.message || "")) return json({ error: "This contact already exists." }, 409);
          throw error;
        }
      }
      const contactRoute = path.match(/^\/api\/contacts\/(\d+)$/);
      if (contactRoute && method === "DELETE") {
        const result = await db.execute({ sql: "UPDATE contacts SET status='unsubscribed',unsubscribed_at=CURRENT_TIMESTAMP WHERE id=? AND status='subscribed'", args: [Number(contactRoute[1])] });
        if (!result.rowsAffected) return json({ error: "Subscribed contact not found." }, 404);
        return json({ ok: true, message: "Contact unsubscribed." });
      }

      if (path === "/api/campaigns" && method === "GET") {
        const rows=await db.execute("SELECT id,name,subject,status,recipient_count,sent_count,failed_count,created_at FROM campaigns ORDER BY id DESC LIMIT 100");
        return json({campaigns:rows.rows});
      }
      if (path === "/api/campaigns" && method === "POST") {
        const body=await request.json().catch(()=>({}));
        const name=clean(body.name,100),subject=clean(body.subject,200),htmlTemplate=typeof body.html==="string"?body.html.slice(0,100000):"";
        if(!name||!subject||!htmlTemplate) return json({error:"Campaign name, subject and HTML are required."},400);
        if(body.confirm!==true) return json({error:"Review the campaign and confirm before sending."},400);
        if(!env.BREVO_API_KEY||!env.JWT_SECRET) return json({error:"Brevo or unsubscribe signing is not configured."},503);
        const result=await db.execute("SELECT id,email,first_name,last_name FROM contacts WHERE status='subscribed' ORDER BY id ASC LIMIT 21");
        if(!result.rows.length) return json({error:"No subscribed contacts found."},400);
        if(result.rows.length>20) return json({error:"This release is limited to 20 subscribed contacts per campaign. Queue-based large campaigns are not enabled yet."},413);
        const created=await db.execute({sql:"INSERT INTO campaigns(name,subject,status,recipient_count) VALUES(?,?,'sending',?)",args:[name,subject,result.rows.length]});
        const campaignId=Number(created.lastInsertRowid); let sent=0,failed=0;
        for(const contact of result.rows) {
          const unsubscribeUrl="https://mail.s-d.us.ci/api/unsubscribe?id="+contact.id+"&token="+await signUnsubscribe(Number(contact.id),env.JWT_SECRET);
          const values={name:[contact.first_name,contact.last_name].filter(Boolean).join(" ")||contact.email,email:contact.email,unsubscribe_url:unsubscribeUrl};
          const render=s=>s.replace(/{{\s*(name|email|unsubscribe_url)\s*}}/g,(_m,k)=>String(values[k]).replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch])));
          const html=render(htmlTemplate)+'<hr><p style="font-size:12px;color:#667085">You received this email because you subscribed to updates. <a href="'+unsubscribeUrl+'">Unsubscribe</a></p>';
          try {
            const messageId=await sendBrevo(env,{to:contact.email,from:clean(env.SMTP_FROM_EMAIL||"info@s-d.us.ci",254),fromName:clean(env.SMTP_FROM_NAME||"Sandeep Mail",100),subject,html,text:"To unsubscribe: "+unsubscribeUrl});
            await db.execute({sql:"INSERT INTO mail_logs(recipient,sender,subject,status,postal_message_id,delivery_status) VALUES(?,?,?,'sent',?,'pending')",args:[contact.email,clean(env.SMTP_FROM_EMAIL||"info@s-d.us.ci",254),subject,messageId||null]}); sent++;
          } catch(error) {
            await db.execute({sql:"INSERT INTO mail_logs(recipient,sender,subject,status,error,delivery_status) VALUES(?,?,?,'failed',?,'failed')",args:[contact.email,clean(env.SMTP_FROM_EMAIL||"info@s-d.us.ci",254),subject,clean(error.message,500)]}); failed++;
          }
        }
        await db.execute({sql:"UPDATE campaigns SET status=?,sent_count=?,failed_count=? WHERE id=?",args:[failed===result.rows.length?"failed":failed?"partial":"completed",sent,failed,campaignId]});
        return json({ok:true,campaignId,recipientCount:result.rows.length,sent,failed,warning:"Maximum 20 recipients per campaign in this release."},202);
      }

      if (path === "/api/keys" && method === "GET") {
        const rows = await db.execute("SELECT id,name,prefix,last_used_at,created_at FROM api_keys WHERE revoked_at IS NULL ORDER BY id DESC");
        return json({ keys: rows.rows });
      }
      if (path === "/api/keys" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const name = clean(body.name, 80);
        if (!name) return json({ error: "Enter a name for this API key." }, 400);
        const secret = "sm_live_" + Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2,"0")).join("");
        const prefix = secret.slice(0, 24);
        const digest = await sha256(secret);
        const result = await db.execute({ sql: "INSERT INTO api_keys (name,prefix,key_hash) VALUES (?,?,?)", args: [name,prefix,digest] });
        return json({ id: Number(result.lastInsertRowid), name, prefix, apiKey: secret, warning: "Copy this key now. It cannot be shown again." }, 201);
      }
      const revoke = path.match(/^\/api\/keys\/(\d+)$/);
      if (revoke && method === "DELETE") {
        const result = await db.execute({ sql: "UPDATE api_keys SET revoked_at=CURRENT_TIMESTAMP WHERE id=? AND revoked_at IS NULL", args: [Number(revoke[1])] });
        if (!result.rowsAffected) return json({ error: "Active API key not found." }, 404);
        return json({ ok: true });
      }

      if (path === "/api/dashboard" && method === "GET") {
        const counts = await db.execute("SELECT COUNT(*) total, SUM(CASE WHEN status='sent' THEN 1 ELSE 0 END) sent, SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) failed, SUM(CASE WHEN delivery_status='delivered' THEN 1 ELSE 0 END) delivered, SUM(CASE WHEN delivery_status='bounced' THEN 1 ELSE 0 END) bounced FROM mail_logs");
        const recent = await db.execute("SELECT id,recipient,sender,subject,status,delivery_status,delivery_details,postal_message_id,error,created_at FROM mail_logs ORDER BY id DESC LIMIT 30");
        const c = counts.rows[0] || {};
        return json({ stats: { total: Number(c.total||0), sent: Number(c.sent||0), failed: Number(c.failed||0), delivered: Number(c.delivered||0), bounced: Number(c.bounced||0) }, recent: recent.rows, postalConfigured: false, emailProviderConfigured: Boolean(env.BREVO_API_KEY) });
      }

      if (path === "/api/email/test" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const to = clean(body.to, 254);
        if (body.confirm !== true) return json({ error: "Explicit confirmation is required. Set confirm=true to send one test message." }, 400);
        if (!validEmail(to)) return json({ error: "Provide a valid test recipient email address." }, 400);
        try {
          const messageId = await sendBrevo(env, {
            to, from: clean(env.SMTP_FROM_EMAIL || "info@s-d.us.ci", 254),
            fromName: clean(env.SMTP_FROM_NAME || "Sandeep Mail", 100),
            subject: "Sandeep Mail delivery test",
            html: "<p>This is a test message sent from Sandeep Mail.</p>",
            text: "This is a test message sent from Sandeep Mail."
          });
          await db.execute({ sql: "INSERT INTO mail_logs (recipient,sender,subject,status,postal_message_id,delivery_status) VALUES (?,?,?,'sent',?,'pending')", args: [to, clean(env.SMTP_FROM_EMAIL || "info@s-d.us.ci",254), "Sandeep Mail delivery test", messageId || null] });
          return json({ ok: true, message: "Brevo accepted the test email. Check the recipient inbox and spam folder; acceptance does not guarantee delivery.", messageId });
        } catch (e) {
          await db.execute({ sql: "INSERT INTO mail_logs (recipient,sender,subject,status,error,delivery_status) VALUES (?,?,?,'failed',?,'failed')", args: [to, clean(env.SMTP_FROM_EMAIL || "info@s-d.us.ci",254), "Sandeep Mail delivery test", clean(e.message,500)] });
          return json({ error: clean(e.message,500) }, 502);
        }
      }

      if ((path === "/api/send" && method === "POST") || isPublicSend) {
        if (isPublicSend) {
          const raw = request.headers.get("x-api-key") || "";
          if (!raw.startsWith("sm_live_")) return json({ error: "A valid X-API-Key header is required." }, 401);
          const prefix = raw.slice(0,24);
          const found = await db.execute({ sql: "SELECT id,key_hash FROM api_keys WHERE prefix=? AND revoked_at IS NULL LIMIT 1", args: [prefix] });
          const row = found.rows[0];
          if (!row || await sha256(raw) !== row.key_hash) return json({ error: "Invalid or revoked API key." }, 401);
          await db.execute({ sql: "UPDATE api_keys SET last_used_at=CURRENT_TIMESTAMP WHERE id=?", args: [row.id] });
        }
        const body = await request.json().catch(() => ({}));
        const to = clean(body.to,254), subject = clean(body.subject,200);
        const html = typeof body.html === "string" ? body.html.slice(0,200000) : "";
        const text = typeof body.text === "string" ? body.text.slice(0,100000) : "";
        const from = clean(body.from || env.SMTP_FROM_EMAIL || "info@s-d.us.ci",254);
        const fromName = clean(body.fromName || env.SMTP_FROM_NAME || "Sandeep Mail",100);
        if (!validEmail(to) || !validEmail(from) || !subject || (!html && !text)) return json({ error: "Provide valid recipient/from addresses, a subject, and an HTML or text body." },400);
        try {
          const messageId = await sendBrevo(env,{to,from,fromName,subject,html,text});
          await db.execute({ sql: "INSERT INTO mail_logs (recipient,sender,subject,status,postal_message_id,delivery_status) VALUES (?,?,?,'sent',?,'pending')", args: [to,from,subject,messageId || null] });
          return json({ ok:true, message:"Accepted by Brevo for processing. This does not confirm inbox delivery.", messageId }, isPublicSend ? 202 : 200);
        } catch (e) {
          await db.execute({ sql: "INSERT INTO mail_logs (recipient,sender,subject,status,error,delivery_status) VALUES (?,?,?,'failed',?,'failed')", args: [to,from,subject,clean(e.message,500)] });
          return json({ error: clean(e.message,500) },502);
        }
      }

      if (path === "/api/templates" && method === "GET") {
        const rows = await db.execute("SELECT * FROM templates ORDER BY updated_at DESC");
        return json({ templates: rows.rows });
      }
      if (path === "/api/templates" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const name=clean(body.name,100), subject=clean(body.subject,200), html=typeof body.html==="string"?body.html.slice(0,200000):"";
        if (!name || !subject || !html) return json({ error:"Name, subject, and HTML are required." },400);
        const result=await db.execute({sql:"INSERT INTO templates (name,subject,html) VALUES (?,?,?)",args:[name,subject,html]});
        return json({id:Number(result.lastInsertRowid)},201);
      }
      const templateDelete=path.match(/^\/api\/templates\/(\d+)$/);
      if (templateDelete && method==="DELETE") {
        const result=await db.execute({sql:"DELETE FROM templates WHERE id=?",args:[Number(templateDelete[1])]});
        if(!result.rowsAffected) return json({error:"Template not found."},404);
        return json({ok:true});
      }

      if (path === "/api/logs" && method === "GET") {
        const page=Math.max(1,Number.parseInt(url.searchParams.get("page")||"1",10)||1);
        const limit=Math.min(100,Math.max(1,Number.parseInt(url.searchParams.get("limit")||"20",10)||20));
        const status=["sent","failed"].includes(url.searchParams.get("status"))?url.searchParams.get("status"):"";
        const delivery=["pending","delivered","delayed","bounced","failed","held"].includes(url.searchParams.get("deliveryStatus"))?url.searchParams.get("deliveryStatus"):"";
        const q=clean(url.searchParams.get("q"),120);
        const clauses=[],args=[];
        if(status){clauses.push("status=?");args.push(status);}
        if(delivery){clauses.push("delivery_status=?");args.push(delivery);}
        if(q){clauses.push("(recipient LIKE ? OR sender LIKE ? OR subject LIKE ? OR postal_message_id LIKE ? OR error LIKE ?)");const t="%"+q+"%";args.push(t,t,t,t,t);}
        const where=clauses.length?" WHERE "+clauses.join(" AND "):"";
        const count=await db.execute({sql:"SELECT COUNT(*) n FROM mail_logs"+where,args});
        const total=Number(count.rows[0]?.n||0), pages=Math.max(1,Math.ceil(total/limit)), actualPage=Math.min(page,pages);
        const rows=await db.execute({sql:"SELECT id,recipient,sender,subject,status,delivery_status,delivery_details,postal_message_id,error,created_at FROM mail_logs"+where+" ORDER BY id DESC LIMIT ? OFFSET ?",args:[...args,limit,(actualPage-1)*limit]});
        return json({rows:rows.rows,pagination:{page:actualPage,limit,total,pages,hasPrevious:actualPage>1,hasNext:actualPage<pages}});
      }
      if(path==="/api/logs/export" && method==="GET"){
        const rows=await db.execute("SELECT id,recipient,sender,subject,status,delivery_status,delivery_details,postal_message_id,error,created_at FROM mail_logs ORDER BY id DESC LIMIT 5000");
        const columns=["id","recipient","sender","subject","status","delivery_status","delivery_details","postal_message_id","error","created_at"];
        const csv=[columns.join(","),...rows.rows.map(row=>columns.map(k=>csvCell(row[k])).join(","))].join("\n");
        return new Response(csv,{headers:{"content-type":"text/csv; charset=utf-8","content-disposition":"attachment; filename=\"sandeep-mail-logs.csv\"","cache-control":"no-store"}});
      }
      return json({error:"Not found."},404);
    } catch (error) {
      console.error("Sandeep Mail request failed", { path, message: clean(error?.message || "Internal error", 300) });
      return json({ error: "Internal server error. Check the Sandeep Mail runtime logs." },500);
    } finally {
      try { db?.close(); } catch {}
    }
  }
};