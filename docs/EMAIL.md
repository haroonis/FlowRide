# Email alerts for drivers (optional)

Drivers can get emails when someone asks for a seat, when a rider cancels, and when it's time to confirm a lift. FlowRide sends them itself (`server/core/mail.ts`) through an SMTP **relay you control**. No paid email service is involved. Until it's configured, email is simply off and alerts go by free phone push notifications.

## Why you need a relay and a domain
- Gmail, Yahoo and Outlook reject mail from a sender without a domain and proper SPF/DKIM records. A bare server can't reach inboxes.
- Oracle Cloud blocks outgoing port 25 on new tenancies, and Cloudflare Workers can't use port 25 either. FlowRide therefore hands mail to a relay on port **587** (STARTTLS) or **465** (TLS).

## Recommended: Oracle Email Delivery (in your own Oracle tenancy)
Oracle's free tier allows a limited daily volume. The trial limit is 200 emails a day, which is plenty for FlowRide. Check the current limits in your console.

1. **Get a domain.** Registrars charge a few pounds a year. Add it to Cloudflare (free DNS).
2. Oracle console → **Developer Services → Email Delivery**:
   - **Email Domains** → add your domain → add the **DKIM** record it gives you to your DNS.
   - Add the **SPF** record it shows (e.g. `v=spf1 include:eu.rp.oracleemaildelivery.com ~all`).
   - **Approved Senders** → add e.g. `alerts@yourdomain.org`.
3. **SMTP credentials:** Identity → your user → **SMTP Credentials → Generate**. Copy the username and password.
4. Note the **SMTP endpoint** for your region (Email Delivery → Configuration), e.g. `smtp.email.uk-london-1.oci.oraclecloud.com`.
5. Add a DMARC record to your DNS: `_dmarc` TXT `v=DMARC1; p=none; rua=mailto:you@yourdomain.org`.

## Turn it on
Add these GitHub secrets (Settings → Secrets and variables → Actions), then re-run the deploy:

| Secret | Example |
|---|---|
| `SMTP_HOST` | `smtp.email.uk-london-1.oci.oraclecloud.com` |
| `SMTP_PORT` | `587` |
| `SMTP_USER` | the generated SMTP username |
| `SMTP_PASS` | the generated SMTP password |
| `MAIL_FROM` | `alerts@yourdomain.org` (must be an approved sender) |

Any other standards-compliant SMTP relay you run works the same way.

## Privacy
- Emails go only to drivers, about their own lifts. Riders don't have accounts or give an email address.
- No rider names, numbers or messages are ever included. Emails say *that* something happened and link back to FlowRide.
- Drivers can switch email alerts off on their Account page.
- Addresses and recipient lists are never logged.
