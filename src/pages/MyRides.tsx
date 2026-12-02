import { useCallback, useEffect, useRef, useState } from 'react';
import { AlarmClock, Bell, BellOff, BellRing, Car, Check, Copy, Download, Eye, EyeOff, MessageCircle, Repeat, Trash2, UserRound, Users, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { alertSupport, alertsWanted, disableAlerts, enableAlerts, syncAlerts } from '../alerts';
import { api, ApiError, type EventSummary, type Listing, type MeView, type OfferView, type RequestView } from '../api';
import { setSession, useSession } from '../session';
import { fmt12, fmtWhen, manageUrl, waShare } from '../format';
import { linkProps } from '../router';
import { forget, loadSaved, storageWorks, type Saved } from '../store';
import { Alert, Button, ContactButtons, LinkButton, Spinner, StatusPill, useToast } from '../ui';

type Item = { key: string; saved?: Saved; view?: MeView; error?: string; source: 'link' | 'account' };
// Check often just after something happens, then back off: 20s → 30s → 45s … up to 2 minutes.
// Paused while the page is hidden. Unchanged replies are empty "304" responses.
const POLL_MIN = 20_000, POLL_MAX = 120_000;

export default function MyRides() {
  const fresh = new URLSearchParams(window.location.search).get('new');
  const session = useSession();
  const [items, setItems] = useState<Item[] | null>(null);
  const [driverName, setDriverName] = useState<string | null>(null);
  const [toast, showToast] = useToast();
  const prev = useRef(new Map<string, string>());

  const refresh = useCallback(async (silent = false) => {
    const saved = loadSaved();
    let removed = 0;
    const linked = await Promise.all(saved.map(async (s): Promise<Item | null> => {
      try { return { key: s.token, saved: s, view: await api.me(s.token), source: 'link' }; }
      catch (e) {
        if (e instanceof ApiError && e.status === 404) { forget(s.token); removed++; return null; } // deleted or auto-purged
        return { key: s.token, saved: s, error: (e as Error).message, source: 'link' };
      }
    }));
    let mine: Item[] = [];
    if (session) {
      try {
        const acc = await api.account.get(session);
        setDriverName(acc.user.name);
        mine = acc.offers.map(v => ({ key: 'acct:' + v.offer.id, view: v, source: 'account' as const }));
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) setSession(null); // signed out elsewhere or expired
      }
    } else setDriverName(null);
    const list = [...mine, ...(linked.filter(Boolean) as Item[])];
    if (removed) showToast(removed === 1 ? 'A lift you were part of has been cancelled or has ended' : `${removed} lifts have been cancelled or have ended`);
    syncAlerts(saved.map(s => s.token), session).catch(() => {});
    // Tell the user when something changed since the last check.
    let changed = false;
    for (const it of list) {
      if (!it.view) continue;
      const sig = signature(it.view);
      const old = prev.current.get(it.key);
      if (old !== undefined && old !== sig) { changed = true; if (!silent) { showToast(changeMessage(it.view)); navigator.vibrate?.(200); } }
      prev.current.set(it.key, sig);
    }
    setItems(list);
    return changed;
  }, [showToast, session]);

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
  const driving = items.filter(i => i.view?.kind === 'offer');
  const riding = items.filter(i => i.view?.kind === 'request');
  const tokens = items.filter(i => i.saved).map(i => i.saved!.token);
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-extrabold">My rides</h1>
      {fresh === 'offer' && <DriverSavedNotice />}
      {fresh === 'request' && items.find(i => i.saved && i.view?.kind === 'request') && <SavedNotice item={items.find(i => i.saved && i.view?.kind === 'request')!} kind="request" onCopy={() => showToast('Link copied')} />}
      {items.length === 0 && (
        <div className="card space-y-3 p-6 text-center text-slate-600">
          <p>You haven't offered or requested any lifts{session ? '' : ' on this device'}.</p>
          {!session && <p className="text-sm">Asked for a lift on a different phone? Open the private link you saved when you asked.</p>}
          <a {...linkProps('/')} className="inline-block font-semibold text-brand">Find an event →</a>
        </div>
      )}
      {(items.length > 0 || session) && <AlertsPanel tokens={tokens} session={session} toast={showToast} />}
      {items.filter(i => i.error).map(it => <Alert key={it.key}>{it.saved?.title}: {it.error}</Alert>)}
      {!session && driving.length === 0 && (
        <p className="card flex flex-wrap items-center gap-3 p-4 text-sm text-slate-600">
          <span className={`rounded-xl p-2 ${ROLE.driver.badge}`}><Car className="h-5 w-5" /></span>
          <span className="min-w-0 flex-1"><b className="text-ink">Driving?</b> Sign in to offer lifts, confirm them on the day, and share them again next time.</span>
          <LinkButton to="/login?next=/me" variant="outline">Sign in</LinkButton>
        </p>
      )}
      <RoleSection
        role="driver" title="You're driving" icon={<Car className="h-5 w-5" />}
        hint={driverName ? `Signed in as ${driverName}. Lifts are only shown to riders once you confirm them.` : 'Riders who ask for a seat appear here. Accept them to swap numbers.'}
        items={driving}
        render={it => <OfferCard view={it.view as OfferView} actions={offerActions(it, session)} onChange={() => refresh(true)} toast={showToast} />}
      />
      <RoleSection
        role="rider" title="Your lifts as a passenger" icon={<UserRound className="h-5 w-5" />}
        hint="When a driver accepts you, their number appears here."
        items={riding}
        render={it => <RequestCard token={it.saved!.token} view={it.view as RequestView} onChange={() => refresh(true)} toast={showToast} />}
      />
      {items.length > 0 && <p className="flex items-center gap-2 text-xs text-slate-500"><Bell className="h-4 w-4" />This page updates automatically while it's open.</p>}
      {toast}
    </div>
  );
}

/** What a driver can do with a lift: through their account, or (older lifts) through a private link. */
interface OfferActions {
  respond(requestId: string, action: 'accept' | 'decline'): Promise<unknown>;
  remove(): Promise<unknown>;
  confirm?(): Promise<unknown>;
  share?(eventId: string): Promise<{ listing: string; opens: string }>;
  exportData?(): Promise<object>;
}
function offerActions(it: Item, session: string | null): OfferActions {
  const id = (it.view as OfferView).offer.id;
  if (it.source === 'account' && session) return {
    respond: (rid, a) => api.account.respond(session, id, rid, a),
    remove: () => api.account.removeOffer(session, id),
    confirm: () => api.account.confirm(session, id),
    share: eventId => api.account.share(session, id, eventId),
  };
  const token = it.saved!.token;
  return {
    respond: (rid, a) => api.respond(token, rid, a),
    remove: async () => { await api.erase(token); forget(token); },
    exportData: () => api.exportData(token),
  };
}

function DriverSavedNotice() {
  return (
    <Alert tone="success">
      <p className="font-bold">Your lift is saved.</p>
      <p className="mt-1">Check its status below. Lifts for events more than 24 hours away stay hidden until you confirm them on the day. We'll remind you, and you can manage everything from any phone by signing in.</p>
    </Alert>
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
      <ul className="space-y-4">{items.map(it => <li key={it.key}>{render(it)}</li>)}</ul>
    </section>
  );
}

function RoleBadge({ role }: { role: keyof typeof ROLE }) {
  const { badge, label, Icon } = ROLE[role];
  return <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-bold ${badge}`}><Icon className="h-3.5 w-3.5" aria-hidden />{label}</span>;
}

function AlertsPanel({ tokens, session, toast }: { tokens: string[]; session: string | null; toast: (m: string) => void }) {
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
        ? <Button variant="ghost" busy={busy} onClick={async () => { setBusy(true); await disableAlerts(tokens, session); setOn(false); setBusy(false); toast('Alerts turned off'); }}><BellOff className="h-4 w-4" />Turn off</Button>
        : <Button busy={busy} onClick={async () => {
            setBusy(true);
            try { await enableAlerts(tokens, session); setOn(true); toast('Alerts are on'); } catch (e: any) { toast(e.message); } finally { setBusy(false); }
          }}><BellRing className="h-4 w-4" />Turn on alerts</Button>)}
    </div>
  );
}

const signature = (v: MeView) => v.kind === 'offer' ? v.requests.map(r => r.id + r.status).join() : v.request.status;
const changeMessage = (v: MeView) => v.kind === 'offer' ? 'You have an update on your lift' : `Your request is now: ${v.request.status}`;

function SavedNotice({ item, kind, onCopy }: { item: Item; kind: string; onCopy: () => void }) {
  const url = manageUrl(item.saved!.token);
  return (
    <Alert tone="success">
      <p className="font-bold">{kind === 'offer' ? 'Your lift is listed!' : 'Request sent!'}</p>
      <p className="mt-1">{kind === 'offer' ? "Riders can now ask for a seat. You'll see their requests here." : "The driver will accept or decline. Check back here to see when they reply."}</p>
      <p className="mt-2">Save your private link so you can get back here from any phone. Anyone with the link can manage this entry, so keep it to yourself.</p>
      {!storageWorks() && <p className="mt-2 font-bold">Your browser isn't saving data for this site (private mode?), so save this link now or you'll lose access when you close the page.</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        <LinkButton variant="wa" external href={waShare(`My FlowRide link for ${item.saved!.title} (keep private): ${url}`)}><MessageCircle className="h-4 w-4" />Send to myself on WhatsApp</LinkButton>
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

const LISTING: Record<Listing, { tone: string; Icon: typeof Eye; title: string }> = {
  listed: { tone: 'bg-emerald-50 text-emerald-900', Icon: Eye, title: 'Listed: riders can see it and ask for a seat' },
  confirm_now: { tone: 'bg-amber-50 text-amber-900 ring-1 ring-amber-300', Icon: AlarmClock, title: 'Is this lift still on? Please confirm' },
  scheduled: { tone: 'bg-sky-50 text-sky-900', Icon: EyeOff, title: 'Saved, not shown to riders yet' },
  missed: { tone: 'bg-slate-100 text-slate-700', Icon: EyeOff, title: "Not confirmed in time, so it wasn't listed" },
  ended: { tone: 'bg-slate-100 text-slate-700', Icon: Check, title: 'This event has started' },
};

function ListingBanner({ offer, onConfirm, busy }: { offer: OfferView['offer']; onConfirm?: () => void; busy: boolean }) {
  const l = LISTING[offer.listing];
  return (
    <div className={`space-y-2 rounded-xl p-3 text-sm ${l.tone}`} data-testid="listing" data-listing={offer.listing}>
      <p className="flex items-center gap-2 font-bold"><l.Icon className="h-4 w-4 shrink-0" aria-hidden />{l.title}</p>
      {offer.listing === 'scheduled' && <p>Riders can't see it until you confirm it's still on, between <b>{fmtWhen(offer.opens)}</b> and <b>{fmtWhen(offer.closes)}</b>. We'll remind you when it's time.</p>}
      {offer.listing === 'confirm_now' && <>
        <p>Riders can't see it until you confirm. Confirm by <b>{fmtWhen(offer.closes)}</b>, or it won't be listed.</p>
        {onConfirm && <Button busy={busy} onClick={onConfirm} className="w-full sm:w-auto"><Check className="h-4 w-4" />Yes, I'm still driving</Button>}
      </>}
    </div>
  );
}

function OfferCard({ view, actions, onChange, toast }: { view: OfferView; actions: OfferActions; onChange: () => void; toast: (m: string) => void }) {
  const { offer, requests } = view;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [sharing, setSharing] = useState(false);
  const run = async (key: string, work: () => Promise<unknown>, done?: string) => {
    setBusy(key); setError('');
    try { await work(); if (done) toast(done); onChange(); } catch (e: any) { setError(e.message); } finally { setBusy(null); }
  };
  const active = requests.filter(r => r.status !== 'cancelled');
  const live = offer.listing !== 'ended' && offer.listing !== 'missed';
  return (
    <article className={`card space-y-4 border-l-4 p-4 ${ROLE.driver.border}`} data-testid="offer-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <RoleBadge role="driver" />
        <span className="text-xs font-semibold text-slate-500">{offer.seats_left} of {offer.seats} seats free</span>
      </div>
      <Header view={view} />
      <p className="text-sm text-slate-600">Leaving from {offer.area} at {fmt12(offer.depart_time)}{offer.notes && <> · “{offer.notes}”</>}</p>
      <ListingBanner offer={offer} busy={busy === 'confirm'} onConfirm={actions.confirm && (() => run('confirm', actions.confirm!, 'Confirmed: your lift is now listed'))} />
      {error && <Alert>{error}</Alert>}
      {(offer.listing === 'listed' || active.length > 0) && <>
        <h3 className="flex items-center gap-2 text-sm font-bold text-slate-700"><Users className="h-4 w-4 text-sky-600" />Riders asking for a seat</h3>
        {active.length === 0 && <p className="rounded-xl bg-slate-50 p-3 text-sm text-slate-500">No requests yet. Share the event in your WhatsApp group to find riders.</p>}
      </>}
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
                <Button className="flex-1" busy={busy === r.id + 'accept'} onClick={() => run(r.id + 'accept', () => actions.respond(r.id, 'accept'))}><Check className="h-4 w-4" />Accept</Button>
                <Button variant="outline" className="flex-1" busy={busy === r.id + 'decline'} onClick={() => run(r.id + 'decline', () => actions.respond(r.id, 'decline'))}><X className="h-4 w-4" />Decline</Button>
              </div>
            )}
            {r.status === 'accepted' && r.contact && (
              <>
                <ContactButtons contact={r.contact} message={`Hi ${r.name.split(" ")[0]}, it's ${offer.name.split(" ")[0]} from FlowRide. I'm giving you a lift to ${view.event.title}, leaving ${fmt12(offer.depart_time)}. Where shall I pick you up?`} />
                <button className="text-xs font-semibold text-slate-500 underline" onClick={() => confirm(`Remove ${r.name} from your car?`) && run(r.id + 'decline', () => actions.respond(r.id, 'decline'))}>Can't take them any more</button>
              </>
            )}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2 border-t border-slate-100 pt-3">
        {actions.share && <Button variant="outline" onClick={() => setSharing(s => !s)}><Repeat className="h-4 w-4" />Share again</Button>}
        {actions.exportData && <Button variant="ghost" onClick={async () => download(await actions.exportData!(), 'flowride-my-data.json')}><Download className="h-4 w-4" />My data</Button>}
        <Button variant="danger" busy={busy === 'remove'} onClick={() => confirm(live ? 'Delete this lift? Anyone you accepted will be told it has gone.' : 'Remove this lift?') && run('remove', actions.remove, 'Lift deleted')}><Trash2 className="h-4 w-4" />Delete lift</Button>
      </div>
      {sharing && actions.share && <SharePicker currentEventId={view.event.id} onPick={async ev => {
        setSharing(false);
        await run('share', async () => {
          const r = await actions.share!(ev.id);
          toast(r.listing === 'listed' ? `Listed for ${ev.title}` : `Saved for ${ev.title}. Confirm it from ${fmtWhen(r.opens)}`);
        });
      }} />}
    </article>
  );
}

function SharePicker({ currentEventId, onPick }: { currentEventId: string; onPick: (e: EventSummary) => void }) {
  const [events, setEvents] = useState<EventSummary[] | null>(null);
  useEffect(() => { api.events().then(l => setEvents(l.filter(e => e.id !== currentEventId && (!e.closes || new Date(e.closes) > new Date()))), () => setEvents([])); }, [currentEventId]);
  return (
    <div className="space-y-2 rounded-xl bg-slate-50 p-3" data-testid="share-picker">
      <p className="text-sm font-semibold">Offer the same lift (area, seats, time and notes) for:</p>
      {!events && <p className="text-sm text-slate-500">Loading events…</p>}
      {events?.length === 0 && <p className="text-sm text-slate-500">No other upcoming events yet.</p>}
      <ul className="space-y-1.5">
        {events?.map(e => (
          <li key={e.id}><button onClick={() => onPick(e)} className="w-full rounded-lg bg-white px-3 py-2 text-left text-sm ring-1 ring-slate-200 hover:ring-brand">
            <b>{e.title}</b><br /><span className="text-slate-500">{fmtWhen(e.starts_at)}</span>
          </button></li>
        ))}
      </ul>
    </div>
  );
}

function download(data: object, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = name; a.click();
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
