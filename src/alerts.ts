// "Alerts": free browser push notifications for My rides. Nothing is sent without the person
// pressing "Turn on alerts" and allowing it in the browser's own prompt.
import { api } from './api';
import { isNativeApp } from './native';

const FLAG = 'flowride:alerts';
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
const standalone = () => window.matchMedia?.('(display-mode: standalone)').matches || (navigator as any).standalone === true;

export type AlertSupport = 'ok' | 'ios-install' | 'unsupported' | 'blocked';
export function alertSupport(): AlertSupport {
  if (isNativeApp()) return 'unsupported';
  if (isIOS() && !standalone()) return 'ios-install';      // iPhone: only works once added to the Home Screen
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  return 'ok';
}

export function alertsWanted(): boolean {
  try { return localStorage.getItem(FLAG) === 'on' && Notification.permission === 'granted'; } catch { return false; }
}

function keyBytes(b64url: string) {
  const s = atob(b64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64url.length + 3) % 4));
  return Uint8Array.from(s, c => c.charCodeAt(0));
}

async function subscription(create: boolean): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.ready;
  const existing = await reg.pushManager.getSubscription();
  if (existing || !create) return existing;
  const { pushKey } = await api.config();
  if (!pushKey) throw new Error('Alerts are not available on this server');
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(pushKey) });
}

/** Turns alerts on for these bookings on this device. */
export async function enableAlerts(tokens: string[], session: string | null = null): Promise<void> {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Alerts were not allowed. You can change this in your browser settings.');
  const sub = await subscription(true);
  if (!sub) throw new Error('Could not turn on alerts');
  try { localStorage.setItem(FLAG, 'on'); } catch {}
  await Promise.all([...tokens.map(t => api.addAlert(t, sub.endpoint)), ...(session ? [api.account.addAlert(session, sub.endpoint)] : [])]);
}

/** Makes sure bookings added later also alert this device. Quiet: no prompts. */
const registered = new Set<string>();
export async function syncAlerts(tokens: string[], session: string | null = null): Promise<void> {
  if (!alertsWanted()) return;
  const sub = await subscription(false).catch(() => null);
  if (!sub) return;
  const add = (key: string, work: () => Promise<unknown>) => registered.has(key) ? null : work().then(() => registered.add(key), () => {});
  await Promise.all([...tokens.map(t => add(t, () => api.addAlert(t, sub.endpoint))), session ? add(session, () => api.account.addAlert(session, sub.endpoint)) : null]);
}

export async function disableAlerts(tokens: string[], session: string | null = null): Promise<void> {
  try { localStorage.removeItem(FLAG); } catch {}
  await Promise.all([...tokens.map(t => api.removeAlerts(t).catch(() => {})), session ? api.account.removeAlerts(session).catch(() => {}) : null]);
  const sub = await subscription(false).catch(() => null);
  await sub?.unsubscribe().catch(() => {});
}
