import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, BellOff, BellRing, Car, Check, Copy, Download, MessageCircle, Trash2, UserRound, Users, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { alertSupport, alertsWanted, disableAlerts, enableAlerts, syncAlerts } from '../alerts';
import { api, ApiError, type MeView, type OfferView, type RequestView } from '../api';
import { fmt12, fmtWhen, manageUrl, waShare } from '../format';
import { linkProps } from '../router';
import { forget, loadSaved, storageWorks, type Saved } from '../store';
import { Alert, Button, ContactButtons, LinkButton, Spinner, StatusPill, useToast } from '../ui';

type Item = { saved: Saved; view?: MeView; error?: string };
// Check often just after something happens, then back off: 20s → 30s → 45s … up to 2 minutes.
// Paused while the page is hidden. Unchanged replies are empty "304" responses.
const POLL_MIN = 20_000, POLL_MAX = 120_000;

export default function MyRides() {
  const fresh = new URLSearchParams(window.location.search).get('new');
  const [items, setItems] = useState<Item[] | null>(null);
  const [toast, showToast] = useToast();
  const prev = useRef(new Map<string, string>());

  const refresh = useCallback(async (silent = false) => {
    const saved = loadSaved();
    let removed = 0;
    const result = await Promise.all(saved.map(async s => {
      try { return { saved: s, view: await api.me(s.token) }; }
      catch (e) {
        if (e instanceof ApiError && e.status === 404) { forget(s.token); removed++; return null; } // deleted or auto-purged
        return { saved: s, error: (e as Error).message };
      }
    }));
    const list = result.filter(Boolean) as Item[];
    if (removed) showToast(removed === 1 ? 'A lift you were part of has been cancelled or has ended' : `${removed} lifts have been cancelled or have ended`);
    syncAlerts(list.map(i => i.saved.token)).catch(() => {});
    // Tell the user when something changed since the last check.
    let changed = false;
    for (const it of list) {
      if (!it.view) continue;
      const sig = signature(it.view);
      const old = prev.current.get(it.saved.token);
      if (old !== undefined && old !== sig) { changed = true; if (!silent) { showToast(changeMessage(it.view)); navigator.vibrate?.(200); } }
      prev.current.set(it.saved.token, sig);
    }
    setItems(list);
    return changed;
  }, [showToast]);

  useEffect(() => {
    let delay = POLL_MIN, timer: ReturnType<typeof setTimeout> | undefined, stopped = false;
    const schedule = () => { clearTimeout(timer); if (!stopped && document.visibilityState === 'visible') timer = setTimeout(tick, delay); };
    const tick = async () => {
      const changed = await refresh().catch(() => false);
      delay = changed ? POLL_MIN : Math.min(POLL_MAX, Math.round(delay * 1.5));
      schedule();
    };
    const vis = () => { if (document.visibilityState === 'visible') { delay = POLL_MIN; tick(); } else clearTimeout(timer); };
    refresh(true).then(schedule);
    document.addEventListener('visibilitychange', vis);
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', vis); };
  }, [refresh]);

  if (!items) return <Spinner />;
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-extrabold">My rides</h1>
      {fresh && items[0] && <SavedNotice item={items[0]} kind={fresh} onCopy={() => showToast('Link copied')} />}
      {items.length === 0 && (
        <div className="card space-y-3 p-6 text-center text-slate-600">
          <p>You haven't offered or requested any lifts on this device.</p>
          <p className="text-sm">Using a different phone? Open the private link you saved when you signed up.</p>
          <a {...linkProps('/')} className="inline-block font-semibold text-brand">Find an event →</a>
        </div>
      )}
      {items.length > 0 && <AlertsPanel tokens={items.map(i => i.saved.token)} toast={showToast} />}
      {items.filter(i => i.error).map(it => <Alert key={it.saved.token}>{it.saved.title}: {it.error}</Alert>)}
      <RoleSection
        role="driver" title="You're driving" icon={<Car className="h-5 w-5" />}
        hint="Riders who ask for a seat appear here. Accept them to swap numbers."
        items={items.filter(i => i.view?.kind === 'offer')}
        render={it => <OfferCard token={it.saved.token} view={it.view as OfferView} onChange={() => refresh(true)} toast={showToast} />}
      />
      <RoleSection
        role="rider" title="Your lifts as a passenger" icon={<UserRound className="h-5 w-5" />}
        hint="When a driver accepts you, their number appears here."
        items={items.filter(i => i.view?.kind === 'request')}
        render={it => <RequestCard token={it.saved.token} view={it.view as RequestView} onChange={() => refresh(true)} toast={showToast} />}
      />
      {items.length > 0 && <p className="flex items-center gap-2 text-xs text-slate-500"><Bell className="h-4 w-4" />This page updates automatically while it's open.</p>}
      {toast}
    </div>
  );
}

// Driver = blue with a car; passenger = purple with a person. Used for section headers and card badges.
const ROLE = {
  driver: { badge: 'bg-sky-100 text-sky-900', border: 'border-l-sky-500', label: "You're driving", Icon: Car },
  rider: { badge: 'bg-violet-100 text-violet-900', border: 'border-l-violet-500', label: "You're a passenger", Icon: UserRound },
} as const;

function RoleSection({ role, title, icon, hint, items, render }: { role: keyof typeof ROLE; title: string; icon: ReactNode; hint: string; items: Item[]; render: (it: Item) => ReactNode }) {
  if (!items.length) return null;
  return (
    <section className="space-y-3" aria-labelledby={`section-${role}`} data-testid={`section-${role}`}>
      <div className="flex items-center gap-3">
        <span className={`rounded-xl p-2 ${ROLE[role].badge}`}>{icon}</span>
        <div>
          <h2 id={`section-${role}`} className="text-lg font-bold">{title} <span className="text-slate-500">({items.length})</span></h2>
          <p className="text-sm text-slate-600">{hint}</p>
        </div>
      </div>
      <ul className="space-y-4">{items.map(it => <li key={it.saved.token}>{render(it)}</li>)}</ul>
    </section>
  );
}

function RoleBadge({ role }: { role: keyof typeof ROLE }) {
  const { badge, label, Icon } = ROLE[role];
  return <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-bold ${badge}`}><Icon className="h-3.5 w-3.5" aria-hidden />{label}</span>;
}

function AlertsPanel({ tokens, toast }: { tokens: string[]; toast: (m: string) => void }) {
  const [on, setOn] = useState(alertsWanted);
  const [busy, setBusy] = useState(false);
  const support = alertSupport();
  if (support === 'unsupported') return null;
  return (
    <div className="card flex flex-wrap items-center gap-3 p-4" data-testid="alerts-panel">
      <span className={`rounded-xl p-2 ${on ? 'bg-brand-soft text-brand' : 'bg-slate-100 text-slate-600'}`}>{on ? <BellRing className="h-5 w-5" /> : <Bell className="h-5 w-5" />}</span>
      <div className="min-w-0 flex-1">
        <p className="font-bold">{on ? 'Alerts are on for this phone' : 'Get alerts on this phone'}</p>
        <p className="text-sm text-slate-600">
          {support === 'ios-install' ? <>On iPhone, tap <b>Share</b> → <b>Add to Home Screen</b>, open FlowRide from your Home Screen, then turn alerts on.</>
            : support === 'blocked' ? 'Alerts are blocked for this site. Allow notifications in your browser settings to turn them on.'
            : on ? "We'll tell you when someone asks for a seat or a driver replies. Alerts never show names." : 'Find out when someone asks for a seat or a driver replies, even when FlowRide is closed. Free, and no extra details needed.'}
        </p>
      </div>
      {support === 'ok' && (on
        ? <Button variant="ghost" busy={busy} onClick={async () => { setBusy(true); await disableAlerts(tokens); setOn(false); setBusy(false); toast('Alerts turned off'); }}><BellOff className="h-4 w-4" />Turn off</Button>
        : <Button busy={busy} onClick={async () => {
            setBusy(true);
            try { await enableAlerts(tokens); setOn(true); toast('Alerts are on'); } catch (e: any) { toast(e.message); } finally { setBusy(false); }
          }}><BellRing className="h-4 w-4" />Turn on alerts</Button>)}
    </div>
  );
}

const signature = (v: MeView) => v.kind === 'offer' ? v.requests.map(r => r.id + r.status).join() : v.request.status;
const changeMessage = (v: MeView) => v.kind === 'offer' ? 'You have an update on your lift' : `Your request is now: ${v.request.status}`;

function SavedNotice({ item, kind, onCopy }: { item: Item; kind: string; onCopy: () => void }) {
  const url = manageUrl(item.saved.token);
  return (
    <Alert tone="success">
      <p className="font-bold">{kind === 'offer' ? 'Your lift is listed!' : 'Request sent!'}</p>
      <p className="mt-1">{kind === 'offer' ? "Riders can now ask for a seat. You'll see their requests here." : "The driver will accept or decline. Check back here to see when they reply."}</p>
      <p className="mt-2">Save your private link so you can get back here from any phone. Anyone with the link can manage this entry, so keep it to yourself.</p>
      {!storageWorks() && <p className="mt-2 font-bold">Your browser isn't saving data for this site (private mode?), so save this link now or you'll lose access when you close the page.</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        <LinkButton variant="wa" external href={waShare(`My FlowRide link for ${item.saved.title} (keep private): ${url}`)}><MessageCircle className="h-4 w-4" />Send to myself on WhatsApp</LinkButton>
        <Button variant="outline" onClick={async () => { try { await navigator.clipboard.writeText(url); onCopy(); } catch {} }}><Copy className="h-4 w-4" />Copy link</Button>
      </div>
    </Alert>
  );
}

function Header({ view }: { view: MeView }) {
  return (
    <div className="space-y-0.5">
      <a {...linkProps(`/e/${view.event.id}`)} className="font-bold hover:text-brand">{view.event.title}</a>
      <p className="text-sm text-slate-500">{fmtWhen(view.event.starts_at)} · {view.event.venue}</p>
    </div>
  );
}

function PrivacyTools({ token, label, onDeleted, toast }: { token: string; label: string; onDeleted: () => void; toast: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-semibold text-slate-500">Your data</summary>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="outline" onClick={async () => {
          const data = await api.exportData(token);
          const a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
          a.download = 'flowride-my-data.json'; a.click();
        }}><Download className="h-4 w-4" />Download my data</Button>
        <Button variant="danger" busy={busy} onClick={async () => {
          if (!confirm(`Delete ${label}? This permanently erases your details now and can't be undone.`)) return;
          setBusy(true);
          try { await api.erase(token); forget(token); toast('Deleted'); onDeleted(); } finally { setBusy(false); }
        }}><Trash2 className="h-4 w-4" />Delete now</Button>
      </div>
    </details>
  );
}

function OfferCard({ token, view, onChange, toast }: { token: string; view: OfferView; onChange: () => void; toast: (m: string) => void }) {
  const { offer, requests } = view;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const act = async (id: string, action: 'accept' | 'decline') => {
    setBusy(id + action); setError('');
    try { await api.respond(token, id, action); onChange(); } catch (e: any) { setError(e.message); } finally { setBusy(null); }
  };
  const active = requests.filter(r => r.status !== 'cancelled');
  return (
    <article className={`card space-y-4 border-l-4 p-4 ${ROLE.driver.border}`} data-testid="offer-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <RoleBadge role="driver" />
        <span className="text-xs font-semibold text-slate-500">{offer.seats_left} of {offer.seats} seats free</span>
      </div>
      <Header view={view} />
      <p className="text-sm text-slate-600">Leaving from {offer.area} at {fmt12(offer.depart_time)}</p>
      {error && <Alert>{error}</Alert>}
      <h3 className="flex items-center gap-2 text-sm font-bold text-slate-700"><Users className="h-4 w-4 text-sky-600" />Riders asking for a seat</h3>
      {active.length === 0 && <p className="rounded-xl bg-slate-50 p-3 text-sm text-slate-500">No requests yet. Share the event in your WhatsApp group to find riders.</p>}
      <ul className="space-y-3">
        {active.map(r => (
          <li key={r.id} className="space-y-3 rounded-xl border border-slate-200 p-3" data-testid="request-row">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="font-semibold">{r.name} <span className="font-normal text-slate-500">· {r.area} · {r.passengers === 1 ? '1 person' : `${r.passengers} people`}</span></p>
                {r.message && <p className="text-sm italic text-slate-600">“{r.message}”</p>}
              </div>
              <StatusPill status={r.status} viewer="driver" />
            </div>
            {r.status === 'pending' && (
              <div className="flex gap-2">
                <Button className="flex-1" busy={busy === r.id + 'accept'} onClick={() => act(r.id, 'accept')}><Check className="h-4 w-4" />Accept</Button>
                <Button variant="outline" className="flex-1" busy={busy === r.id + 'decline'} onClick={() => act(r.id, 'decline')}><X className="h-4 w-4" />Decline</Button>
              </div>
            )}
            {r.status === 'accepted' && r.contact && (
              <>
                <ContactButtons contact={r.contact} message={`Hi ${r.name.split(" ")[0]}, it's ${offer.name.split(" ")[0]} from FlowRide. I'm giving you a lift to ${view.event.title}, leaving ${fmt12(offer.depart_time)}. Where shall I pick you up?`} />
                <button className="text-xs font-semibold text-slate-500 underline" onClick={() => confirm(`Remove ${r.name} from your car?`) && act(r.id, 'decline')}>Can't take them any more</button>
              </>
            )}
          </li>
        ))}
      </ul>
      <PrivacyTools token={token} label="your lift and all its requests" onDeleted={onChange} toast={toast} />
    </article>
  );
}

function RequestCard({ token, view, onChange, toast }: { token: string; view: RequestView; onChange: () => void; toast: (m: string) => void }) {
  const { request, driver } = view;
  const [busy, setBusy] = useState(false);
  return (
    <article className={`card space-y-4 border-l-4 p-4 ${ROLE.rider.border}`} data-testid="request-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <RoleBadge role="rider" />
        <StatusPill status={request.status} />
      </div>
      <Header view={view} />
      <div className="flex items-start gap-2 text-sm text-slate-600">
        <Car className="mt-0.5 h-4 w-4 shrink-0 text-violet-600" aria-hidden />
        <p><span className="font-semibold text-slate-700">Your driver:</span> <b>{driver.name}</b>, leaving {driver.area} at {fmt12(driver.depart_time)} · {request.passengers === 1 ? 'just you' : `${request.passengers} people`}</p>
      </div>
      {request.status === 'pending' && <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">Waiting for {driver.name} to reply. Their number will appear here once they accept.</p>}
      {request.status === 'declined' && <p className="rounded-xl bg-slate-50 p-3 text-sm text-slate-600">{driver.name} can't take you this time. <a {...linkProps(`/e/${view.event.id}`)} className="font-semibold text-brand">See other lifts →</a></p>}
      {request.status === 'accepted' && driver.contact && (
        <div className="space-y-2 rounded-xl bg-brand-soft p-3">
          <p className="text-sm font-semibold text-brand-dark">You're in! Message {driver.name} to arrange pick-up.</p>
          <ContactButtons contact={driver.contact} message={`Hi ${driver.name.split(" ")[0]}, it's ${request.name.split(" ")[0]} from FlowRide. Thanks for the lift to ${view.event.title}! I'm in ${request.area}.`} />
        </div>
      )}
      {(request.status === 'pending' || request.status === 'accepted') && (
        <Button variant="ghost" className="text-sm" busy={busy} onClick={async () => {
          if (!confirm('Cancel your request? The driver will see that you cancelled.')) return;
          setBusy(true); try { await api.cancel(token); onChange(); } finally { setBusy(false); }
        }}>Cancel my request</Button>
      )}
      <PrivacyTools token={token} label="your request" onDeleted={onChange} toast={toast} />
    </article>
  );
}
