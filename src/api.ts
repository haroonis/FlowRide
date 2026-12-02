export interface EventSummary {
  id: string; title: string; venue: string; address: string; starts_at: string; description: string;
  drivers?: number; seats_left?: number;
  planned?: number;          // lifts set up but not yet confirmed (count only)
  opens?: string; closes?: string; // when drivers can confirm lifts for this event
}
export interface PublicOffer { id: string; name: string; area: string; depart_time: string; seats: number; seats_left: number; notes: string }
export interface EventDetail extends EventSummary { offers: PublicOffer[]; planned: number; opens: string; closes: string }
/** Where a lift stands: hidden until confirmed in its window (opens → closes). */
export type Listing = 'listed' | 'confirm_now' | 'scheduled' | 'missed' | 'ended';
export interface Contact { phone: string; whatsapp: boolean }
export type Status = 'pending' | 'accepted' | 'declined' | 'cancelled';
export interface OfferView {
  kind: 'offer'; event: EventSummary;
  offer: { id: string; name: string; area: string; depart_time: string; seats: number; seats_left: number; notes: string; phone: string; whatsapp: boolean; created_at: string; confirmed_at: string | null; listing: Listing; opens: string; closes: string };
  requests: { id: string; name: string; area: string; passengers: number; message: string; status: Status; created_at: string; contact?: Contact }[];
  alerts: number;
}
export interface RequestView {
  kind: 'request'; event: EventSummary;
  request: { id: string; name: string; area: string; passengers: number; message: string; status: Status; phone: string; whatsapp: boolean; created_at: string };
  driver: { name: string; area: string; depart_time: string; notes: string; seats_left: number; contact?: Contact };
  alerts: number;
}
export type MeView = OfferView | RequestView;
export interface SiteConfig { controllerName: string; privacyEmail: string; retentionDays: number; publicUrl: string; hosting: string | null; pushKey: string | null }

export interface Profile {
  email: string; name: string; phone: string; whatsapp: boolean; email_alerts: boolean; email_available: boolean;
  defaults: { area: string; seats: number; depart_time: string; notes: string }; created_at: string;
}
export interface AccountView { user: Profile; alerts: number; offers: OfferView[] }
export interface AuthResult { session: string; user: Profile; recovery_code?: string }

export class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }

// Remember the last reply to each GET so the server can answer "304 Not Modified"
// (an empty response) when nothing has changed. Kept in memory only, never on disk.
const lastSeen = new Map<string, { etag: string; data: unknown }>();

async function call<T>(method: string, url: string, body?: unknown, token?: string): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const key = `${url}|${token ?? ''}`;
  const prev = method === 'GET' ? lastSeen.get(key) : undefined;
  if (prev) headers['If-None-Match'] = prev.etag;
  let res: Response;
  try {
    res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError(0, "Can't reach FlowRide. Check your connection and try again.");
  }
  if (res.status === 304 && prev) return prev.data as T;
  const data = await res.json().catch(() => null);
  const etag = res.headers.get('ETag');
  if (method === 'GET' && res.ok && etag && data !== null) lastSeen.set(key, { etag, data });
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Something went wrong (${res.status})`);
  if (data === null) throw new ApiError(res.status, 'Unexpected response from server');
  return data as T;
}

export const api = {
  config: () => call<SiteConfig>('GET', '/api/config'),
  events: () => call<EventSummary[]>('GET', '/api/events'),
  event: (id: string) => call<EventDetail>('GET', `/api/events/${encodeURIComponent(id)}`),
  offer: (session: string, eventId: string, body: object) => call<{ id: string; listing: Listing; opens: string; closes: string }>('POST', `/api/events/${encodeURIComponent(eventId)}/offers`, body, session),
  request: (offerId: string, body: object) => call<{ id: string; token: string }>('POST', `/api/offers/${encodeURIComponent(offerId)}/requests`, body),
  me: (token: string) => call<MeView>('GET', '/api/me', undefined, token),
  respond: (token: string, requestId: string, action: 'accept' | 'decline') => call<OfferView>('POST', `/api/me/requests/${requestId}/${action}`, {}, token),
  cancel: (token: string) => call<RequestView>('POST', '/api/me/cancel', {}, token),
  erase: (token: string) => call<{ deleted: true }>('DELETE', '/api/me', undefined, token),
  exportData: (token: string) => call<object>('GET', '/api/me/export', undefined, token),
  addAlert: (token: string, endpoint: string) => call<{ alerts: boolean }>('POST', '/api/me/push', { endpoint }, token),
  removeAlerts: (token: string) => call<{ alerts: boolean }>('DELETE', '/api/me/push', undefined, token),
  auth: {
    signup: (body: object) => call<AuthResult>('POST', '/api/auth/signup', body),
    login: (email: string, key: string) => call<AuthResult>('POST', '/api/auth/login', { email, key }),
    reset: (email: string, recovery_code: string, key: string) => call<AuthResult>('POST', '/api/auth/reset', { email, recovery_code, key }),
    logout: (session: string) => call('POST', '/api/auth/logout', {}, session),
  },
  account: {
    get: (s: string) => call<AccountView>('GET', '/api/account', undefined, s),
    update: (s: string, body: object) => call<AccountView>('PATCH', '/api/account', body, s),
    password: (s: string, current_key: string, new_key: string) => call<{ session: string }>('POST', '/api/account/password', { current_key, new_key }, s),
    exportData: (s: string) => call<object>('GET', '/api/account/export', undefined, s),
    remove: (s: string, key: string) => call<{ deleted: true }>('DELETE', '/api/account', { key }, s),
    confirm: (s: string, offerId: string) => call<OfferView>('POST', `/api/account/offers/${offerId}/confirm`, {}, s),
    share: (s: string, offerId: string, event_id: string, depart_time?: string) => call<{ id: string; listing: Listing; opens: string; closes: string }>('POST', `/api/account/offers/${offerId}/share`, { event_id, depart_time }, s),
    respond: (s: string, offerId: string, requestId: string, action: 'accept' | 'decline') => call<OfferView>('POST', `/api/account/offers/${offerId}/requests/${requestId}/${action}`, {}, s),
    removeOffer: (s: string, offerId: string) => call<{ deleted: true }>('DELETE', `/api/account/offers/${offerId}`, undefined, s),
    addAlert: (s: string, endpoint: string) => call<{ alerts: boolean }>('POST', '/api/account/push', { endpoint }, s),
    removeAlerts: (s: string) => call<{ alerts: boolean }>('DELETE', '/api/account/push', undefined, s),
  },
  admin: {
    events: (t: string) => call<(EventSummary & { drivers: number; requests: number; purged_at: string | null })[]>('GET', '/api/admin/events', undefined, t),
    event: (t: string, id: string) => call<any>('GET', `/api/admin/events/${id}`, undefined, t),
    create: (t: string, body: object) => call<EventSummary>('POST', '/api/admin/events', body, t),
    removeEvent: (t: string, id: string) => call('DELETE', `/api/admin/events/${id}`, undefined, t),
    removeOffer: (t: string, id: string) => call('DELETE', `/api/admin/offers/${id}`, undefined, t),
    removeRequest: (t: string, id: string) => call('DELETE', `/api/admin/requests/${id}`, undefined, t),
    purge: (t: string) => call<{ purged_events: number }>('POST', '/api/admin/purge', {}, t),
  },
};
