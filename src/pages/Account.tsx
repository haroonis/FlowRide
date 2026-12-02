import { useEffect, useState, type FormEvent } from 'react';
import { Download, KeyRound, LogOut, Trash2, UserRound } from 'lucide-react';
import { api, ApiError, type AccountView } from '../api';
import { linkProps, navigate } from '../router';
import { passwordKey, passwordProblem, setSession, useSession } from '../session';
import { Alert, Button, Check, Field, Spinner, useToast } from '../ui';

export default function Account() {
  const session = useSession();
  const [acc, setAcc] = useState<AccountView | null>(null);
  const [toast, showToast] = useToast();
  useEffect(() => {
    if (!session) { navigate('/login?next=/account', true); return; }
    api.account.get(session).then(setAcc, e => { if (e instanceof ApiError && e.status === 401) { setSession(null); navigate('/login?next=/account', true); } });
  }, [session]);
  if (!session || !acc) return <Spinner />;
  const u = acc.user;
  return (
    <div className="mx-auto max-w-xl space-y-6">
      <div className="flex items-center justify-between gap-3">
        <h1 className="flex items-center gap-2 text-2xl font-extrabold"><UserRound className="h-6 w-6 text-sky-700" />Your account</h1>
        <Button variant="ghost" onClick={async () => { await api.auth.logout(session).catch(() => {}); setSession(null); navigate('/'); }}><LogOut className="h-4 w-4" />Sign out</Button>
      </div>
      <p className="text-sm text-slate-600">Signed in as <b>{u.email}</b>. Your lifts are on <a {...linkProps('/me')} className="font-semibold text-brand">My rides</a>.</p>
      <Details acc={acc} session={session} onSaved={a => { setAcc(a); showToast('Saved'); }} />
      <ChangePassword email={u.email} session={session} onDone={() => showToast('Password changed. Other devices have been signed out.')} />
      <section className="card space-y-3 p-5">
        <h2 className="font-bold">Your data</h2>
        <p className="text-sm text-slate-600">Download everything FlowRide holds about you, or delete your account. Deleting it also removes your lifts and tells any riders you accepted. Accounts unused for a year are deleted automatically.</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={async () => {
            const data = await api.account.exportData(session);
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
            a.download = 'flowride-account.json'; a.click();
          }}><Download className="h-4 w-4" />Download my data</Button>
          <DeleteAccount email={u.email} session={session} />
        </div>
      </section>
      {toast}
    </div>
  );
}

function Details({ acc, session, onSaved }: { acc: AccountView; session: string; onSaved: (a: AccountView) => void }) {
  const u = acc.user;
  const [f, setF] = useState({ name: u.name, phone: u.phone, whatsapp: u.whatsapp, email_alerts: u.email_alerts, area: u.defaults.area, seats: String(u.defaults.seats), depart_time: u.defaults.depart_time, notes: u.defaults.notes });
  const set = (k: keyof typeof f) => (v: any) => setF(s => ({ ...s, [k]: v?.target ? v.target.value : v }));
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      onSaved(await api.account.update(session, {
        name: f.name, phone: f.phone, whatsapp: f.whatsapp, email_alerts: f.email_alerts,
        defaults: { area: f.area, seats: Number(f.seats), depart_time: f.depart_time, notes: f.notes },
      }));
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="card space-y-4 p-5" noValidate>
      <h2 className="font-bold">Your details</h2>
      <Field label="Name"><input className="field" name="name" maxLength={40} value={f.name} onChange={set('name')} /></Field>
      <Field label="Mobile number" hint="Shown only to riders you accept. Changing it updates your upcoming lifts too.">
        <input className="field" type="tel" name="phone" value={f.phone} onChange={set('phone')} />
      </Field>
      <Check name="whatsapp" checked={f.whatsapp} onChange={set('whatsapp')}>Riders I accept can message me on WhatsApp</Check>
      {u.email_available
        ? <Check name="email_alerts" checked={f.email_alerts} onChange={set('email_alerts')}>Email me when someone asks for a seat, and when it's time to confirm a lift</Check>
        : <p className="text-sm text-slate-500">Email alerts aren't set up on this site yet. Turn on phone alerts on <a {...linkProps('/me')} className="font-semibold text-brand">My rides</a>.</p>}
      <h3 className="pt-2 font-bold">Your usual lift</h3>
      <p className="-mt-2 text-sm text-slate-600">Filled in for you each time you offer a lift.</p>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Leaving from"><input className="field" name="area" maxLength={40} value={f.area} onChange={set('area')} placeholder="Fallowfield" /></Field>
        <Field label="Usually leaving at"><input className="field" type="time" name="depart_time" value={f.depart_time} onChange={set('depart_time')} /></Field>
      </div>
      <Field label="Seats"><select className="field" name="seats" value={f.seats} onChange={set('seats')}>{[1, 2, 3, 4, 5, 6, 7].map(n => <option key={n} value={n}>{n}</option>)}</select></Field>
      <Field label="Notes"><input className="field" name="notes" maxLength={200} value={f.notes} onChange={set('notes')} /></Field>
      {error && <Alert>{error}</Alert>}
      <Button type="submit" busy={busy}>Save</Button>
    </form>
  );
}

function ChangePassword({ email, session, onDone }: { email: string; session: string; onDone: () => void }) {
  const [cur, setCur] = useState(''), [next, setNext] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const p = passwordProblem(next);
    if (p) { setError(p); return; }
    setBusy(true); setError('');
    try {
      const r = await api.account.password(session, await passwordKey(email, cur), await passwordKey(email, next));
      setSession(r.session); setCur(''); setNext(''); onDone();
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <details className="card p-5">
      <summary className="flex cursor-pointer items-center gap-2 font-bold"><KeyRound className="h-4 w-4" />Change password</summary>
      <form onSubmit={submit} className="mt-4 space-y-4" noValidate>
        <Field label="Current password"><input className="field" type="password" name="current-password" autoComplete="current-password" value={cur} onChange={e => setCur(e.target.value)} /></Field>
        <Field label="New password" hint="At least 10 characters"><input className="field" type="password" name="new-password" autoComplete="new-password" value={next} onChange={e => setNext(e.target.value)} /></Field>
        {error && <Alert>{error}</Alert>}
        <Button type="submit" busy={busy} disabled={!cur || !next}>Change password</Button>
      </form>
    </details>
  );
}

function DeleteAccount({ email, session }: { email: string; session: string }) {
  const [open, setOpen] = useState(false), [pw, setPw] = useState(''), [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  if (!open) return <Button variant="danger" onClick={() => setOpen(true)}><Trash2 className="h-4 w-4" />Delete my account</Button>;
  return (
    <form className="w-full space-y-3 rounded-xl bg-red-50 p-4" noValidate onSubmit={async e => {
      e.preventDefault(); setBusy(true); setError('');
      try { await api.account.remove(session, await passwordKey(email, pw)); setSession(null); navigate('/?deleted=1'); }
      catch (err: any) { setError(err.message); setBusy(false); }
    }}>
      <p className="text-sm font-semibold text-red-900">This permanently deletes your account, your lifts and their riders' requests. It can't be undone.</p>
      <Field label="Your password"><input className="field" type="password" name="delete-password" autoComplete="current-password" value={pw} onChange={e => setPw(e.target.value)} /></Field>
      <Check name="sure" checked={sure} onChange={setSure}>Yes, delete everything</Check>
      {error && <Alert>{error}</Alert>}
      <div className="flex gap-2">
        <Button type="submit" variant="danger" busy={busy} disabled={!pw || !sure}>Delete my account</Button>
        <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </form>
  );
}
