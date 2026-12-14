---
name: Check-in Gateway
description: Use the Check-in Gateway plugin to inspect configured relay sites and accounts, refresh their personal balances and check-in status, read the reward ledger, discover upstream models, probe compatibility, or perform explicitly requested real daily check-ins. It supports owner-configured New API / One API family sites and custom same-origin POST check-in routes. Treat status refresh and probing as read-only; a check-in consumes a real site request and must be explicitly requested. Never ask for, repeat, export, or infer secret values; the plugin stores account credentials in AiCode's encrypted secret store. Do not attempt to evade a CAPTCHA, Turnstile, access control, or site rate limit; stop and ask the user to complete supported verification manually.
---

# Check-in Gateway

Use the Check-in Gateway tools only for sites and accounts configured by the user. The plugin offers a local dashboard, encrypted per-account credentials, multiple sites and accounts, read-only status checks, balance and model refresh, an auditable reward ledger, import/export, and a local-process schedule. Sign-in and model API keys are separate secrets; never substitute an `sk-` model key for a Sub2API panel token.

## Tools

- `plugin__local_checkin-gateway__state` reads the redacted dashboard and never returns credentials.
- `plugin__local_checkin-gateway__probe` verifies panel authorization and reads the configured check-in status without submitting a claim.
- `plugin__local_checkin-gateway__checkin` uses status-first, site-specific handling. Refresh-token JSON `{ "access_token": "...", "refresh_token": "..." }` is stored encrypted and rotated atomically when Sub2API returns an expired-token error.
- `plugin__local_checkin-gateway__refresh` fetches account identity, balance, quota conversion, and check-in status.
- `plugin__local_checkin-gateway__models` fetches and caches upstream model names using an independently configured model API key. A user must explicitly opt in each account to the loopback gateway in the configuration page.
- A site must be named explicitly; the check-in tool never implies an all-sites run. Call it only when explicitly requested. It verifies authorization before any claim, skips accounts whose site confirms today's status, and skips unknown site contracts. A configured retry applies only to HTTP 429, never to an ambiguous network failure. Xingchi, AI福利站, and other recognized Sub2API variants use their matching status and claim contract. OpenMinds is a daily balance top-up: query-only refresh reports balance and whether today's claim is complete; on the user's explicit check-in request, the plugin submits the official claim once when a positive amount is available, verifies the updated balance/status, and does not record the top-up as an earned reward. The in-process auto-check-in schedule may submit one daily top-up only when the user enabled that schedule.
- `plugin__local_checkin-gateway__gateway` reads local relay status or starts/stops the loopback-only OpenAI-compatible gateway. It only uses accounts the user explicitly routed with a separate model API key. Key copying and rotation remain manual dashboard actions.

## Operational boundaries

- The user must explicitly configure each site, account and endpoint. No defaults target third-party accounts.
- HTTP/HTTPS requests use the exact user-configured site origin. Per-site custom check-in paths cannot change origin.
- Each site offers a manual dashboard-only login-state import. Users log in and complete CAPTCHA/Turnstile themselves in AiCode's built-in browser, explicitly click capture, approve any host tool requests, review the verified account ID, then confirm saving. Capture is restricted to an exact matching origin and known login fields in local/session storage plus script-readable Cookie; HttpOnly-only and unsupported authentication must use manual authorization or website check-in. Never capture other origins, passwords, unrelated storage, or model API keys. The regular browser-open action only opens a tab and does not capture anything.
- Login-state import verifies the profile with read-only requests, never claims check-ins, and keeps credentials only in runtime memory for at most five minutes before confirmation. Saving revalidates the account and encrypts the credential using host.secrets; cancellation, identity mismatch, expired previews and validation failures leave existing authorization intact. Captured credentials are not exposed to AI tools or returned in preview/state output. Guide users to the dashboard instead of invoking browser extraction from chat. Login state is not a model API key; importing a matching account preserves its independent model key and routing settings.
- Remote HTTP site base URLs are rejected; HTTPS is required, with HTTP allowed only for loopback development. The optional relay accepts upstream HTTPS URLs only and binds to 127.0.0.1.
- Automatic check-in is disabled by default. When enabled, the in-process scheduler runs only while the AiCode runtime process is active; Android background delivery after the app/process is stopped is not promised.
- Credentials are encrypted with `host.secrets`; application configuration, balances, logs and ledger are stored in the plugin's private `data://` directory. Unencrypted backups omit secrets. Credential-inclusive backups must be protected with the export passphrase.
- Report actual operation outcomes. Never claim an unconfirmed reward, a reliable daily background execution, or a successful check-in based on an HTTP status alone if the response explicitly reports failure.
