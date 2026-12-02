// Driver accounts, the "confirm your lift" window, reminders, re-sharing and email alerts.
// Uses the real window (24 hours to 30 minutes before the event).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { startServer, fakeKey, rider, ADMIN } from './helpers.mjs';

let s, smtp, mails = [], pushes = [];
const H = 3600_000;

// A fake mail relay that records every message (plain SMTP, local only).
function fakeSmtp() {
  return net.createServer(sock => {
    let buf = '', data = null, from = '', to = [];
    sock.on('error', () => {}); // the client may close right after QUIT
    sock.write('220 fake ESMTP\r\n');
    sock.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data !== null) {
          if (line === '.') { mails.push({ from, to, raw: data }); data = null; sock.write('250 queued\r\n'); } else data += line + '\n';
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO') sock.write('250-fake\r\n250 AUTH PLAIN\r\n');
        else if (cmd === 'AUTH') sock.write(Buffer.from(line.slice(11), 'base64').toString() === '\0relay-user\0relay-pass' ? '235 ok\r\n' : '535 bad\r\n');
        else if (cmd === 'MAIL') { from = line; sock.write('250 ok\r\n'); }
        else if (cmd === 'RCPT') { to.push(line); sock.write('250 ok\r\n'); }
        else if (cmd === 'DATA') { data = ''; sock.write('354 go\r\n'); }
        else if (cmd === 'QUIT') { sock.end('221 bye\r\n'); }
        else sock.write('500 ?\r\n');
      }
    });
  });
}
const bodyOf = m => Buffer.from(m.raw.split('\n\n').slice(1).join('').replace(/\s/g, ''), 'base64').toString();
const header = (m, h) => (m.raw.match(new RegExp(`^${h}: (.*)$`, 'mi')) ?? [])[1];

before(async () => {
  smtp = fakeSmtp(); await new Promise(r => smtp.listen(0, '127.0.0.1', r));
  const push = http.createServer((req, res) => { pushes.push(req.url); res.writeHead(201); res.end(); });
  await new Promise(r => push.listen(0, '127.0.0.1', r));
  s = await startServer({
    CONFIRM_OPENS_HOURS: '24', CONFIRM_CLOSES_MINUTES: '30', RATE_LIMIT: '1000',
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_TLS: 'none', SMTP_USER: 'relay-user', SMTP_PASS: 'relay-pass', MAIL_FROM: 'alerts@flowride.example',
    PUSH_TEST_HOST: `127.0.0.1:${push.address().port}`,
  });
  s.pushBase = `http://127.0.0.1:${push.address().port}`;
  s._push = push;
});
after(async () => { await s?.stop(); smtp?.close(); s?._push?.close(); });

let n = 0;
const uniq = () => ++n;
async function signup(over = {}) {
  const i = uniq();
  const body = { email: `Driver${i}@Example.org`, key: fakeKey(), name: `Driver ${i}`, phone: `07700 6${String(10000 + i).slice(-5)}`, consent: true, adult: true, ...over };
  const r = await s.api('POST', '/api/auth/signup', body);
  return { ...r, body, session: r.json?.session };
}
const event = async (inMs, title = 'Test event') => (await s.api('POST', '/api/admin/events', { title, venue: 'Venue', starts_at: new Date(Date.now() + inMs).toISOString() }, ADMIN)).json;
const moveEvent = (id, inMs) => { const db = s.db(); db.prepare('UPDATE events SET starts_at = ? WHERE id = ?').run(new Date(Date.now() + inMs).toISOString(), id); db.close(); };
const offerBody = { area: 'Timperley', depart_time: '12:30', seats: 3, notes: 'Can pick up on the A56' };
const waitFor = async (pred, ms = 5000) => { for (let t = 0; t < ms; t += 50) { if (pred()) return true; await new Promise(r => setTimeout(r, 50)); } return false; };

describe('Sign up, sign in, sign out', () => {
  test('sign-up returns a session and a recovery code; email is case-insensitive and unique', async () => {
    const a = await signup();
    assert.equal(a.status, 201);
    assert.match(a.session, /^s\./);
    assert.match(a.json.recovery_code, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
    assert.equal(a.json.user.email, a.body.email.toLowerCase());
    const dup = await s.api('POST', '/api/auth/signup', { ...a.body, email: a.body.email.toUpperCase(), key: fakeKey() });
    assert.equal(dup.status, 409);
  });

  test('sign-up checks consent, age, email, name, phone and the key format', async () => {
    for (const [patch, msg] of [[{ consent: false }, /agree/], [{ adult: false }, /18/], [{ email: 'nope' }, /email/], [{ name: '' }, /Name/], [{ phone: '123' }, /mobile/], [{ key: 'password123' }, /sign-in/]]) {
      const r = await signup(patch);
      assert.equal(r.status, 400, JSON.stringify(patch));
      assert.match(r.json.error, msg);
    }
  });

  test('sign in with the right key works; wrong key or unknown email give the same message', async () => {
    const a = await signup();
    const ok = await s.api('POST', '/api/auth/login', { email: a.body.email, key: a.body.key });
    assert.equal(ok.status, 200);
    assert.match(ok.json.session, /^s\./);
    const wrong = await s.api('POST', '/api/auth/login', { email: a.body.email, key: fakeKey() });
    const nobody = await s.api('POST', '/api/auth/login', { email: 'nobody@example.org', key: fakeKey() });
    assert.equal(wrong.status, 401);
    assert.equal(nobody.status, 401);
    assert.equal(wrong.json.error, nobody.json.error, 'must not reveal which emails have accounts');
  });

  test('repeated wrong passwords lock the account for 15 minutes, even with the right one', async () => {
    const t = await startServer({ ADMIN_MAX_FAILS: '3', RATE_LIMIT: '1000' });
    const body = { email: 'lock@example.org', key: fakeKey(), name: 'Lock', phone: '07700 600999', consent: true, adult: true };
    await t.api('POST', '/api/auth/signup', body);
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await t.api('POST', '/api/auth/login', { email: body.email, key: fakeKey() })).status);
    codes.push((await t.api('POST', '/api/auth/login', { email: body.email, key: body.key })).status);
    await t.stop();
    assert.deepEqual(codes, [401, 401, 401, 429]);
  });

  test('signing out ends the session; garbage sessions are refused', async () => {
    const a = await signup();
    assert.equal((await s.api('GET', '/api/account', undefined, a.session)).status, 200);
    await s.api('POST', '/api/auth/logout', {}, a.session);
    assert.equal((await s.api('GET', '/api/account', undefined, a.session)).status, 401);
    for (const bad of [undefined, 's.' + 'x'.repeat(32), 'o.notasession', 's.']) assert.equal((await s.api('GET', '/api/account', undefined, bad)).status, 401);
  });

  test('changing the password signs out every other device', async () => {
    const a = await signup();
    const other = (await s.api('POST', '/api/auth/login', { email: a.body.email, key: a.body.key })).json.session;
    const newKey = fakeKey();
    assert.equal((await s.api('POST', '/api/account/password', { current_key: fakeKey(), new_key: newKey }, a.session)).status, 401);
    const r = await s.api('POST', '/api/account/password', { current_key: a.body.key, new_key: newKey }, a.session);
    assert.equal(r.status, 200);
    assert.equal((await s.api('GET', '/api/account', undefined, other)).status, 401);
    assert.equal((await s.api('GET', '/api/account', undefined, r.json.session)).status, 200);
    assert.equal((await s.api('POST', '/api/auth/login', { email: a.body.email, key: newKey })).status, 200);
  });

  test('forgotten password: the recovery code resets it once, signs out everywhere and issues a new code', async () => {
    const a = await signup();
    const newKey = fakeKey();
    assert.equal((await s.api('POST', '/api/auth/reset', { email: a.body.email, recovery_code: 'AAAA-BBBB-CCCC-DDDD', key: newKey })).status, 401);
    const r = await s.api('POST', '/api/auth/reset', { email: a.body.email, recovery_code: a.json.recovery_code.toLowerCase().replace(/-/g, ' '), key: newKey });
    assert.equal(r.status, 200);
    assert.notEqual(r.json.recovery_code, a.json.recovery_code);
    assert.equal((await s.api('GET', '/api/account', undefined, a.session)).status, 401, 'old sessions end');
    assert.equal((await s.api('POST', '/api/auth/reset', { email: a.body.email, recovery_code: a.json.recovery_code, key: fakeKey() })).status, 401, 'old code no longer works');
    assert.equal((await s.api('POST', '/api/auth/login', { email: a.body.email, key: newKey })).status, 200);
  });

  test('emails, phone numbers and passwords are never stored in plain form', async () => {
    const a = await signup();
    const db = s.db();
    const row = JSON.stringify(db.prepare('SELECT * FROM users WHERE name = ?').get(a.body.name));
    db.close();
    assert.ok(!row.toLowerCase().includes(a.body.email.toLowerCase().split('@')[0]), 'email in plain text');
    assert.ok(!row.includes(a.body.phone.replace(/\s/g, '').slice(-6)), 'phone in plain text');
    assert.ok(!row.includes(a.body.key), 'password key stored');
  });
});

describe('Lifts must be confirmed before they are listed', () => {
  test('a lift set up days ahead is saved but hidden, and riders cannot request it', async () => {
    const a = await signup();
    const e = await event(3 * 24 * H, 'Three days away');
    const o = await s.api('POST', `/api/events/${e.id}/offers`, offerBody, a.session);
    assert.equal(o.status, 201);
    assert.equal(o.json.listing, 'scheduled');
    assert.ok(new Date(o.json.opens) > new Date());
    const pub = (await s.api('GET', `/api/events/${e.id}`)).json;
    assert.equal(pub.offers.length, 0);
    assert.equal(pub.planned, 1, 'riders see that a lift is planned, without details');
    assert.ok(!JSON.stringify(pub).includes('Timperley'));
    assert.equal((await s.api('POST', `/api/offers/${o.json.id}/requests`, rider({ phone: '07700 611111' }))).status, 404);
    const early = await s.api('POST', `/api/account/offers/${o.json.id}/confirm`, {}, a.session);
    assert.equal(early.status, 409);
    assert.match(early.json.error, /You can confirm from/);
  });

  test('once the window opens the driver confirms, and only then is the lift listed', async () => {
    const a = await signup();
    const e = await event(3 * 24 * H);
    const o = (await s.api('POST', `/api/events/${e.id}/offers`, offerBody, a.session)).json;
    moveEvent(e.id, 5 * H); // now inside the 24-hour window
    const acc = (await s.api('GET', '/api/account', undefined, a.session)).json;
    assert.equal(acc.offers.find(x => x.offer.id === o.id).offer.listing, 'confirm_now');
    const c = await s.api('POST', `/api/account/offers/${o.id}/confirm`, {}, a.session);
    assert.equal(c.status, 200);
    assert.equal(c.json.offer.listing, 'listed');
    assert.equal((await s.api('GET', `/api/events/${e.id}`)).json.offers.length, 1);
    assert.equal((await s.api('POST', `/api/offers/${o.id}/requests`, rider({ phone: '07700 622222' }))).status, 201);
  });

  test('offering inside the window lists the lift straight away', async () => {
    const a = await signup();
    const e = await event(3 * H);
    const o = await s.api('POST', `/api/events/${e.id}/offers`, offerBody, a.session);
    assert.equal(o.json.listing, 'listed');
    assert.equal((await s.api('GET', `/api/events/${e.id}`)).json.offers.length, 1);
  });

  test('an unconfirmed lift is never listed once the window has closed', async () => {
    const a = await signup();
    const e = await event(3 * 24 * H);
    const o = (await s.api('POST', `/api/events/${e.id}/offers`, offerBody, a.session)).json;
    moveEvent(e.id, 20 * 60_000); // 20 minutes to go: window closed
    const late = await s.api('POST', `/api/account/offers/${o.id}/confirm`, {}, a.session);
    assert.equal(late.status, 409);
    assert.match(late.json.error, /too late/);
    const acc = (await s.api('GET', '/api/account', undefined, a.session)).json;
    assert.equal(acc.offers.find(x => x.offer.id === o.id).offer.listing, 'missed');
    const pub = (await s.api('GET', `/api/events/${e.id}`)).json;
    assert.equal(pub.offers.length, 0);
    assert.equal(pub.planned, 0);
  });

  test('offers need an account; drivers cannot touch each other’s lifts', async () => {
    const e = await event(3 * H);
    assert.equal((await s.api('POST', `/api/events/${e.id}/offers`, offerBody)).status, 401);
    const a = await signup(), b = await signup();
    const o = (await s.api('POST', `/api/events/${e.id}/offers`, offerBody, a.session)).json;
    assert.equal((await s.api('POST', `/api/account/offers/${o.id}/confirm`, {}, b.session)).status, 404);
    assert.equal((await s.api('DELETE', `/api/account/offers/${o.id}`, undefined, b.session)).status, 404);
  });

  test('"Share again" copies a lift to another event (hidden until confirmed there)', async () => {
    const a = await signup();
    const now = await event(3 * H, 'This week');
    const later = await event(6 * 24 * H, 'Next week');
    const o = (await s.api('POST', `/api/events/${now.id}/offers`, offerBody, a.session)).json;
    const r = await s.api('POST', `/api/account/offers/${o.id}/share`, { event_id: later.id }, a.session);
    assert.equal(r.status, 201);
    assert.equal(r.json.listing, 'scheduled');
    const acc = (await s.api('GET', '/api/account', undefined, a.session)).json;
    const copy = acc.offers.find(x => x.offer.id === r.json.id).offer;
    assert.equal(copy.area, offerBody.area);
    assert.equal(copy.seats, offerBody.seats);
    assert.equal(copy.notes, offerBody.notes);
  });

  test('changing your number updates your upcoming lifts', async () => {
    const a = await signup();
    const e = await event(3 * H);
    const o = (await s.api('POST', `/api/events/${e.id}/offers`, offerBody, a.session)).json;
    const r = (await s.api('POST', `/api/offers/${o.id}/requests`, rider({ phone: '07700 633333' }))).json;
    await s.api('POST', `/api/account/offers/${o.id}/requests/${r.id}/accept`, {}, a.session);
    await s.api('PATCH', '/api/account', { phone: '07700 699999', defaults: { area: 'Sale', seats: 2 } }, a.session);
    const view = (await s.api('GET', '/api/me', undefined, r.token)).json;
    assert.equal(view.driver.contact.phone, '+447700699999');
    const acc = (await s.api('GET', '/api/account', undefined, a.session)).json;
    assert.deepEqual([acc.user.defaults.area, acc.user.defaults.seats], ['Sale', 2]);
  });
});

describe('Reminders and email alerts', () => {
  test('when the window opens the driver is reminded once, by push and email', async () => {
    const a = await signup();
    await s.api('POST', '/api/account/push', { endpoint: `${s.pushBase}/push/remind` }, a.session);
    const e = await event(3 * 24 * H, 'Reminder event');
    await s.api('POST', `/api/events/${e.id}/offers`, offerBody, a.session);
    moveEvent(e.id, 10 * H);
    mails = []; pushes = [];
    const first = (await s.api('POST', '/api/admin/run-jobs', {}, ADMIN)).json;
    assert.ok(first.reminders_sent >= 1);
    assert.ok(await waitFor(() => pushes.includes('/push/remind')), 'no push reminder');
    assert.ok(await waitFor(() => mails.some(m => m.to.join().includes(a.body.email.toLowerCase()))), 'no email reminder');
    const m = mails.find(x => x.to.join().includes(a.body.email.toLowerCase()));
    assert.match(header(m, 'Subject'), /confirm your lift: Reminder event/i);
    assert.match(bodyOf(m), /Riders can't see it until you confirm/);
    const again = (await s.api('POST', '/api/admin/run-jobs', {}, ADMIN)).json;
    assert.equal(again.reminders_sent, 0, 'only one reminder');
  });

  test('the driver gets an email when someone asks for a seat, with no rider details in it', async () => {
    const a = await signup();
    const e = await event(3 * H, 'Email event');
    const o = (await s.api('POST', `/api/events/${e.id}/offers`, offerBody, a.session)).json;
    mails = [];
    await s.api('POST', `/api/offers/${o.id}/requests`, rider({ name: 'Secret Rider', phone: '07700 644444', message: 'private note' }));
    assert.ok(await waitFor(() => mails.length > 0), 'no email');
    const m = mails[0];
    assert.match(m.to.join(), new RegExp(a.body.email.toLowerCase()));
    assert.match(m.from, /alerts@flowride\.example/);
    const text = bodyOf(m);
    assert.match(text, /asked for a seat in your lift to Email event/);
    assert.ok(!/Secret Rider|644444|private note/.test(text + m.raw), 'rider details leaked into email');
  });

  test('drivers can turn email alerts off', async () => {
    const a = await signup();
    await s.api('PATCH', '/api/account', { email_alerts: false }, a.session);
    const e = await event(3 * H);
    const o = (await s.api('POST', `/api/events/${e.id}/offers`, offerBody, a.session)).json;
    mails = [];
    await s.api('POST', `/api/offers/${o.id}/requests`, rider({ phone: '07700 655555' }));
    await new Promise(r => setTimeout(r, 800));
    assert.equal(mails.filter(m => m.to.join().includes(a.body.email.toLowerCase())).length, 0);
  });

  test('event titles cannot inject email headers', async () => {
    const a = await signup();
    const e = await event(3 * H, 'Evil\r\nBcc: victim@example.org');
    const o = (await s.api('POST', `/api/events/${e.id}/offers`, offerBody, a.session)).json;
    mails = [];
    await s.api('POST', `/api/offers/${o.id}/requests`, rider({ phone: '07700 666666' }));
    assert.ok(await waitFor(() => mails.length > 0));
    assert.ok(!/^Bcc:/mi.test(mails[0].raw), 'header injected');
    assert.equal(mails[0].to.length, 1);
  });
});

describe('Deleting accounts', () => {
  test('deleting your account needs your password and erases your lifts and their riders', async () => {
    const a = await signup();
    const e = await event(3 * H);
    const o = (await s.api('POST', `/api/events/${e.id}/offers`, offerBody, a.session)).json;
    const r = (await s.api('POST', `/api/offers/${o.id}/requests`, rider({ phone: '07700 677777' }))).json;
    assert.equal((await s.api('DELETE', '/api/account', { key: fakeKey() }, a.session)).status, 401);
    assert.equal((await s.api('DELETE', '/api/account', { key: a.body.key }, a.session)).status, 200);
    assert.equal((await s.api('GET', '/api/account', undefined, a.session)).status, 401);
    assert.equal((await s.api('GET', '/api/me', undefined, r.token)).status, 404);
    assert.equal((await s.api('POST', '/api/auth/login', { email: a.body.email, key: a.body.key })).status, 401);
    const db = s.db();
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.name = ?').get(a.body.name).n, 0);
    db.close();
  });

  test('accounts unused for a year are deleted automatically', async () => {
    const a = await signup();
    const db = s.db(); db.prepare('UPDATE users SET last_seen_at = ? WHERE name = ?').run(new Date(Date.now() - 400 * 86400_000).toISOString(), a.body.name); db.close();
    const r = (await s.api('POST', '/api/admin/run-jobs', {}, ADMIN)).json;
    assert.ok(r.deleted_accounts >= 1);
    assert.equal((await s.api('POST', '/api/auth/login', { email: a.body.email, key: a.body.key })).status, 401);
  });

  test('data export includes the account and its lifts', async () => {
    const a = await signup();
    const r = await s.api('GET', '/api/account/export', undefined, a.session);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-disposition'), /attachment/);
    assert.equal(r.json.user.email, a.body.email.toLowerCase());
  });
});
