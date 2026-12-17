# Sandeep Mail

Sandeep Mail is an email delivery dashboard and API by **Sandeep Developments**.

- Admin dashboard: https://mail.s-d.us.ci
- Customer developer portal: https://mail.s-d.us.ci/portal.html
- API: https://mail.s-d.us.ci/api
- Runtime: Cloudflare Workers
- Database: Turso (libSQL over HTTP)
- Outgoing delivery: Brevo HTTPS API
- Static dashboard: Cloudflare Workers Assets

## Multi-user SaaS platform (not a single-user mail app)

Sandeep Mail is designed for **multiple independent customers and workspaces**. It is not limited to one user or one business. Each customer can create their own account through the public registration form, verify their email address, sign in, and manage a separate workspace.

- **Customer accounts:** Any eligible user can register with their own email and password. Registration creates that user's workspace; it does not create another administrator.
- **Workspace isolation:** Customer API keys, sender-domain records, contacts, campaigns, email activity and usage are scoped to the authenticated workspace. One customer's workspace data is not intended to be visible to another customer.
- **Shared sign-in page:** The root login page is the common entry point. The configured `ADMIN_EMAIL` and `ADMIN_PASSWORD` sign in to the administrator area; registered customer credentials sign in to their customer workspace. Admin and customer sessions/permissions are distinct.
- **Administrator:** The administrator account is provisioned from deployment secrets. Public registration does not grant administrator access.
- **Customer onboarding:** Registration, email verification, resend-verification and password-reset flows are available from the login page.

The configured administrator is one privileged operator account, while the customer side supports multiple registered users and workspaces. This distinction does not mean the email service is restricted to one customer.

## Cloudflare deployment

Docker is not required for the Cloudflare deployment. The old Express/SQLite/Docker files are retained temporarily as a migration reference; they are not used by `worker.js`.

### Runtime architecture

- Cloudflare Workers runs the API and serves the static dashboard.
- A one-minute Cron Trigger drains a durable Turso-backed email job queue, retries transient provider failures up to three attempts, and recovers stale jobs.
- Turso stores admin email activity, API key hashes, templates and consent-based audience contacts.
- Brevo HTTPS API sends outgoing email.
- The sender defaults to `Sandeep Mail <info@s-d.us.ci>`.
- No Cloudflare D1 database is used.
- R2 and Queues are not required by this initial deployment. Add them later only when attachment storage and asynchronous sending are implemented.

### Required GitHub repository Actions secrets

The deployment workflow reads these secrets and transfers the runtime values to Cloudflare Worker secrets:

| Secret | Purpose |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Deploy Worker and manage Worker secrets |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account |
| `TURSO_DATABASE_URL` | Turso database URL |
| `TURSO_AUTH_TOKEN` | Turso database auth token |
| `BREVO_API_KEY` | Brevo transactional email API key |
| `BREVO_WEBHOOK_SECRET` | Optional shared secret for authenticated Brevo delivery webhooks |
| `ADMIN_EMAIL` | Private dashboard administrator email |
| `ADMIN_PASSWORD` | Private dashboard administrator password |
| `JWT_SECRET` | At least 32 characters of random secret material |

The existing SMTP secrets may remain in GitHub, but the Worker uses the Brevo HTTPS API. `SMTP_PASS` is an SMTP credential and is **not** used as a Brevo API key.

### Turso setup

Create a Turso database, then add `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` to GitHub Actions repository secrets. The workflow applies the idempotent SQL migrations for the base schema, reusable templates, audience contacts, campaigns and multi-tenant accounts before deployment.

To apply the schema manually from a trusted local environment:

```bash
npm install
TURSO_DATABASE_URL='libsql://your-db.turso.io' TURSO_AUTH_TOKEN='your-token' npm run db:migrate
```

Never commit tokens or put them in frontend code.

### Brevo setup

Create a **Brevo API key** (not the SMTP password) and save it as `BREVO_API_KEY`. Verify `s-d.us.ci` and the sender address `info@s-d.us.ci` in Brevo. Publish the SPF, DKIM and DMARC DNS records that Brevo provides in Cloudflare DNS.

A successful Brevo API response means the provider accepted the request; it does not prove delivery to the recipient's inbox. Delivery/bounce event webhooks are a separate follow-up integration.

### Deploy

Push to `main` or manually run **Deploy Sandeep Mail to Cloudflare Workers** from GitHub Actions. The workflow runs tests, applies the Turso schema, writes runtime secrets to the Worker and deploys with Wrangler.

The Cloudflare API token needs permission to edit Workers and manage Worker secrets for the selected account. The custom domain `mail.s-d.us.ci` must be in the same Cloudflare account and available for Worker custom-domain routing.

### Transactional emails for customer applications

Every customer workspace can create its own secret API key in the Developer Portal. Store it server-side as `SANDEEP_MAIL_API_KEY`; never put it in browser JavaScript, Android/iOS application bundles, or public source code.

The `POST /api/v1/emails` endpoint supports direct subject/body content and inline reusable templates using `template.subject`, `template.html`, `template.text`, and a `variables` object. Variable values are HTML-escaped in HTML output. A missing variable or invalid variable value is rejected. API keys are limited to 60 requests per minute, and workspace daily quotas still apply.

This supports email delivery for account-created/welcome messages, verification links, password-reset links, OTP/security notifications, order confirmations, receipts and support notifications. **The integrating application must create and validate its own one-time verification/reset/OTP tokens and perform its own account/payment logic.** Sandeep Mail is the delivery service, not an identity provider or payment verifier.

Full examples and response details: [Transactional API documentation](docs/API.md).

### Sending to one recipient vs multiple recipients

`POST /api/v1/emails` is the transactional send endpoint and currently accepts **one `to` email address per request**. This is a per-request limit, not a one-user account limit: every registered customer/workspace can create its own API key and call this endpoint independently. The sender (`from`) must belong to a domain verified in that same workspace.

Example (replace the placeholders with the customer's own API key, verified sender address and recipient):

```bash
curl -X POST https://mail.s-d.us.ci/api/v1/emails \\
  -H "Content-Type: application/json" \\
  -H "X-API-Key: sm_live_YOUR_WORKSPACE_API_KEY" \\
  -d '{"from":"hello@your-verified-domain.com","to":"recipient@example.com","subject":"Hello","html":"<h1>Hello</h1>"}'
```

For sending to a **list of recipients**, first add consented contacts to the customer's workspace using `POST /api/v2/contacts`, then create a campaign using `POST /api/v2/campaigns`. The campaign sends to the workspace's subscribed contacts (up to 1,000 per campaign in this release), adds unsubscribe links, and queues delivery. Campaign creation requires a customer session, a verified sender domain, and explicit `confirm: true`.

Example campaign request (send to the subscribed contacts already stored in that workspace):

```bash
curl -X POST https://mail.s-d.us.ci/api/v2/campaigns \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer YOUR_CUSTOMER_SESSION_TOKEN" \\
  -d '{"name":"Product update","from":"hello@your-verified-domain.com","subject":"Our latest update","html":"<h1>Hello {{name}}</h1><p>Here is our update.</p>","confirm":true}'
```

This release does not accept a `to` array on `/api/v1/emails`; use workspace campaigns for a consent-based multi-recipient send.

### Customer workspace API (multi-user)

- `POST /api/v2/auth/register` — create a customer account and workspace; sends an email verification link.
- `GET /api/v2/auth/verify-email?token=...` — verify the account email.
- `POST /api/v2/auth/login` — sign in after email verification.
- `POST /api/v2/auth/resend-verification` — send a fresh email-verification link.
- `POST /api/v2/auth/forgot-password` and `POST /api/v2/auth/reset-password` — one-time password recovery links.

Customer registration, login, verification, resend and password recovery endpoints have persistent IP-based rate limits stored in Turso.
- `GET /api/v2/me` — current customer and workspace.
- `GET/POST /api/v2/keys` and `DELETE /api/v2/keys/:id` — workspace-scoped API keys.
- `GET/POST /api/v2/domains` — add sender domains and obtain a TXT ownership record.
- `POST /api/v2/domains/:id/verify` — verify the TXT record.
- `GET/POST /api/v2/contacts` and `DELETE /api/v2/contacts/:id` — workspace-owned contacts; adding a contact requires explicit consent.
- `GET/POST /api/v2/campaigns` — workspace-owned campaigns. Campaigns are queued through the same background delivery worker, include signed unsubscribe links, and are capped by the workspace daily quota.
- `GET /api/v2/dashboard` and `GET /api/v2/logs` — workspace-only usage and email activity.
- `POST /webhooks/brevo` — authenticated delivery/bounce event ingestion; configure the `x-sandeep-webhook-secret` header using the `BREVO_WEBHOOK_SECRET` secret.

Public API sends and customer campaigns are queued and return HTTP 202. Customer contact lists and campaigns are isolated by workspace; the admin-only legacy contact/campaign tables remain separate. Campaign recipients must be subscribed with recorded consent, and every campaign message includes a signed unsubscribe link. Public API sends The Cron Trigger processes up to 10 jobs each minute and retries provider failures up to three attempts. Configure Brevo transactional events (`delivered`, `hardBounce`, `softBounce`, `blocked`, `spam`, `deferred`, `invalid`) as individual webhook events. Configure the webhook to send the custom header `x-sandeep-webhook-secret`; the Worker rejects unauthenticated webhook requests. Event matching uses the Brevo `message-id` field.

Customer portal: `https://mail.s-d.us.ci/` (shared login/register page). The legacy `/portal.html` path may remain available for older links.

The free workspace currently has a conservative 100 accepted-send requests/day limit; higher-tier workspaces currently have a 1,000/day cap configured in the Worker. There is not yet a self-service payment/subscription checkout, so plan upgrades are not sold or activated automatically. Customer API keys can send only from a sender domain verified in that workspace. Ownership verification is separate from Brevo's own sender/domain authentication: customers must also verify/configure their domain with Brevo (or the configured provider) and publish its SPF/DKIM/DMARC records before production sending. The existing admin dashboard and legacy admin API keys remain separate from customer workspaces.

### Current Worker endpoints

- `GET /health`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `GET/POST /api/keys`
- `DELETE /api/keys/:id`
- `GET /api/dashboard`
- `POST /api/send` (admin session)
- `POST /api/email/test` (admin session; requires explicit `confirm: true`)
- `POST /api/v1/emails` (X-API-Key)
- `GET/POST /api/contacts` (admin audience management; adding requires explicit consent)
- `DELETE /api/contacts/:id` (unsubscribe a contact)
- `GET/POST /api/templates`
- `DELETE /api/templates/:id`
- `GET /api/logs`
- `GET /api/logs/export`

## Data migration warning

The previous Express application stored data in a local SQLite file (usually `data/sandeep-mail.db` or a Docker volume). Creating a Turso database does **not** automatically copy that SQLite data. Keep a backup of the old database and import it before retiring the old host. The importer preserves mail logs, templates, API key hashes and legacy webhook event hashes; it does not export plaintext API keys.

After downloading a consistent copy of the SQLite file to a trusted machine, install dependencies, apply the Turso schema, then run:

```bash
TURSO_DATABASE_URL='libsql://your-db.turso.io' TURSO_AUTH_TOKEN='your-token' npm run db:migrate
TURSO_DATABASE_URL='libsql://your-db.turso.io' TURSO_AUTH_TOKEN='your-token' npm run db:import-sqlite -- ./sandeep-mail.db
```

The importer uses `INSERT OR IGNORE` and retains existing IDs, so rerunning it will not duplicate already imported rows. Do not expose the database file or Turso token.

## Legacy deployment

`server.js`, `Dockerfile` and `docker-compose.yml` are retained temporarily for reference and rollback. They are not part of the Cloudflare Worker deployment. Do not run the legacy Express server and Worker against the same database without a deliberate migration plan.

## Security notes

- Keep all credentials in GitHub Actions secrets / Cloudflare Worker secrets.
- Do not expose API keys in browser code.
- Use a unique, high-entropy `JWT_SECRET` and a strong admin password.
- Use only verified sender domains and consent-based mailing lists.
- Do not send bulk mail to purchased or scraped lists.
