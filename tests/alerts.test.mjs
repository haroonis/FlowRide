// Alerts (Web Push): who gets alerted when, what is sent, and what is refused.
// A fake push service on localhost records every push FlowRide sends.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer, driver, rider, ADMIN } from './helpers.mjs';

let s, ev, fake, received = [], status = 201;
const b64 = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

before(async () => {
  fake = http.createServer((req, res) => {
    let body = ''; req.on('data', d => (body += d));
    req.on('end', () => { received.push({ path: req.url, method: req.method, headers: req.headers, body }); res.writeHead(status); res.end(); });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  const host = `127.0.0.1:${fake.address().port}`;
  s = await startServer({ PUSH_TEST_HOST: host, RATE_LIMIT: '1000' });
  s.endpoint = name => `http://${host}/push/${name}`;
  ev = (await s.api('GET', '/api/events')).json[0];
});
after(async () => { await s?.stop(); fake?.close(); });

let n = 0;
const phone = () => `07700 7${String(10000 + ++n).slice(-5)}`;
const offer = async () => (await s.api('POST', `/api/events/${ev.id}/offers`, driver({ phone: phone() }))).json;
const request = async offerId => (await s.api('POST', `/api/offers/${offerId}/requests`, rider({ phone: phone() }))).json;
const waitFor = async (pred, ms = 5000) => { for (let t = 0; t < ms; t += 50) { const hit = received.find(pred); if (hit) return hit; await new Promise(r => setTimeout(r, 50)); } return null; };

describe('Alerts (Web Push)', () => {
  test('the public signing key is published for browsers', async () => {
    const { pushKey } = (await s.api('GET', '/api/config')).json;
    const raw = b64(pushKey);
    assert.equal(raw.length, 65);
    assert.equal(raw[0], 4); // uncompressed P-256 point
  });

  test('only genuine push services are accepted (no SSRF)', async () => {
    const o = await offer();
    for (const bad of ['http://fcm.googleapis.com/x', 'https://evil.example/x', 'https://169.254.169.254/latest', 'https://fcm.googleapis.com.evil.com/x',
      'https://evil.com/fcm.googleapis.com', 'https://fcm.googleapis.com:8443/x', 'https://user:pw@fcm.googleapis.com/x', 'file:///etc/passwd', 'not a url', 42]) {
      const r = await s.api('POST', '/api/me/push', { endpoint: bad }, o.token);
      assert.equal(r.status, 400, String(bad));
    }
    for (const good of ['https://fcm.googleapis.com/fcm/send/abc', 'https://web.push.apple.com/QXk', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) {
      assert.equal((await s.api('POST', '/api/me/push', { endpoint: good }, o.token)).status, 201, good);
    }
    assert.equal((await s.api('GET', '/api/me', undefined, o.token)).json.alerts, 4);
  });

  test('turning alerts on needs the private link', async () => {
    assert.equal((await s.api('POST', '/api/me/push', { endpoint: 'https://fcm.googleapis.com/fcm/send/x' })).status, 401);
  });

  test('same device twice counts once; at most 5 devices per booking', async () => {
    const o = await offer();
    await s.api('POST', '/api/me/push', { endpoint: 'https://fcm.googleapis.com/fcm/send/same' }, o.token);
    await s.api('POST', '/api/me/push', { endpoint: 'https://fcm.googleapis.com/fcm/send/same' }, o.token);
    assert.equal((await s.api('GET', '/api/me', undefined, o.token)).json.alerts, 1);
    for (let i = 0; i < 7; i++) await s.api('POST', '/api/me/push', { endpoint: `https://fcm.googleapis.com/fcm/send/d${i}` }, o.token);
    assert.equal((await s.api('GET', '/api/me', undefined, o.token)).json.alerts, 5);
  });

  test('push addresses are stored encrypted', async () => {
    const db = s.db();
    const rows = JSON.stringify(db.prepare('SELECT * FROM push_subs').all());
    db.close();
    assert.ok(!rows.includes('googleapis'), 'plain push address in database');
    assert.match(rows, /"endpoint":"v1\./);
  });

  test('driver is alerted when someone asks for a seat: empty push, valid VAPID signature', async () => {
    const o = await offer();
    await s.api('POST', '/api/me/push', { endpoint: s.endpoint('driver1') }, o.token);
    received = [];
    await request(o.id);
    const push = await waitFor(p => p.path === '/push/driver1');
    assert.ok(push, 'no push received');
    assert.equal(push.method, 'POST');
    assert.equal(push.body, '', 'pushes must carry no data');
    assert.equal(push.headers.ttl, '86400');
    const m = /^vapid t=([^,]+), k=(\S+)$/.exec(push.headers.authorization);
    assert.ok(m, push.headers.authorization);
    const [h, p, sig] = m[1].split('.');
    const claims = JSON.parse(b64(p).toString());
    assert.equal(JSON.parse(b64(h).toString()).alg, 'ES256');
    assert.equal(claims.aud, new URL(s.endpoint('x')).origin);
    assert.ok(claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 24 * 3600);
    const key = await crypto.subtle.importKey('raw', b64(m[2]), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64(sig), new TextEncoder().encode(`${h}.${p}`)), 'bad signature');
    assert.equal(m[2], (await s.api('GET', '/api/config')).json.pushKey);
  });

  test('rider is alerted when the driver accepts, and again if they decline', async () => {
    const o = await offer();
    const r = await request(o.id);
    await s.api('POST', '/api/me/push', { endpoint: s.endpoint('rider1') }, r.token);
    received = [];
    await s.api('POST', `/api/me/requests/${r.id}/accept`, {}, o.token);
    assert.ok(await waitFor(p => p.path === '/push/rider1'), 'no alert on accept');
    received = [];
    await s.api('POST', `/api/me/requests/${r.id}/decline`, {}, o.token);
    assert.ok(await waitFor(p => p.path === '/push/rider1'), 'no alert on decline');
  });

  test('driver is alerted when a rider cancels; riders are alerted when the driver deletes the lift', async () => {
    const o = await offer();
    const r = await request(o.id);
    await s.api('POST', '/api/me/push', { endpoint: s.endpoint('driver2') }, o.token);
    await s.api('POST', '/api/me/push', { endpoint: s.endpoint('rider2') }, r.token);
    received = [];
    await s.api('POST', '/api/me/cancel', {}, r.token);
    assert.ok(await waitFor(p => p.path === '/push/driver2'), 'driver not alerted on cancel');
    const r2 = await request(o.id);
    await s.api('POST', '/api/me/push', { endpoint: s.endpoint('rider3') }, r2.token);
    received = [];
    await s.api('DELETE', '/api/me', undefined, o.token);
    assert.ok(await waitFor(p => p.path === '/push/rider3'), 'rider not alerted when lift deleted');
  });

  test('nobody is alerted about their own actions', async () => {
    const o = await offer();
    await s.api('POST', '/api/me/push', { endpoint: s.endpoint('self') }, o.token);
    received = [];
    await s.api('GET', '/api/me', undefined, o.token);
    await new Promise(r => setTimeout(r, 500));
    assert.equal(received.filter(p => p.path === '/push/self').length, 0);
  });

  test('a device that unsubscribed (410 Gone) is forgotten', async () => {
    const o = await offer();
    await s.api('POST', '/api/me/push', { endpoint: s.endpoint('gone') }, o.token);
    status = 410;
    received = [];
    await request(o.id);
    await waitFor(p => p.path === '/push/gone');
    await new Promise(r => setTimeout(r, 300));
    status = 201;
    assert.equal((await s.api('GET', '/api/me', undefined, o.token)).json.alerts, 0);
  });

  test('turning alerts off, deleting your entry and the privacy purge all remove push addresses', async () => {
    const o = await offer();
    await s.api('POST', '/api/me/push', { endpoint: 'https://fcm.googleapis.com/fcm/send/off' }, o.token);
    assert.equal((await s.api('DELETE', '/api/me/push', undefined, o.token)).status, 200);
    assert.equal((await s.api('GET', '/api/me', undefined, o.token)).json.alerts, 0);

    const o2 = await offer();
    const r2 = await request(o2.id);
    await s.api('POST', '/api/me/push', { endpoint: 'https://fcm.googleapis.com/fcm/send/erase-d' }, o2.token);
    await s.api('POST', '/api/me/push', { endpoint: 'https://fcm.googleapis.com/fcm/send/erase-r' }, r2.token);
    const count = () => { const db = s.db(); const c = db.prepare('SELECT COUNT(*) n FROM push_subs WHERE offer_id = ? OR request_id = ?').get(o2.id, r2.id).n; db.close(); return c; };
    assert.equal(count(), 2);
    await s.api('DELETE', '/api/me', undefined, o2.token); // driver erases → their riders' entries go too
    assert.equal(count(), 0);

    const e = (await s.api('POST', '/api/admin/events', { title: 'Old', venue: 'X', starts_at: new Date(Date.now() + 3600_000).toISOString() }, ADMIN)).json;
    const o3 = (await s.api('POST', `/api/events/${e.id}/offers`, driver({ phone: phone() }))).json;
    await s.api('POST', '/api/me/push', { endpoint: 'https://fcm.googleapis.com/fcm/send/purge' }, o3.token);
    const db = s.db(); db.prepare('UPDATE events SET starts_at = ? WHERE id = ?').run(new Date(Date.now() - 8 * 86400_000).toISOString(), e.id); db.close();
    await s.api('POST', '/api/admin/purge', {}, ADMIN);
    const db2 = s.db(); const left = db2.prepare('SELECT COUNT(*) n FROM push_subs WHERE offer_id = ?').get(o3.id).n; db2.close();
    assert.equal(left, 0);
  });
});
