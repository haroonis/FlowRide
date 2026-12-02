// A small SMTP client for driver email alerts. It hands mail to a relay you control, such as
// OCI Email Delivery in your own Oracle tenancy: STARTTLS on 587 (or TLS on 465) with AUTH PLAIN.
// No third-party email service. The network part is supplied by the host (Workers sockets or Node).

export interface Mailer { send(to: string, subject: string, text: string): Promise<boolean> }

/** A byte stream to the mail server, supplied by the host. */
export interface Transport {
  write(data: Uint8Array): Promise<void>;
  read(): Promise<Uint8Array | null>; // null = closed
  startTls(): Promise<void>;          // upgrade this connection to TLS
  close(): void;
}
export type TlsMode = 'starttls' | 'implicit' | 'none';
export type Connect = (host: string, port: number, tls: TlsMode) => Promise<Transport>;

export interface SmtpConfig { host: string; port: number; user: string; pass: string; from: string; tls: TlsMode; heloName: string }

/** Reads SMTP_* settings. Returns null (email off) unless the relay is fully configured. */
export function smtpFromEnv(env: Record<string, unknown>): SmtpConfig | null {
  const s = (k: string) => (typeof env[k] === 'string' && env[k] !== '' ? (env[k] as string) : undefined);
  const host = s('SMTP_HOST'), user = s('SMTP_USER'), pass = s('SMTP_PASS'), from = s('MAIL_FROM');
  if (!host || !from) return null;
  const port = Number(s('SMTP_PORT') ?? 587);
  let tls = (s('SMTP_TLS') ?? (port === 465 ? 'implicit' : 'starttls')) as TlsMode;
  // Unencrypted SMTP is only ever allowed to this machine (automated tests).
  if (tls === 'none' && !/^(127\.0\.0\.1|localhost)$/.test(host)) tls = 'starttls';
  return { host, port, user: user ?? '', pass: pass ?? '', from, tls, heloName: s('SMTP_HELO') ?? 'flowride' };
}

const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (s: string) => { let out = ''; for (const b of enc.encode(s)) out += String.fromCharCode(b); return btoa(out); };
const noCrlf = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();           // stops header injection
const encodeWord = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
const validAddress = (a: string) => /^[^\s<>@,;:"]+@[^\s<>@,;:"]+\.[^\s<>@,;:"]+$/.test(a);

export function createSmtpMailer(cfg: SmtpConfig, connect: Connect): Mailer {
  return {
    async send(to, subject, text) {
      to = noCrlf(to);
      if (!validAddress(to) || !validAddress(cfg.from)) return false;
      let t: Transport | undefined;
      try {
        t = await connect(cfg.host, cfg.port, cfg.tls);
        let buf = '';
        const line = async (): Promise<string> => {
          for (;;) {
            const i = buf.indexOf('\r\n');
            if (i >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 2); return l; }
            const chunk = await t!.read();
            if (!chunk) throw new Error('SMTP connection closed');
            buf += dec.decode(chunk, { stream: true });
          }
        };
        const expect = async (code: string) => {
          let l: string;
          do { l = await line(); } while (/^\d{3}-/.test(l)); // multi-line replies
          if (!l.startsWith(code)) throw new Error(`SMTP: expected ${code}, got "${l.slice(0, 80)}"`);
        };
        const cmd = async (c: string, code: string) => { await t!.write(enc.encode(c + '\r\n')); await expect(code); };

        await expect('220');
        await cmd(`EHLO ${cfg.heloName}`, '250');
        if (cfg.tls === 'starttls') {
          await cmd('STARTTLS', '220');
          buf = '';
          await t.startTls();
          await cmd(`EHLO ${cfg.heloName}`, '250');
        }
        if (cfg.user) await cmd(`AUTH PLAIN ${b64(`\0${cfg.user}\0${cfg.pass}`)}`, '235');
        await cmd(`MAIL FROM:<${cfg.from}>`, '250');
        await cmd(`RCPT TO:<${to}>`, '25');
        await cmd('DATA', '354');
        const body = b64(text.replace(/\r?\n/g, '\r\n')).replace(/.{1,76}/g, '$&\r\n');
        const msg = [
          `From: FlowRide <${cfg.from}>`, `To: <${to}>`, `Subject: ${encodeWord(noCrlf(subject))}`,
          `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
          `Message-ID: <${crypto.randomUUID()}@${cfg.from.split('@')[1]}>`,
          'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64',
          'Auto-Submitted: auto-generated', '', body,
        ].join('\r\n');
        // base64 lines never start with '.', so no dot-stuffing is needed
        await t.write(enc.encode(msg + '\r\n.\r\n'));
        await expect('250');
        await t.write(enc.encode('QUIT\r\n')).catch(() => {});
        return true;
      } catch (e) {
        console.error('Email not sent:', (e as Error).message); // never logs the address or content
        return false;
      } finally {
        t?.close();
      }
    },
  };
}
