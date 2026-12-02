import { useState, type FormEvent } from 'react';
import { Car, Copy, Eye, EyeOff, KeyRound, LoaderCircle, MessageCircle } from 'lucide-react';
import { api } from '../api';
import { waShare } from '../format';
import { linkProps, navigate } from '../router';
import { passwordKey, passwordProblem, setSession } from '../session';
import { Alert, Button, Check, Field, LinkButton } from '../ui';

type Mode = 'signin' | 'signup' | 'reset';

/** Where to go after signing in: only same-site paths, never another website. */
function nextPath() {
  const n = new URLSearchParams(window.location.search).get('next') ?? '/me';
  return /^\/(?!\/)[\w\-./?=&%]*$/.test(n) ? n : '/me';
}

export default function Login() {
  const [mode, setMode] = useState<Mode>(() => (new URLSearchParams(window.location.search).get('mode') as Mode) || 'signin');
  const [recovery, setRecovery] = useState<string | null>(null);
  if (recovery) return <RecoveryCode code={recovery} onDone={() => navigate(nextPath(), true)} />;

  return (
    <div className="mx-auto max-w-md space-y-5">
      <div className="space-y-2 text-center">
        <span className="inline-flex rounded-2xl bg-sky-100 p-3 text-sky-800"><Car className="h-6 w-6" /></span>
        <h1 className="text-2xl font-extrabold">{mode === 'signup' ? 'Create a driver account' : mode === 'reset' ? 'Reset your password' : 'Sign in to drive'}</h1>
        <p className="text-sm text-slate-600">Drivers sign in so they can offer lifts, see who's asked for a seat, and share the same lift again next time. <b>Riders don't need an account.</b></p>
      </div>
      <div role="tablist" className="grid grid-cols-2 rounded-xl bg-slate-100 p-1 text-sm font-semibold">
        {(['signin', 'signup'] as const).map(m => (
          <button key={m} role="tab" aria-selected={mode === m} onClick={() => setMode(m)}
            className={`rounded-lg py-2 ${mode === m ? 'bg-white shadow-sm text-ink' : 'text-slate-600'}`}>{m === 'signin' ? 'Sign in' : 'Create account'}</button>
        ))}
      </div>
      {mode === 'signin' && <SignIn onForgot={() => setMode('reset')} />}
      {mode === 'signup' && <SignUp onRecovery={setRecovery} />}
      {mode === 'reset' && <Reset onRecovery={setRecovery} />}
    </div>
  );
}

function Password({ value, onChange, name, label, autoComplete, hint }: { value: string; onChange: (v: string) => void; name: string; label: string; autoComplete: string; hint?: string }) {
  const [show, setShow] = useState(false);
  return (
    <Field label={label} hint={hint}>
      <div className="relative">
        <input className="field pr-12" type={show ? 'text' : 'password'} name={name} autoComplete={autoComplete} value={value} onChange={e => onChange(e.target.value)} />
        <button type="button" onClick={() => setShow(s => !s)} aria-label={show ? 'Hide password' : 'Show password'}
          className="absolute inset-y-0 right-0 flex items-center px-3 text-slate-500 hover:text-ink">{show ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}</button>
      </div>
    </Field>
  );
}

function Working() {
  return <p className="flex items-center gap-2 text-sm text-slate-500"><LoaderCircle className="h-4 w-4 animate-spin" />Securing your password on this phone…</p>;
}

function SignIn({ onForgot }: { onForgot: () => void }) {
  const [email, setEmail] = useState(''), [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const r = await api.auth.login(email, await passwordKey(email, pw));
      setSession(r.session);
      navigate(nextPath(), true);
    } catch (err: any) { setError(err.message); setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="card space-y-4 p-5" noValidate>
      <Field label="Email"><input className="field" type="email" name="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} /></Field>
      <Password label="Password" name="password" autoComplete="current-password" value={pw} onChange={setPw} />
      {error && <Alert>{error}</Alert>}
      {busy && <Working />}
      <Button type="submit" className="w-full py-3.5" busy={busy} disabled={!email || !pw}>Sign in</Button>
      <button type="button" onClick={onForgot} className="w-full text-center text-sm font-semibold text-brand">Forgotten your password?</button>
    </form>
  );
}

function SignUp({ onRecovery }: { onRecovery: (code: string) => void }) {
  const [f, setF] = useState({ name: '', email: '', phone: '', pw: '', whatsapp: true, consent: false, adult: false });
  const set = <K extends keyof typeof f>(k: K) => (v: (typeof f)[K]) => setF(s => ({ ...s, [k]: v }));
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const pwProblem = f.pw ? passwordProblem(f.pw) : null;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const p = passwordProblem(f.pw);
    if (p) { setError(p); return; }
    setBusy(true); setError('');
    try {
      const r = await api.auth.signup({ name: f.name, email: f.email, phone: f.phone, whatsapp: f.whatsapp, consent: f.consent, adult: f.adult, key: await passwordKey(f.email, f.pw) });
      setSession(r.session);
      onRecovery(r.recovery_code!);
    } catch (err: any) { setError(err.message); setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="card space-y-4 p-5" noValidate>
      <Field label="Your name" hint="Riders see your first name; your full name only once you accept them">
        <input className="field" name="name" autoComplete="name" maxLength={40} value={f.name} onChange={e => set('name')(e.target.value)} />
      </Field>
      <Field label="Email" hint="For signing in, and alerts about your lifts. Never shown to anyone.">
        <input className="field" type="email" name="email" autoComplete="username" value={f.email} onChange={e => set('email')(e.target.value)} />
      </Field>
      <Field label="Mobile number" hint="Only shown to riders you accept">
        <input className="field" type="tel" inputMode="tel" name="phone" autoComplete="tel" value={f.phone} onChange={e => set('phone')(e.target.value)} placeholder="07700 900123" />
      </Field>
      <Check name="whatsapp" checked={f.whatsapp} onChange={set('whatsapp')}>Riders I accept can message me on WhatsApp</Check>
      <Password label="Password" name="new-password" autoComplete="new-password" value={f.pw} onChange={set('pw')}
        hint={pwProblem ?? 'At least 10 characters. Three random words are easy to remember and hard to guess.'} />
      <Check name="consent" checked={f.consent} onChange={set('consent')}>
        Store my details to arrange lifts, and share my name and number with riders I accept. I understand this shows which events I'm going to. My account is deleted if I don't use it for a year, or whenever I ask. <a {...linkProps('/privacy')} target="_blank" className="font-semibold text-brand underline">Privacy notice</a>
      </Check>
      <Check name="adult" checked={f.adult} onChange={set('adult')}>I'm 18 or over.</Check>
      {error && <Alert>{error}</Alert>}
      {busy && <Working />}
      <Button type="submit" className="w-full py-3.5" busy={busy} disabled={!f.consent || !f.adult || !f.name || !f.email || !f.phone || !f.pw}>Create account</Button>
    </form>
  );
}

function Reset({ onRecovery }: { onRecovery: (code: string) => void }) {
  const [email, setEmail] = useState(''), [code, setCode] = useState(''), [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const p = passwordProblem(pw);
    if (p) { setError(p); return; }
    setBusy(true); setError('');
    try {
      const r = await api.auth.reset(email, code, await passwordKey(email, pw));
      setSession(r.session);
      onRecovery(r.recovery_code!);
    } catch (err: any) { setError(err.message); setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="card space-y-4 p-5" noValidate>
      <p className="text-sm text-slate-600">Use the recovery code you saved when you created your account. Resetting signs you out on every other device.</p>
      <Field label="Email"><input className="field" type="email" name="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} /></Field>
      <Field label="Recovery code"><input className="field font-mono uppercase" name="recovery" autoComplete="off" value={code} onChange={e => setCode(e.target.value)} placeholder="ABCD-EFGH-JKLM-NPQR" /></Field>
      <Password label="New password" name="new-password" autoComplete="new-password" value={pw} onChange={setPw} hint="At least 10 characters" />
      {error && <Alert>{error}</Alert>}
      {busy && <Working />}
      <Button type="submit" className="w-full py-3.5" busy={busy} disabled={!email || !code || !pw}>Reset password</Button>
    </form>
  );
}

function RecoveryCode({ code, onDone }: { code: string; onDone: () => void }) {
  const [saved, setSaved] = useState(false), [copied, setCopied] = useState(false);
  return (
    <div className="mx-auto max-w-md space-y-4">
      <div className="card space-y-4 p-5" data-testid="recovery-code">
        <h1 className="flex items-center gap-2 text-xl font-extrabold"><KeyRound className="h-5 w-5 text-brand" />Save your recovery code</h1>
        <p className="text-sm text-slate-600">If you forget your password, this code is the only way back into your account. We can't show it again.</p>
        <p className="select-all rounded-xl bg-slate-100 p-4 text-center font-mono text-xl font-bold tracking-wider">{code}</p>
        <div className="flex flex-wrap gap-2">
          <LinkButton variant="wa" external href={waShare(`My FlowRide recovery code (keep private): ${code}`)}><MessageCircle className="h-4 w-4" />Send to myself on WhatsApp</LinkButton>
          <Button variant="outline" onClick={async () => { try { await navigator.clipboard.writeText(code); setCopied(true); } catch {} }}><Copy className="h-4 w-4" />{copied ? 'Copied' : 'Copy'}</Button>
        </div>
        <Check name="saved" checked={saved} onChange={setSaved}>I've saved my recovery code somewhere safe.</Check>
        <Button className="w-full py-3.5" disabled={!saved} onClick={onDone}>Continue</Button>
      </div>
    </div>
  );
}
