# Configuration

All configuration is through environment variables in the MCP server
process. Credentials are held in memory only: they are never written to
connection metadata, logs, or tool outputs. Never commit a real `.env`.

Each API adapter's credentials bind to **one** connection. A second
connection for the same CMS fails closed instead of silently sharing the
same site/store. Per-connection credential configuration is future work.

## General

| Variable | Default | Purpose |
| --- | --- | --- |
| `LOG_LEVEL` | `info` | Set to `error` to suppress info diagnostics. Logs are structured JSON on stderr with an allowlisted field set; secrets and page content are never logged. |
| `PORT` | `3000` | HTTP gateway port (service entrypoint only). Must be 0–65535. |
| `MCP_GATEWAY_TOKEN` | unset | Optional bearer token for the loopback HTTP gateway. Empty means not configured. The gateway binds to `127.0.0.1` and rejects non-loopback clients, hosts, and origins regardless. |
| `LOCALAPPDATA` / `XDG_DATA_HOME` | OS default | Base directory for connection metadata and browser profiles (`universal-cms-agent/` under it). |

## Squarespace

| Variable | Required | Purpose |
| --- | --- | --- |
| `SQUARESPACE_BROWSER_PROFILE_DIR` | no | Absolute path for the legacy persistent Chromium profile. Must be outside the project directory. Per-connection profiles live under the data directory. Login is manual in the visible browser; no Squarespace password is ever given to the server. |
| `SQUARESPACE_API_KEY` | commerce tools only | Commerce API key. Grant read-only Products/Inventory/Orders/Discounts only. |
| `SQUARESPACE_SITE_ID` | commerce tools only | Site ID the API key belongs to; calls fail closed on mismatch. |

## WordPress

| Variable | Required | Purpose |
| --- | --- | --- |
| `WORDPRESS_SITE_URL` | yes | Site URL. Must be `https` (`http` only for localhost, because Basic auth would otherwise send the application password in cleartext). No embedded credentials. |
| `WORDPRESS_USERNAME` | yes | WordPress username. |
| `WORDPRESS_APPLICATION_PASSWORD` | yes | Application Password (Users → Profile → Application Passwords), not the account password. Use a least-privilege user. |

## Wix

| Variable | Required | Purpose |
| --- | --- | --- |
| `WIX_API_KEY` | yes | Wix API key with the narrowest scopes for CMS collections/items. |
| `WIX_SITE_ID` | yes | Target site ID; identity is verified before use. |
| `WIX_ACCOUNT_ID` | no | Account ID when the key requires it. |

Wix mutations write only into draft shadow collections; there is no Wix
publish tool.

## Webflow

| Variable | Required | Purpose |
| --- | --- | --- |
| `WEBFLOW_API_TOKEN` | yes | Site API token (Data API v2) with CMS read/write scopes only. |
| `WEBFLOW_SITE_ID` | no | Pin the site; must match a site the token can access, ambiguity fails closed. |

## Shopify

| Variable | Required | Purpose |
| --- | --- | --- |
| `SHOPIFY_STORE_DOMAIN` | yes | Permanent `*.myshopify.com` domain. The token is only ever sent to that domain. |
| `SHOPIFY_ADMIN_API_ACCESS_TOKEN` | yes | Admin API access token from a custom app. Grant only the scopes you need (products/content read+write for draft operations). |
| `SHOPIFY_ACCESS_TOKEN` | no | Alias accepted for the token above. |
| `SHOPIFY_API_VERSION` | `2025-10` | Admin API version override. |

Price, inventory, checkout, theme, and delete operations are not
implemented and are refused explicitly.

## Security notes

- Prefer a dedicated least-privilege user/app per CMS; revoke tokens you
  no longer use. Disconnecting a connection closes local state only — it
  does not revoke API tokens server-side.
- Adapter HTTP clients use bounded timeouts, refuse redirects with
  credentials attached, never retry blindly on HTTP 429, and never echo
  provider response bodies in errors.
- Publishing always requires a separate explicit approval bound to the
  connection, target, and payload.
