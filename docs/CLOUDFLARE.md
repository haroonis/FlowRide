# Hosting FlowRide on Cloudflare (free)

FlowRide's default host is **Cloudflare Workers** with a **D1** database, on the free plan. There's no server to maintain, nothing to patch, and no idle shutdowns. Every push to `main` that passes the tests deploys automatically.

## How it's set up

```
Browser ──► Cloudflare
             ├─ website files (dist/): served directly, free and not counted as Worker requests
             └─ /api/*, /.well-known/*, and the app's page addresses ──► Worker (worker/index.ts)
                                                                      └─► D1 database "flowride" (EU jurisdiction)
             Scheduled job every 15 min: privacy purge, unused-account clean-up, "confirm your lift" reminders
```

The Worker runs the same API code as the Node version (`server/core/`), and CI runs all the tests against both.

## Free-plan limits and what FlowRide uses

| Limit (free) | FlowRide |
|---|---|
| 100,000 Worker requests a day | about 30,000 on a busy Friday with 2,000 users |
| 10 ms of processing per request | a few milliseconds |
| D1: 5 million rows read and 100,000 written per day; 500 MB | tiny: data is deleted 7 days after each event |
| Worker size 3 MB | about 0.1 MB |

If a limit is ever reached, the site shows an error until midnight UTC. You're never charged on the free plan.

## One-time setup

1. Create a free account at cloudflare.com.
2. **API token:** https://dash.cloudflare.com/profile/api-tokens → *Create Token* → *Edit Cloudflare Workers* template. Under Permissions, also add **Account → D1 → Edit**. Create it and copy it.
3. **Account ID:** the 32-character code in the dashboard's address bar, or on the Workers & Pages page.
4. In GitHub (Settings → Secrets and variables → Actions), add these secrets:
   - `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`
   - `DATA_KEY` (`openssl rand -base64 32`) and `ADMIN_TOKEN` (16+ characters)
   - `CONTROLLER_NAME` and `PRIVACY_EMAIL`. `SECURITY_EMAIL` is optional.
5. Push to `main`. The *Deploy to Cloudflare* job then:
   - creates the database in the EU the first time
   - sets up its tables
   - uploads the site
   - copies your secrets to Cloudflare (piped straight across, never written to disk)
   - checks the live site

The address appears in the job summary as `https://flowride.<your-subdomain>.workers.dev`.

If the first deploy says you need a **workers.dev subdomain**, open *Workers & Pages* in the dashboard once and choose a subdomain, then re-run the job.

## Email alerts (optional)
See [EMAIL.md](EMAIL.md). Add the `SMTP_*` and `MAIL_FROM` secrets and re-run the deploy.

## Your own domain (optional)
Add the domain to Cloudflare (free), then go to *Workers & Pages → flowride → Settings → Domains & Routes → Add custom domain*.

## Privacy
- The D1 database is created with `--jurisdiction eu`, so data is stored and processed only in EU data centres. The UK recognises EU data protection as adequate.
- Cloudflare is named as the hosting provider in the privacy notice (`HOSTING_PROVIDER` in `wrangler.jsonc`). Its standard Data Processing Addendum covers international transfers, including UK requirements.
- Phone numbers are still encrypted with your own `DATA_KEY` before they reach the database, so Cloudflare stores only ciphertext.
- Rate limits store only keyed hashes of IP addresses, never the addresses themselves, and they expire automatically.

## Day to day
- Live logs: `npx wrangler tail`. Names and phone numbers are never logged.
- Look at the data: `npx wrangler d1 execute flowride --remote --command "SELECT id,title,starts_at FROM events"`
- Roll back a bad release: *Workers & Pages → flowride → Deployments → Rollback*.
