# FlowRide

Lift sharing for local events: Friday prayers, community days, matches, meetups.
Drivers offer spare seats, riders ask for one, and once the driver accepts, both can chat on **WhatsApp** or call to sort out pick-up.

**No app install and no account needed.** First visit is about 36 KB; after that, pages cost about 1 KB. It runs in any phone browser, can be added to the home screen, and also ships as an iPhone/Android app that wraps the same website ([mobile/](mobile/README.md)).

## How it works

1. **An organiser** creates an event at `/organisers` and posts its link in the community WhatsApp group (there's a one-tap "Share to WhatsApp group" button).
2. **A driver** signs in with email and password and sets up a lift: area, time, seats, notes. Their usual lift is remembered, and **Share again** copies a lift to another event.
3. **Lifts are hidden until confirmed.** The driver confirms the lift is still on between **24 hours and 30 minutes before** the event. Offering inside that window counts as confirming. Drivers get a reminder (push, and email if set up) when it's time. Unconfirmed lifts are never listed; riders just see "2 more drivers plan to go".
4. **A rider** picks a confirmed car and taps *Request seat*. No account is needed: riders get a private link saved on their phone.
5. **The driver** accepts on *My rides*. **Only then** do both get **WhatsApp** and **Call** buttons. Before that, nobody, not even the organiser, can see anyone's number.

Passwords never leave the phone. The browser turns them into a key with PBKDF2 (600,000 rounds), so the server stays within Cloudflare's free CPU limit, and a stolen database still needs the full work per guess. A recovery code shown at sign-up replaces email-based resets.

## Privacy (UK GDPR) in one paragraph

We collect the minimum: first name, rough area (not addresses), and a phone number. Numbers are revealed only to the matched person, only after mutual agreement. Explicit consent is collected, because attending a religious event is special-category data. Everything is **deleted automatically** `RETENTION_DAYS` (default 7) days after the event. Users can **download** or **delete** their data themselves at any time. There are no cookies, analytics, third-party fonts or scripts, so no cookie banner is needed. Full details are in [docs/GDPR.md](docs/GDPR.md).

## Run it

```bash
npm install
npm run dev                 # http://localhost:3000 with live reload (API on :3001)
ADMIN_TOKEN=secret npm run dev   # enables /organisers
```

Production:

```bash
npm run build
ADMIN_TOKEN=... CONTROLLER_NAME="..." PRIVACY_EMAIL=... npm start
```

See `.env.example` for all settings.

## Deploy

**Recommended: Cloudflare (free).** Workers + D1, with the database kept in the EU. Pushes to `main` deploy automatically after the tests pass. Setup takes about 5 minutes: [docs/CLOUDFLARE.md](docs/CLOUDFLARE.md).

The same code also runs as a normal Node server, with SQLite in a single file:
- **Docker** on any machine: `docker build -t flowride . && docker run -d -p 3000:3000 -v flowride-data:/data --env-file .env flowride`, with Caddy or nginx in front for HTTPS.
- **Oracle Cloud Always Free VM** with automatic deploys: [docs/ORACLE.md](docs/ORACLE.md). It's switched off by default; enable it with the repository variable `DEPLOY_ORACLE=true`. The 1 GB Micro VM struggles with Oracle Linux's package manager, so Cloudflare is the easier choice.

## Tests

```bash
npm run build && npm test                         # 183 tests against the Node host
FLOWRIDE_TARGET=worker npm test                   # the same tests against Cloudflare Workers (local D1)
```

| File | Covers |
|---|---|
| `api.test.mjs` | core flows, GDPR rules, validation, organiser access |
| `security.test.mjs` | UK/OWASP security: headers, CSRF/CORS, encryption at rest, brute force, injection, leaks |
| `edge.test.mjs` | names in many scripts, Arabic/Urdu digits in phone numbers, race conditions, deletions mid-flow, UK clock changes, load |
| `e2e.test.mjs` | the full driver → rider → WhatsApp flow on an iPhone-sized screen |
| `e2e-edge.test.mjs` | script injection, 320px screens, other time zones, offline, private mode, the native app bridge, WCAG 2.2 AA accessibility |
| `accounts.test.mjs` | driver accounts, lock-outs, recovery codes, the confirmation window, reminders, Share again, email alerts (via a fake mail relay), account deletion |
| `alerts.test.mjs` | push alerts and their signatures |
| `phone.test.mjs` | phone number parsing |

Security design and the UK good-practice checklist: [docs/SECURITY.md](docs/SECURITY.md).

CI (`.github/workflows/ci.yml`) runs the tests and builds the Android APK and iOS simulator app on every push.

## Project layout

```
server/core/  The API and all its rules (Hono): runs on Cloudflare and on Node
server/node.ts  Node host (SQLite file, serves the website)
worker/   Cloudflare Workers host (D1 database, scheduled privacy purge)
migrations/  Database schema, shared by D1 and SQLite
src/      React website (pages/, ui.tsx, native.ts = extra touches inside the mobile app)
public/   PWA manifest, service worker, icons, offline page
mobile/   Capacitor iOS + Android app that loads the website
tests/    node:test + Playwright
docs/     GDPR notes
```
