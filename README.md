# Sandeep Mail

Sandeep Mail is an open-source, self-hosted email dashboard by **Sandeep Developments**. This repository contains the first application foundation: a private admin dashboard, Postal HTTP API integration, SQLite activity logs, reusable HTML templates, and Docker deployment.

## Project URLs

- Dashboard: https://mail.s-d.us.ci
- API host (planned reverse-proxy route): https://api.mail.s-d.us.ci

## Current features

- Private admin sign-in configured through environment variables
- Dashboard counters and recent activity
- Send HTML and plain-text email through a Postal server API
- Track Postal delivery, delay, held, failure and bounce events through a protected webhook endpoint
- SQLite persistence for send attempts and templates
- Create, delete and load reusable HTML templates with prompted `{{variable}}` substitution
- Search and filter email activity with pagination; export up to 5,000 recent records as CSV
- Create, list and revoke API keys; only SHA-256 hashes are stored
- Server-side API endpoint at `POST /api/v1/emails` with `X-API-Key` authentication and rate limiting
- Docker image and Compose configuration
- Basic request rate limiting, security headers, input limits, and JWT session expiry

## Quick start

Requirements: Docker Engine and Docker Compose plugin.

```bash
cp .env.example .env
```

Edit `.env` and set:
- `JWT_SECRET`: at least 32 characters of random secret material
- `ADMIN_EMAIL` and `ADMIN_PASSWORD`: your private admin credentials
- `POSTAL_BASE_URL`: your HTTPS Postal server URL
- `POSTAL_API_KEY`: a Postal server API key
- `POSTAL_WEBHOOK_SECRET`: a random secret of at least 32 characters for the legacy Postal webhook URL
- `DEFAULT_FROM_EMAIL`: a sender address configured and verified in Postal

Start:

```bash
docker compose up -d --build
```

Open http://localhost:3000. Check health at http://localhost:3000/health.

## API usage

Create an API key from the dashboard's **API keys** section. The full secret is shown only once. Store it in a backend environment variable or secret manager; never put it in browser JavaScript, mobile app bundles, public repositories, or client-side code.

Example request:

```bash
curl -X POST https://mail.s-d.us.ci/api/v1/emails \
  -H "Content-Type: application/json" \
  -H "X-API-Key: sm_live_YOUR_SECRET" \
  -d '{"to":"recipient@example.com","subject":"Hello","html":"<h1>Hello</h1>"}'
```

The API currently supports one recipient per request and accepts `to`, `subject`, optional `from`, optional `fromName`, and either `html` or `text`. API keys can be revoked from the dashboard. A revoked key stops working immediately.

## Postal integration

The application calls Postal's message endpoint at `/api/v1/send/message` and authenticates using the `X-Server-API-Key` header. The application records whether Postal accepted or rejected the request. **Accepted by Postal does not mean delivered to the recipient's inbox.** Use Postal's own delivery events and logs for final delivery/bounce status.

## Postal delivery webhooks (legacy Postal server)

Set a long random value for `POSTAL_WEBHOOK_SECRET` in `.env` (for example, generate one with `openssl rand -hex 32`). Configure your Postal server's webhook destination as:

```
https://mail.s-d.us.ci/webhooks/postal/YOUR_POSTAL_WEBHOOK_SECRET
```

Subscribe that endpoint to the legacy Postal events `MessageSent`, `MessageDelayed`, `MessageDeliveryFailed`, `MessageHeld`, and `MessageBounced`. Postal's legacy delivery payload contains the message's RFC `message_id`, which Sandeep Mail matches to the ID returned by the send API. The dashboard then distinguishes accepted requests from actual delivery events.

The legacy Postal webhook documentation does not describe signed webhook headers. Sandeep Mail therefore requires a high-entropy secret in the HTTPS endpoint path and compares it in constant time. Keep the URL private, do not paste it into public issues or chats, and configure your reverse proxy/access logs not to retain the secret-bearing path. This integration is for the legacy Postal webhook format; it is not the newer Standard Webhooks format.

Existing databases are migrated automatically to add delivery fields. Webhook event hashes prevent identical retries from being applied twice, and event timestamps prevent older delivery updates from overwriting newer states.

## Domain and deployment notes

Put the dashboard behind an HTTPS reverse proxy and point `mail.s-d.us.ci` to that proxy. The API currently lives under the same app origin at `/api/*`; `api.mail.s-d.us.ci` can be routed to the same service later if desired. Do not expose the container directly to the public internet without HTTPS.

Public email delivery requires a real mail host that permits outbound SMTP, a stable public IP, correct PTR/reverse DNS, SPF, DKIM and DMARC, plus careful reputation and abuse management. A free web-app host or Cloudflare Worker is not a substitute for an SMTP-capable mail server. Postal itself is separate infrastructure and is not bundled in this Compose file.

## Important limitations in this first version

- Single administrator account; no public signup or multi-tenant user management yet.
- No inbound mailbox hosting or IMAP/POP3.
- The activity status means Postal accepted/rejected the API request, not confirmed recipient delivery.
- Template content is inserted into the compose form; review the recipient, subject and HTML before sending. Placeholder values are HTML-escaped. No template is sent automatically.
- Configure backups for the persistent Docker volume.

## License

The application code in this repository is provided under the MIT License. Postal is a separate project with its own license and deployment requirements.
