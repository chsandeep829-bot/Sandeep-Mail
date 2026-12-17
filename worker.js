import { createClient } from "@libsql/client/web";
import { renderEmailContent } from "./lib/email-template.mjs";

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
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const material = await crypto.subtle.importKey("raw", enc(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 120000, hash: "SHA-256" }, material, 256);
  return "pbkdf2$120000$" + b64url(salt) + "$" + b64url(bits);
}
async function verifyPassword(password, stored) {
  try {
    const [scheme, rounds, saltText, hashText] = stored.split("$");
    if (scheme !== "pbkdf2" || Number(rounds) !== 120000 || !saltText || !hashText) return false;
    const material = await crypto.subtle.importKey("raw", enc(password), "PBKDF2", false, ["deriveBits"]);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt: fromB64url(saltText), iterations: 120000, hash: "SHA-256" }, material, 256));
    const expected = fromB64url(hashText);
    if (bits.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < bits.length; i += 1) diff |= bits[i] ^ expected[i];
    return diff === 0;
  } catch { return false; }
}
async function requireWorkspaceSession(request, env) {
  try {
    const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const [header, body, signature] = token.split(".");
    if (!header || !body || !signature || !env.JWT_SECRET) return null;
    const key = await crypto.subtle.importKey("raw", enc(env.JWT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    if (!await crypto.subtle.verify("HMAC", key, fromB64url(signature), enc(header + "." + body))) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (payload.iss !== "sandeep-mail-customer" || !Number.isSafeInteger(payload.userId) || !Number.isSafeInteger(payload.workspaceId) || payload.exp < Math.floor(Date.now() / 1000)) return null;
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
function fromDomain(address) { return String(address||"").split("@").pop().toLowerCase().trim(); }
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
async function consumeRateLimit(db, bucketKey, limit, windowSeconds) {
  const modifier = "-" + Number(windowSeconds) + " seconds";
  const result = await db.execute({
    sql: "INSERT INTO auth_rate_limits(bucket_key,window_started_at,request_count) VALUES(?,CURRENT_TIMESTAMP,1) ON CONFLICT(bucket_key) DO UPDATE SET request_count=CASE WHEN window_started_at<=datetime('now',?) THEN 1 ELSE request_count+1 END, window_started_at=CASE WHEN window_started_at<=datetime('now',?) THEN CURRENT_TIMESTAMP ELSE window_started_at END, updated_at=CURRENT_TIMESTAMP RETURNING request_count",
    args: [bucketKey,modifier,modifier]
  });
  return Number(result.rows[0]?.request_count || 0) <= limit;
}
async function authRateLimitKey(request, env, route) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  return route + ":" + await sha256(ip + "|" + (env.JWT_SECRET || "sandeep-mail"));
}
async function processEmailJobs(env) {
  const db = dbFor(env);
  try {
    await db.execute("UPDATE email_jobs SET status='retry',next_attempt_at=CURRENT_TIMESTAMP,locked_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE status='processing' AND locked_at<datetime('now','-10 minutes')");
    const ready = await db.execute("SELECT * FROM email_jobs WHERE status IN ('queued','retry') AND next_attempt_at<=CURRENT_TIMESTAMP ORDER BY id ASC LIMIT 10");
    for (const job of ready.rows) {
      const claimed = await db.execute({sql:"UPDATE email_jobs SET status='processing',attempts=attempts+1,locked_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status IN ('queued','retry')",args:[job.id]});
      if (!claimed.rowsAffected) continue;
      const attempt = Number(job.attempts || 0) + 1;
      try {
        const messageId = await sendBrevo(env,{to:job.recipient,from:job.sender,fromName:job.from_name,subject:job.subject,html:job.html||"",text:job.text||""});
        await db.execute({sql:"UPDATE email_jobs SET status='sent',provider_message_id=?,locked_at=NULL,updated_at=CURRENT_TIMESTAMP,last_error=NULL WHERE id=?",args:[messageId||null,job.id]});
        await db.execute({sql:"UPDATE mail_logs SET status='sent',postal_message_id=?,delivery_status='pending',error=NULL WHERE id=?",args:[messageId||null,job.mail_log_id]});
        if (job.campaign_id) await db.execute({sql:"UPDATE workspace_campaigns SET sent_count=sent_count+1,status=CASE WHEN sent_count+failed_count+1>=recipient_count THEN CASE WHEN failed_count=0 THEN 'completed' ELSE 'partial' END ELSE 'sending' END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?",args:[job.campaign_id,job.workspace_id]});
      } catch (error) {
        const message = clean(error?.message || "Provider send failed.",500);
        if (attempt < 3) {
          const delay = attempt * 2;
          await db.execute({sql:"UPDATE email_jobs SET status='retry',next_attempt_at=datetime('now',?),last_error=?,locked_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?",args:["+"+delay+" minutes",message,job.id]});
          await db.execute({sql:"UPDATE mail_logs SET status='queued',error=? WHERE id=?",args:[message,job.mail_log_id]});
        } else {
          await db.execute({sql:"UPDATE email_jobs SET status='failed',last_error=?,locked_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?",args:[message,job.id]});
          await db.execute({sql:"UPDATE mail_logs SET status='failed',delivery_status='failed',error=? WHERE id=?",args:[message,job.mail_log_id]});
          if (job.campaign_id) await db.execute({sql:"UPDATE workspace_campaigns SET failed_count=failed_count+1,status=CASE WHEN sent_count+failed_count+1>=recipient_count THEN CASE WHEN sent_count=0 THEN 'failed' ELSE 'partial' END ELSE 'sending' END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?",args:[job.campaign_id,job.workspace_id]});
        }
      }
    }
  } finally {
    try { db.close(); } catch {}
  }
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
        if (!await consumeRateLimit(db,await authRateLimitKey(request,env,"shared-login"),10,900)) return json({error:"Too many attempts. Please wait before trying again."},429);
        const body = await request.json().catch(() => ({}));
        const email = clean(body.email, 254).toLowerCase();
        const password = typeof body.password === "string" ? body.password : "";
        const expectedEmail = clean(env.ADMIN_EMAIL, 254).toLowerCase();
        if (!email || !password || !env.JWT_SECRET || env.JWT_SECRET.length < 32) return json({ error: "Enter your email and password." }, 400);

        // The configured admin identity is checked first and never falls back to a customer account.
        if (email === expectedEmail) {
          if (!env.ADMIN_PASSWORD) return json({ error: "Admin sign-in is temporarily unavailable." }, 503);
          if (password !== env.ADMIN_PASSWORD) return json({ error: "Invalid email or password." }, 401);
          const now = Math.floor(Date.now()/1000);
          const token = await signToken({ email: expectedEmail, role: "admin", iat: now, exp: now+28800, iss: "sandeep-mail" }, env.JWT_SECRET);
          return json({ token, role: "admin", user: { email: expectedEmail }, expiresIn: 28800 });
        }

        const found = await db.execute({sql:"SELECT u.id,u.email,u.password_hash,u.email_verified_at,u.session_version,w.id workspace_id,w.name workspace_name,m.role FROM users u JOIN workspace_members m ON m.user_id=u.id JOIN workspaces w ON w.id=m.workspace_id WHERE u.email=? AND w.status='active' ORDER BY w.id LIMIT 1",args:[email]});
        const account = found.rows[0];
        if (!account || !await verifyPassword(password,account.password_hash)) return json({error:"Invalid email or password."},401);
        if (!account.email_verified_at) return json({error:"Verify your email address before signing in."},403);
        const now = Math.floor(Date.now()/1000);
        const token = await signToken({iss:"sandeep-mail-customer",userId:Number(account.id),workspaceId:Number(account.workspace_id),email:account.email,role:account.role,sessionVersion:Number(account.session_version||0),iat:now,exp:now+28800},env.JWT_SECRET);
        return json({token,role:"customer",user:{id:Number(account.id),email:account.email},workspace:{id:Number(account.workspace_id),name:account.workspace_name},expiresIn:28800});
      }

      if (path === "/api/v2/auth/register" && method === "POST") {
        if (!await consumeRateLimit(db,await authRateLimitKey(request,env,"register"),5,3600)) return json({error:"Too many attempts. Please wait before trying again."},429);
        const body = await request.json().catch(() => ({}));
        const email = clean(body.email, 254).toLowerCase();
        const password = typeof body.password === "string" ? body.password : "";
        const workspaceName = clean(body.workspaceName || "My workspace", 100);
        if (!validEmail(email) || password.length < 12 || password.length > 128) return json({ error: "Enter a valid email and a password between 12 and 128 characters." }, 400);
        if (!env.JWT_SECRET || env.JWT_SECRET.length < 32 || !env.BREVO_API_KEY) return json({ error: "Account verification email service is not configured." }, 503);
        const exists = await db.execute({ sql: "SELECT id FROM users WHERE email=?", args: [email] });
        if (exists.rows.length) return json({ error: "An account with this email already exists." }, 409);
        const passwordHash = await hashPassword(password);
        const userResult = await db.execute({ sql: "INSERT INTO users(email,password_hash) VALUES(?,?)", args: [email,passwordHash] });
        const userId = Number(userResult.lastInsertRowid);
        const slug = "ws-" + crypto.randomUUID().slice(0, 8);
        const workspaceResult = await db.execute({ sql: "INSERT INTO workspaces(name,slug,owner_user_id) VALUES(?,?,?)", args: [workspaceName,slug,userId] });
        const workspaceId = Number(workspaceResult.lastInsertRowid);
        await db.execute({ sql: "INSERT INTO workspace_members(workspace_id,user_id,role) VALUES(?,?,'owner')", args: [workspaceId,userId] });
        const verificationToken = b64url(crypto.getRandomValues(new Uint8Array(32)));
        await db.execute({ sql: "INSERT INTO email_verification_tokens(user_id,token_hash,expires_at) VALUES(?,?,datetime('now','+24 hours'))", args: [userId,await sha256(verificationToken)] });
        const verifyUrl = "https://mail.s-d.us.ci/api/v2/auth/verify-email?token=" + encodeURIComponent(verificationToken);
        try {
          await sendBrevo(env,{to:email,from:clean(env.SMTP_FROM_EMAIL||"info@s-d.us.ci",254),fromName:clean(env.SMTP_FROM_NAME||"Sandeep Mail",100),subject:"Verify your Sandeep Mail account",html:"<p>Welcome to Sandeep Mail.</p><p><a href=\"" + verifyUrl + "\">Verify your email address</a></p><p>This link expires in 24 hours.</p>",text:"Verify your Sandeep Mail account: "+verifyUrl});
        } catch (error) {
          console.error("Account verification email failed", clean(error.message,200));
          return json({ error: "Account created, but the verification email could not be sent. Contact support." }, 503);
        }
        return json({ ok:true,message:"Account created. Check your inbox to verify your email before signing in." },201);
      }
      if (path === "/api/v2/auth/resend-verification" && method === "POST") {
        if (!await consumeRateLimit(db,await authRateLimitKey(request,env,"resend-verification"),3,3600)) return json({error:"Too many requests. Please wait before trying again."},429);
        const body=await request.json().catch(()=>({}));
        const email=clean(body.email,254).toLowerCase();
        if(validEmail(email) && env.BREVO_API_KEY) {
          const found=await db.execute({sql:"SELECT id FROM users WHERE email=? AND email_verified_at IS NULL",args:[email]});
          const account=found.rows[0];
          if(account) {
            await db.execute({sql:"UPDATE email_verification_tokens SET used_at=CURRENT_TIMESTAMP WHERE user_id=? AND used_at IS NULL",args:[account.id]});
            const verificationToken=b64url(crypto.getRandomValues(new Uint8Array(32)));
            await db.execute({sql:"INSERT INTO email_verification_tokens(user_id,token_hash,expires_at) VALUES(?,?,datetime('now','+24 hours'))",args:[account.id,await sha256(verificationToken)]});
            const verifyUrl="https://mail.s-d.us.ci/api/v2/auth/verify-email?token="+encodeURIComponent(verificationToken);
            try { await sendBrevo(env,{to:email,from:clean(env.SMTP_FROM_EMAIL||"info@s-d.us.ci",254),fromName:clean(env.SMTP_FROM_NAME||"Sandeep Mail",100),subject:"Verify your Sandeep Mail account",html:"<p>Please verify your Sandeep Mail email address.</p><p><a href=\""+verifyUrl+"\">Verify email</a></p><p>This link expires in 24 hours.</p>",text:"Verify your Sandeep Mail account: "+verifyUrl}); }
            catch(error) { console.error("Verification resend failed",clean(error.message,200)); }
          }
        }
        return json({ok:true,message:"If your account needs verification, a new link will be sent."});
      }
      if (path === "/api/v2/auth/verify-email" && method === "GET") {
        if (!await consumeRateLimit(db,await authRateLimitKey(request,env,"verify"),10,3600)) return new Response("Too many verification attempts. Please try later.",{status:429});
        const token = clean(url.searchParams.get("token"),200);
        if (!token) return new Response("Verification token is missing.",{status:400});
        const found = await db.execute({sql:"SELECT id,user_id FROM email_verification_tokens WHERE token_hash=? AND used_at IS NULL AND expires_at>CURRENT_TIMESTAMP",args:[await sha256(token)]});
        const row = found.rows[0];
        if (!row) return new Response("This verification link is invalid or expired.",{status:400});
        await db.execute({sql:"UPDATE users SET email_verified_at=CURRENT_TIMESTAMP WHERE id=?",args:[row.user_id]});
        await db.execute({sql:"UPDATE email_verification_tokens SET used_at=CURRENT_TIMESTAMP WHERE id=?",args:[row.id]});
        return new Response("Your email is verified. You can now sign in to Sandeep Mail.",{headers:{"content-type":"text/plain; charset=utf-8"}});
      }
      if (path === "/api/v2/auth/forgot-password" && method === "POST") {
        if (!await consumeRateLimit(db,await authRateLimitKey(request,env,"forgot"),3,3600)) return json({error:"Too many attempts. Please wait before trying again."},429);
        const body=await request.json().catch(()=>({}));
        const email=clean(body.email,254).toLowerCase();
        if(validEmail(email)) {
          const found=await db.execute({sql:"SELECT id,email,email_verified_at FROM users WHERE email=?",args:[email]});
          const account=found.rows[0];
          if(account && account.email_verified_at && env.BREVO_API_KEY) {
            const resetToken=b64url(crypto.getRandomValues(new Uint8Array(32)));
            await db.execute({sql:"INSERT INTO password_reset_tokens(user_id,token_hash,expires_at) VALUES(?,?,datetime('now','+1 hour'))",args:[account.id,await sha256(resetToken)]});
            const resetUrl="https://mail.s-d.us.ci/?reset="+encodeURIComponent(resetToken);
            try { await sendBrevo(env,{to:email,from:clean(env.SMTP_FROM_EMAIL||"info@s-d.us.ci",254),fromName:clean(env.SMTP_FROM_NAME||"Sandeep Mail",100),subject:"Reset your Sandeep Mail password",html:"<p>We received a request to reset your password.</p><p><a href=\""+resetUrl+"\">Reset password</a></p><p>This link expires in one hour. If you did not request this, ignore this email.</p>",text:"Reset your Sandeep Mail password: "+resetUrl}); }
            catch(error) { console.error("Password reset email failed",clean(error.message,200)); }
          }
        }
        return json({ok:true,message:"If an eligible account exists, a password reset link will be sent."});
      }
      if (path === "/api/v2/auth/reset-password" && method === "POST") {
        if (!await consumeRateLimit(db,await authRateLimitKey(request,env,"reset"),5,3600)) return json({error:"Too many attempts. Please wait before trying again."},429);
        const body=await request.json().catch(()=>({}));
        const token=clean(body.token,200);
        const password=typeof body.password==="string"?body.password:"";
        if(!token || password.length<12 || password.length>128) return json({error:"Provide a valid reset token and a password between 12 and 128 characters."},400);
        const found=await db.execute({sql:"SELECT id,user_id FROM password_reset_tokens WHERE token_hash=? AND used_at IS NULL AND expires_at>CURRENT_TIMESTAMP",args:[await sha256(token)]});
        const reset=found.rows[0];
        if(!reset) return json({error:"This password reset link is invalid or expired."},400);
        await db.execute({sql:"UPDATE users SET password_hash=?,session_version=session_version+1 WHERE id=?",args:[await hashPassword(password),reset.user_id]});
        await db.execute({sql:"UPDATE password_reset_tokens SET used_at=CURRENT_TIMESTAMP WHERE user_id=? AND used_at IS NULL",args:[reset.user_id]});
        return json({ok:true,message:"Password updated. Sign in with your new password."});
      }

      if (path === "/api/v2/auth/login" && method === "POST") {
        if (!await consumeRateLimit(db,await authRateLimitKey(request,env,"login"),10,900)) return json({error:"Too many attempts. Please wait before trying again."},429);
        const body = await request.json().catch(() => ({}));
        const email = clean(body.email,254).toLowerCase();
        const password = typeof body.password === "string" ? body.password : "";
        const found = await db.execute({sql:"SELECT u.id,u.email,u.password_hash,u.email_verified_at,u.session_version,w.id workspace_id,w.name workspace_name,m.role FROM users u JOIN workspace_members m ON m.user_id=u.id JOIN workspaces w ON w.id=m.workspace_id WHERE u.email=? AND w.status='active' ORDER BY w.id LIMIT 1",args:[email]});
        const account = found.rows[0];
        if (!account || !await verifyPassword(password,account.password_hash)) return json({error:"Invalid email or password."},401);
        if (!account.email_verified_at) return json({error:"Verify your email address before signing in."},403);
        const now = Math.floor(Date.now()/1000);
        const token = await signToken({iss:"sandeep-mail-customer",userId:Number(account.id),workspaceId:Number(account.workspace_id),email:account.email,role:account.role,sessionVersion:Number(account.session_version||0),iat:now,exp:now+28800},env.JWT_SECRET);
        return json({token,user:{id:Number(account.id),email:account.email},workspace:{id:Number(account.workspace_id),name:account.workspace_name},expiresIn:28800});
      }

      const isPublicSend = path === "/api/v1/emails" && method === "POST";
      const isPublicV2Auth = path === "/api/v2/auth/register" || path === "/api/v2/auth/login" || path === "/api/v2/auth/verify-email" || path === "/api/v2/auth/resend-verification" || path === "/api/v2/auth/forgot-password" || path === "/api/v2/auth/reset-password" || path === "/api/v2/unsubscribe";
      let user = null;
      let workspaceUser = null;
      if (path.startsWith("/api/v2/") && !isPublicV2Auth) {
        workspaceUser = await requireWorkspaceSession(request,env);
        if (!workspaceUser) return json({error:"Customer authentication required."},401);
        const sessionState = await db.execute({sql:"SELECT session_version FROM users WHERE id=?",args:[workspaceUser.userId]});
        if (!sessionState.rows[0] || Number(sessionState.rows[0].session_version||0)!==Number(workspaceUser.sessionVersion||0)) return json({error:"Session expired. Please sign in again."},401);
      } else if (!isPublicSend && !isPublicV2Auth) {
        user = await requireAdmin(request, env);
        if (!user && !(path.startsWith("/webhooks/") && method === "POST")) return json({ error: "Authentication required." }, 401);
      }

      if (path === "/webhooks/brevo" && method === "POST") {
        const expected = env.BREVO_WEBHOOK_SECRET || "";
        const supplied = request.headers.get("x-sandeep-webhook-secret") || "";
        if (!expected || supplied !== expected) return json({error:"Webhook authentication failed."},401);
        const event = await request.json().catch(()=>null);
        if (!event || typeof event !== "object") return json({error:"Invalid webhook payload."},400);
        const eventType = clean(event.event || event.type,80).replace(/[\\s-]+/g,"").toLowerCase();
        const messageId = clean(event["message-id"] || event.messageId || event.message_id,250);
        const eventHash = await sha256(JSON.stringify(event));
        try { await db.execute({sql:"INSERT INTO provider_events(event_hash,provider_message_id,event_type,payload_json) VALUES(?,?,?,?)",args:[eventHash,messageId||null,eventType,JSON.stringify(event).slice(0,20000)]}); }
        catch { return json({ok:true,duplicate:true}); }
        const statuses = {delivered:"delivered",hardbounce:"bounced",hard_bounce:"bounced",softbounce:"delayed",soft_bounce:"delayed",blocked:"held",spam:"bounced",deferred:"delayed",invalid:"failed",request:"pending"};
        const deliveryStatus = statuses[eventType];
        if (messageId && deliveryStatus) {
          const details = clean(event.reason || event.description || eventType,500);
          await db.execute({sql:"UPDATE mail_logs SET delivery_status=?,delivery_details=?,delivery_updated_at=CURRENT_TIMESTAMP,delivered_at=CASE WHEN ?='delivered' THEN CURRENT_TIMESTAMP ELSE delivered_at END WHERE postal_message_id=?",args:[deliveryStatus,details,deliveryStatus,messageId]});
        }
        return json({ok:true,matched:Boolean(messageId && deliveryStatus)});
      }

      if (path === "/api/auth/me" && method === "GET") return json({ user: { email: user.email } });
      if (path === "/api/v2/me" && method === "GET") {
        const result = await db.execute({sql:"SELECT u.id,u.email,w.id workspace_id,w.name workspace_name,w.plan,w.status FROM users u JOIN workspaces w ON w.id=? WHERE u.id=?",args:[workspaceUser.workspaceId,workspaceUser.userId]});
        return result.rows[0] ? json({user:{id:Number(result.rows[0].id),email:result.rows[0].email},workspace:{id:Number(result.rows[0].workspace_id),name:result.rows[0].workspace_name,plan:result.rows[0].plan,status:result.rows[0].status}}) : json({error:"Workspace not found."},404);
      }
      if (path === "/api/v2/keys" && method === "GET") {
        const rows=await db.execute({sql:"SELECT id,name,prefix,last_used_at,created_at FROM api_keys WHERE workspace_id=? AND revoked_at IS NULL ORDER BY id DESC",args:[workspaceUser.workspaceId]});
        return json({keys:rows.rows});
      }
      if (path === "/api/v2/keys" && method === "POST") {
        const body=await request.json().catch(()=>({}));
        const name=clean(body.name,80);
        if(!name) return json({error:"Enter a name for this API key."},400);
        const secret="sm_live_"+Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("");
        const prefix=secret.slice(0,24);
        const result=await db.execute({sql:"INSERT INTO api_keys(name,prefix,key_hash,workspace_id) VALUES(?,?,?,?)",args:[name,prefix,await sha256(secret),workspaceUser.workspaceId]});
        return json({id:Number(result.lastInsertRowid),name,prefix,apiKey:secret,warning:"Copy this key now. It cannot be shown again."},201);
      }
      const customerKeyDelete=path.match(/^\/api\/v2\/keys\/(\d+)$/);
      if(customerKeyDelete && method==="DELETE") {
        const result=await db.execute({sql:"UPDATE api_keys SET revoked_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=? AND revoked_at IS NULL",args:[Number(customerKeyDelete[1]),workspaceUser.workspaceId]});
        if(!result.rowsAffected) return json({error:"Active API key not found."},404);
        return json({ok:true});
      }
      if(path==="/api/v2/domains" && method==="GET") {
        const rows=await db.execute({sql:"SELECT id,domain,verification_token,verified_at,created_at FROM verified_domains WHERE workspace_id=? ORDER BY id DESC",args:[workspaceUser.workspaceId]});
        return json({domains:rows.rows.map(row=>({...row,verified:Boolean(row.verified_at)}))});
      }
      if(path==="/api/v2/domains" && method==="POST") {
        const body=await request.json().catch(()=>({}));
        const domain=clean(body.domain,253).toLowerCase().replace(/^https?:\/\//,"").replace(/\/$/,"");
        if(!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) return json({error:"Enter a valid domain name without a URL or path."},400);
        const verificationToken="sandeep-mail-verification="+b64url(crypto.getRandomValues(new Uint8Array(24)));
        try {
          const result=await db.execute({sql:"INSERT INTO verified_domains(workspace_id,domain,verification_token) VALUES(?,?,?)",args:[workspaceUser.workspaceId,domain,verificationToken]});
          return json({id:Number(result.lastInsertRowid),domain,record:{type:"TXT",host:"_sandeep-mail."+domain,value:verificationToken},verified:false},201);
        } catch { return json({error:"This domain is already registered in this workspace."},409); }
      }
      const domainVerify=path.match(/^\/api\/v2\/domains\/(\d+)\/verify$/);
      if(domainVerify && method==="POST") {
        const found=await db.execute({sql:"SELECT id,domain,verification_token FROM verified_domains WHERE id=? AND workspace_id=?",args:[Number(domainVerify[1]),workspaceUser.workspaceId]});
        const domain=found.rows[0];
        if(!domain) return json({error:"Domain not found."},404);
        const dns=await fetch("https://cloudflare-dns.com/dns-query?name="+encodeURIComponent("_sandeep-mail."+domain.domain)+"&type=TXT",{headers:{accept:"application/dns-json"}});
        if(!dns.ok) return json({error:"DNS verification lookup failed. Try again shortly."},502);
        const dnsData=await dns.json();
        const foundTxt=(dnsData.Answer||[]).some(answer=>String(answer.data||"").replace(/^"+|"+$/g,"").replace(/"/g,"")===domain.verification_token);
        if(!foundTxt) return json({verified:false,error:"TXT record not found yet. Check the host and value, then retry."},409);
        await db.execute({sql:"UPDATE verified_domains SET verified_at=COALESCE(verified_at,CURRENT_TIMESTAMP) WHERE id=? AND workspace_id=?",args:[domain.id,workspaceUser.workspaceId]});
        return json({verified:true,domain:domain.domain});
      }
      if(path==="/api/v2/unsubscribe" && method==="GET") {
        const id=Number(url.searchParams.get("id"));
        const token=clean(url.searchParams.get("token"),200);
        if(!Number.isSafeInteger(id)||id<1||!await verifyUnsubscribe(id,token,env.JWT_SECRET||"")) return new Response("Invalid unsubscribe link.",{status:400,headers:{"content-type":"text/plain; charset=utf-8"}});
        const result=await db.execute({sql:"UPDATE workspace_contacts SET status='unsubscribed',unsubscribed_at=CURRENT_TIMESTAMP WHERE id=? AND status='subscribed'",args:[id]});
        return new Response(result.rowsAffected?"You have been unsubscribed.":"This email address is already unsubscribed.",{headers:{"content-type":"text/plain; charset=utf-8"}});
      }
      if(path==="/api/v2/contacts" && method==="GET") {
        const q=clean(url.searchParams.get("q"),120);
        const rows=q
          ? await db.execute({sql:"SELECT id,email,first_name,last_name,status,consent_at,created_at FROM workspace_contacts WHERE workspace_id=? AND (email LIKE ? OR first_name LIKE ? OR last_name LIKE ?) ORDER BY id DESC LIMIT 500",args:[workspaceUser.workspaceId,"%"+q+"%","%"+q+"%","%"+q+"%"]})
          : await db.execute({sql:"SELECT id,email,first_name,last_name,status,consent_at,created_at FROM workspace_contacts WHERE workspace_id=? ORDER BY id DESC LIMIT 500",args:[workspaceUser.workspaceId]});
        return json({contacts:rows.rows});
      }
      if(path==="/api/v2/contacts" && method==="POST") {
        const body=await request.json().catch(()=>({}));
        const email=clean(body.email,254).toLowerCase();
        const firstName=clean(body.firstName,100),lastName=clean(body.lastName,100);
        if(!validEmail(email)) return json({error:"Provide a valid contact email address."},400);
        if(body.consent!==true) return json({error:"Confirm that this contact agreed to receive email from your workspace."},400);
        try {
          const result=await db.execute({sql:"INSERT INTO workspace_contacts(workspace_id,email,first_name,last_name,status,consent_at) VALUES(?,?,?,?,'subscribed',CURRENT_TIMESTAMP)",args:[workspaceUser.workspaceId,email,firstName,lastName]});
          return json({id:Number(result.lastInsertRowid),email,firstName,lastName,status:"subscribed"},201);
        } catch(error) {
          if(/unique/i.test(error.message||"")) return json({error:"This contact already exists in your workspace."},409);
          throw error;
        }
      }
      const workspaceContactDelete=path.match(/^\/api\/v2\/contacts\/(\d+)$/);
      if(workspaceContactDelete && method==="DELETE") {
        const result=await db.execute({sql:"UPDATE workspace_contacts SET status='unsubscribed',unsubscribed_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=? AND status='subscribed'",args:[Number(workspaceContactDelete[1]),workspaceUser.workspaceId]});
        if(!result.rowsAffected) return json({error:"Subscribed contact not found."},404);
        return json({ok:true,message:"Contact unsubscribed."});
      }
      if(path==="/api/v2/campaigns" && method==="GET") {
        const rows=await db.execute({sql:"SELECT id,name,subject,status,recipient_count,sent_count,failed_count,created_at,updated_at FROM workspace_campaigns WHERE workspace_id=? ORDER BY id DESC LIMIT 100",args:[workspaceUser.workspaceId]});
        return json({campaigns:rows.rows});
      }
      if(path==="/api/v2/campaigns" && method==="POST") {
        const body=await request.json().catch(()=>({}));
        const name=clean(body.name,100),subject=clean(body.subject,200);
        const htmlTemplate=typeof body.html==="string"?body.html.slice(0,100000):"";
        const from=clean(body.from,254),fromName=clean(body.fromName||"Sandeep Mail",100);
        if(!name||!subject||!htmlTemplate||!validEmail(from)) return json({error:"Campaign name, subject, HTML and a valid sender address are required."},400);
        if(body.confirm!==true) return json({error:"Review the campaign and confirm before queueing it."},400);
        if(!env.BREVO_API_KEY||!env.JWT_SECRET) return json({error:"Email delivery or unsubscribe signing is not configured."},503);
        const senderDomain=fromDomain(from);
        const verified=await db.execute({sql:"SELECT id FROM verified_domains WHERE workspace_id=? AND domain=? AND verified_at IS NOT NULL",args:[workspaceUser.workspaceId,senderDomain]});
        if(!verified.rows.length) return json({error:"Verify this sender domain in your workspace before sending."},403);
        const audience=await db.execute({sql:"SELECT id,email,first_name,last_name FROM workspace_contacts WHERE workspace_id=? AND status='subscribed' ORDER BY id ASC LIMIT 1001",args:[workspaceUser.workspaceId]});
        if(!audience.rows.length) return json({error:"Add subscribed contacts before creating a campaign."},400);
        if(audience.rows.length>1000) return json({error:"Campaigns are limited to 1,000 contacts per request."},413);
        const plan=await db.execute({sql:"SELECT plan FROM workspaces WHERE id=? AND status='active'",args:[workspaceUser.workspaceId]});
        if(!plan.rows.length) return json({error:"Workspace is not active."},403);
        const dailyLimit=plan.rows[0].plan==="free"?100:1000;
        const daily=await db.execute({sql:"SELECT COUNT(*) n FROM mail_logs WHERE workspace_id=? AND status IN ('sent','queued') AND created_at>=datetime('now','start of day')",args:[workspaceUser.workspaceId]});
        if(Number(daily.rows[0]?.n||0)+audience.rows.length>dailyLimit) return json({error:"This campaign exceeds your remaining daily sending quota."},429);
        if(!await consumeRateLimit(db,"campaign:"+workspaceUser.workspaceId,5,86400)) return json({error:"Campaign creation limit reached for today."},429);
        const created=await db.execute({sql:"INSERT INTO workspace_campaigns(workspace_id,name,subject,status,recipient_count) VALUES(?,?,?,'queued',?)",args:[workspaceUser.workspaceId,name,subject,audience.rows.length]});
        const campaignId=Number(created.lastInsertRowid);
        for(const contact of audience.rows) {
          const unsubscribeUrl="https://mail.s-d.us.ci/api/v2/unsubscribe?id="+contact.id+"&token="+await signUnsubscribe(Number(contact.id),env.JWT_SECRET);
          const values={name:[contact.first_name,contact.last_name].filter(Boolean).join(" ")||contact.email,email:contact.email,unsubscribe_url:unsubscribeUrl};
          const render=value=>value.replace(/{{\s*(name|email|unsubscribe_url)\s*}}/g,(_match,key)=>String(values[key]).replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch])));
          const html=render(htmlTemplate)+'<hr><p style="font-size:12px;color:#667085">You received this email because you agreed to receive updates. <a href="'+unsubscribeUrl+'">Unsubscribe</a></p>';
          const log=await db.execute({sql:"INSERT INTO mail_logs(recipient,sender,subject,status,delivery_status,workspace_id) VALUES(?,?,?,'queued','pending',?)",args:[contact.email,from,subject,workspaceUser.workspaceId]});
          await db.execute({sql:"INSERT INTO email_jobs(workspace_id,api_key_id,mail_log_id,campaign_id,recipient,sender,from_name,subject,html,text) VALUES(?,?,?,?,?,?,?,?,?,?)",args:[workspaceUser.workspaceId,null,Number(log.lastInsertRowid),campaignId,contact.email,from,fromName,subject,html,"To unsubscribe: "+unsubscribeUrl]});
        }
        return json({ok:true,campaignId,status:"queued",recipientCount:audience.rows.length,message:"Campaign queued. Delivery will run in the background."},202);
      }

      if(path==="/api/v2/logs" && method==="GET") {
        const rows=await db.execute({sql:"SELECT id,recipient,sender,subject,status,delivery_status,postal_message_id,error,created_at FROM mail_logs WHERE workspace_id=? ORDER BY id DESC LIMIT 100",args:[workspaceUser.workspaceId]});
        return json({logs:rows.rows});
      }
      if(path==="/api/v2/dashboard" && method==="GET") {
        const stats=await db.execute({sql:"SELECT COUNT(*) total,SUM(CASE WHEN status='sent' THEN 1 ELSE 0 END) accepted,SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) failed FROM mail_logs WHERE workspace_id=? AND created_at>=datetime('now','-30 days')",args:[workspaceUser.workspaceId]});
        const keys=await db.execute({sql:"SELECT COUNT(*) n FROM api_keys WHERE workspace_id=? AND revoked_at IS NULL",args:[workspaceUser.workspaceId]});
        const domains=await db.execute({sql:"SELECT COUNT(*) n FROM verified_domains WHERE workspace_id=? AND verified_at IS NOT NULL",args:[workspaceUser.workspaceId]});
        const plan=await db.execute({sql:"SELECT plan FROM workspaces WHERE id=?",args:[workspaceUser.workspaceId]});
        return json({stats:{...stats.rows[0],plan:plan.rows[0]?.plan||"free"},activeKeys:Number(keys.rows[0]?.n||0),verifiedDomains:Number(domains.rows[0]?.n||0),limits:{freeDailyEmails:100}});
      }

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
        const body = await request.json().catch(() => ({}));
        let publicWorkspaceId = null;
        let publicApiKeyId = null;
        if (isPublicSend) {
          const raw = request.headers.get("x-api-key") || "";
          if (!raw.startsWith("sm_live_")) return json({ error: "A valid X-API-Key header is required." }, 401);
          const prefix = raw.slice(0,24);
          const found = await db.execute({ sql: "SELECT k.id,k.key_hash,k.workspace_id,w.plan,w.status workspace_status FROM api_keys k LEFT JOIN workspaces w ON w.id=k.workspace_id WHERE k.prefix=? AND k.revoked_at IS NULL LIMIT 1", args: [prefix] });
          const row = found.rows[0];
          if (!row || !row.workspace_id || await sha256(raw) !== row.key_hash) return json({ error: "Invalid or revoked API key. Create a customer workspace API key in the developer portal." }, 401);
          if (row.workspace_status !== "active") return json({ error: "This workspace is not active." }, 403);
          if (!await consumeRateLimit(db, "api-send:" + row.id, 60, 60)) return json({ error: "API rate limit reached. Try again in one minute." }, 429);
          const requestedFrom = clean(body.from,254);
          if (!validEmail(requestedFrom)) return json({error:"A valid from email address on your verified domain is required."},400);
          const senderDomain = fromDomain(requestedFrom);
          const verified = await db.execute({sql:"SELECT id FROM verified_domains WHERE workspace_id=? AND domain=? AND verified_at IS NOT NULL",args:[row.workspace_id,senderDomain]});
          if (!verified.rows.length) return json({error:"Verify the sender domain in your workspace before sending from it."},403);
          const daily = await db.execute({sql:"SELECT COUNT(*) n FROM mail_logs WHERE workspace_id=? AND status IN ('sent','queued') AND created_at>=datetime('now','start of day')",args:[row.workspace_id]});
          publicWorkspaceId = Number(row.workspace_id);
          publicApiKeyId = Number(row.id);
          const dailyLimit = row.plan === "free" ? 100 : 1000;
          if (Number(daily.rows[0]?.n||0) >= dailyLimit) return json({error:"Daily sending limit reached for this plan."},429);
          await db.execute({ sql: "UPDATE api_keys SET last_used_at=CURRENT_TIMESTAMP WHERE id=?", args: [row.id] });
        }
        const to = clean(body.to,254);
        const template = body.template && typeof body.template === "object" && !Array.isArray(body.template) ? body.template : null;
        let subject = clean((template && template.subject) || body.subject,200);
        let html = typeof (template && template.html) === "string" ? template.html.slice(0,200000) : (typeof body.html === "string" ? body.html.slice(0,200000) : "");
        let text = typeof (template && template.text) === "string" ? template.text.slice(0,100000) : (typeof body.text === "string" ? body.text.slice(0,100000) : "");
        if (body.variables !== undefined || template) {
          try {
            const rendered = renderEmailContent({ subject, html, text, variables: body.variables || {} });
            subject = clean(rendered.subject,200);
            html = rendered.html;
            text = rendered.text;
          } catch (error) {
            return json({ error: clean(error.message,300) },400);
          }
        }
        const from = clean(body.from || env.SMTP_FROM_EMAIL || "info@s-d.us.ci",254);
        const fromName = clean(body.fromName || env.SMTP_FROM_NAME || "Sandeep Mail",100);
        if (!validEmail(to) || !validEmail(from) || !subject || (!html && !text)) return json({ error: "Provide valid recipient/from addresses, a subject, and an HTML or text body." },400);
        if (isPublicSend) {
          const log = await db.execute({sql:"INSERT INTO mail_logs(recipient,sender,subject,status,delivery_status,workspace_id) VALUES(?,?,?,'queued','pending',?)",args:[to,from,subject,publicWorkspaceId]});
          const mailLogId = Number(log.lastInsertRowid);
          const job = await db.execute({sql:"INSERT INTO email_jobs(workspace_id,api_key_id,mail_log_id,recipient,sender,from_name,subject,html,text) VALUES(?,?,?,?,?,?,?,?,?)",args:[publicWorkspaceId,publicApiKeyId,mailLogId,to,from,fromName,subject,html,text]});
          return json({ok:true,status:"queued",message:"Email accepted and queued for delivery.",jobId:Number(job.lastInsertRowid)},202);
        }
        try {
          const messageId = await sendBrevo(env,{to,from,fromName,subject,html,text});
          await db.execute({ sql: "INSERT INTO mail_logs (recipient,sender,subject,status,postal_message_id,delivery_status,workspace_id) VALUES (?,?,?,'sent',?,'pending',?)", args: [to,from,subject,messageId || null,publicWorkspaceId] });
          return json({ ok:true, message:"Accepted by Brevo for processing. This does not confirm inbox delivery.", messageId }, isPublicSend ? 202 : 200);
        } catch (e) {
          await db.execute({ sql: "INSERT INTO mail_logs (recipient,sender,subject,status,error,delivery_status,workspace_id) VALUES (?,?,?,'failed',?,'failed',?)", args: [to,from,subject,clean(e.message,500),publicWorkspaceId] });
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
  },
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(processEmailJobs(env));
  }
};