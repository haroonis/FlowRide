// Driver sign-in. The password never leaves the phone: the browser turns it into a key with
// PBKDF2-SHA256 (600,000 rounds, salted with the email) and only that key is sent. The server
// adds its own keyed hash before storing it.
import { useEffect, useState } from 'react';

const KEY = 'flowride:session';
let memory: string | null = null;
const enc = new TextEncoder();

export function getSession(): string | null {
  try { return localStorage.getItem(KEY) ?? memory; } catch { return memory; }
}
export function setSession(token: string | null) {
  memory = token;
  try { token ? localStorage.setItem(KEY, token) : localStorage.removeItem(KEY); } catch {}
  window.dispatchEvent(new Event('flowride:session'));
}
export function useSession(): string | null {
  const [s, set] = useState(getSession);
  useEffect(() => {
    const on = () => set(getSession());
    window.addEventListener('flowride:session', on);
    window.addEventListener('storage', on);
    return () => { window.removeEventListener('flowride:session', on); window.removeEventListener('storage', on); };
  }, []);
  return s;
}

export const PBKDF2_ROUNDS = 600_000; // OWASP 2023 recommendation for PBKDF2-HMAC-SHA256

export async function passwordKey(email: string, password: string): Promise<string> {
  const salt = enc.encode('flowride:v1:' + email.trim().toLowerCase());
  const base = await crypto.subtle.importKey('raw', enc.encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ROUNDS }, base, 256));
  let s = ''; for (const b of bits) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// NCSC: favour length over complexity, and block the most common passwords.
const COMMON = ['password', 'password1', 'password12', 'password123', 'qwertyuiop', '1234567890', '123456789', 'iloveyou', 'letmein123', 'manchester', 'flowride', 'abcdefghij', 'welcome123', 'football1'];
export function passwordProblem(pw: string): string | null {
  if (pw.length < 10) return 'Use at least 10 characters. Three random words work well.';
  if (pw.length > 200) return 'That password is too long';
  if (COMMON.includes(pw.toLowerCase()) || /^(.)\1+$/.test(pw)) return 'That password is too easy to guess';
  return null;
}
