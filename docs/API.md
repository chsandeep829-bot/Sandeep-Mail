# Sandeep Mail transactional email API

Base URL: https://mail.s-d.us.ci

Use a **workspace API key** from the customer Developer Portal. Keep it in your server-side environment (for example, SANDEEP_MAIL_API_KEY). Never put it in browser JavaScript, a mobile app, a public repository, or a client-side environment variable.

## 1. One-time setup

1. Register and verify your Sandeep Mail workspace at https://mail.s-d.us.ci/portal.html.
2. Add a sender domain in **Sender domains** and publish the displayed TXT ownership record.
3. Complete sender authentication setup with Brevo for that domain (SPF/DKIM and recommended DMARC).
4. Create an API key in **API keys** and copy it immediately. It is shown only once.
5. Store the key in your application's backend secret manager as SANDEEP_MAIL_API_KEY.

The key is scoped to the workspace that created it. Revoke it from the portal if it is exposed.

## 2. Send a transactional email

Endpoint: POST /api/v1/emails

Headers:
- X-API-Key: sm_live_...
- Content-Type: application/json

Required JSON fields:
- from: sender address on a domain verified in this workspace.
- to: one recipient email address per request.
- subject: email subject (max 200 characters).
- html or text: at least one body format.

Success returns HTTP 202 with status: "queued". This means Sandeep Mail accepted the job into its queue; it is not proof of inbox delivery.

### Node.js example

~~~js
const response = await fetch("https://mail.s-d.us.ci/api/v1/emails", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-API-Key": process.env.SANDEEP_MAIL_API_KEY
  },
  body: JSON.stringify({
    from: "accounts@your-verified-domain.com",
    to: user.email,
    subject: "Welcome to Example",
    html: "<h1>Welcome!</h1><p>Your account has been created.</p>",
    text: "Welcome! Your account has been created."
  })
});

const result = await response.json();
if (!response.ok) throw new Error(result.error || "Email request failed");
console.log(result.jobId, result.status);
~~~

## 3. Use reusable inline templates and variables

Pass template with a subject and HTML/text body, plus a variables object. Use {{variable_name}} placeholders. Variable values are automatically HTML-escaped in the HTML body; subject and plain-text substitutions remain plain text. Missing variables, unsupported value types, excessive variables, and subject line breaks are rejected.

~~~json
{
  "from": "accounts@your-verified-domain.com",
  "to": "customer@example.com",
  "template": {
    "subject": "Reset your Example password",
    "html": "<h1>Hello {{name}}</h1><p>Use the secure link below to reset your password.</p><p><a href=\"{{reset_url}}\">Reset password</a></p><p>This link expires in {{expiry_minutes}} minutes.</p>",
    "text": "Hello {{name}}. Reset your password: {{reset_url}}. This link expires in {{expiry_minutes}} minutes."
  },
  "variables": {
    "name": "A customer",
    "reset_url": "https://example.com/reset?token=ONE_TIME_TOKEN",
    "expiry_minutes": 30
  }
}
~~~

Use the same endpoint and headers as above. The example reset URL must be generated and validated by **your own authentication backend**. Sandeep Mail delivers the message; it does not create user accounts, issue password-reset tokens, authenticate users, or reset passwords in your application.

## 4. Common transactional email workflows

| Event in your app | Suggested email |
|---|---|
| User creates an account | Welcome / verify-email link |
| User requests password recovery | Password-reset link |
| User signs in from a new device | Login/security alert |
| User enables two-step verification | OTP or security-code email |
| Customer places an order | Order confirmation |
| Payment provider confirms payment | Payment receipt |
| Subscription changes | Plan or billing notification |
| Support ticket is created | Ticket confirmation |

For verification, password-reset and OTP flows, generate short-lived, single-use tokens in your own backend. Do not send passwords or long-lived authentication tokens by email. Do not mark an account as verified or a payment as completed just because the email API returned 202.

## 5. API responses and limits

- 202: queued successfully; check activity/webhook events for later status.
- 400: invalid request, missing required fields, or invalid template variables.
- 401: missing, invalid, or revoked API key.
- 403: sender domain is not verified for this workspace, or workspace is inactive.
- 429: per-key rate limit or daily workspace quota reached.
- 502: provider error.
- One recipient per transactional API request. For consent-based bulk email, use the customer campaign API and subscribed workspace contacts.
- The current free workspace limit is 100 accepted sends/day; paid-tier limits are currently configured by the service operator, not self-service billing.
- API key requests are rate-limited to 60 requests/minute per key. The workspace daily quota also applies.

## 6. Security checklist

- Keep the API key on your server only.
- Use HTTPS and a verified sender domain.
- Generate reset/verification/OTP tokens in your own application; store only token hashes where practical.
- Make reset tokens short-lived and single-use.
- Do not send passwords, payment card data, or sensitive authentication secrets in email.
- Use transactional messages only for users who requested or reasonably expect them; obtain consent for marketing campaigns and provide unsubscribe controls.
- Treat a queued response as acceptance, not delivery.
- Rotate a key immediately if it may have been exposed.
