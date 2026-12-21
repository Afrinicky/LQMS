import type { SetupStatus, SystemModule } from '../../shared/types/api';

export type OfficeOpenPayload = { storageArea: string; storedName: string; originalName: string; docId: number; versionId: number };
export type OfficeOpenResult = { ok: boolean; watchId?: string; error?: string };
export type OfficeFileChangedPayload = { watchId: string; docId: number; versionId: number; originalName: string; mimeGuess: string; bytes: Uint8Array };

declare global {
  interface Window {
    sechLims?: {
      apiBaseUrl: string;
      relaunch?: () => void;
      // "Open in Microsoft Office" round-trip — present only inside the packaged
      // Electron app; absent in the plain browser/dev-server preview.
      openInOffice?: (payload: OfficeOpenPayload) => Promise<OfficeOpenResult>;
      stopOfficeWatch?: (watchId: string) => void;
      checkOfficeNow?: (watchId: string) => Promise<{ ok: boolean; error?: string }>;
      onOfficeFileChanged?: (callback: (payload: OfficeFileChangedPayload) => void) => () => void;
    };
  }
}

// Resolve the API base URL, most-authoritative source first:
//  1. window.sechLims.apiBaseUrl — set by the Electron preload from the actual
//     host:port the embedded API bound to (handles fallback ports).
//  2. VITE_API_BASE_URL — explicit build-time override.
//  3. Same origin — the packaged app loads the renderer from
//     http://127.0.0.1:<port>/ served by the API itself, so "/api" on the same
//     origin is always correct and survives fallback ports. (Skipped on the
//     Vite dev server at :5173, where the API lives on a different port.)
//  4. Localhost default for plain browser/dev use.
//
// The native mobile app (Capacitor) is NOT served same-origin — it loads from
// capacitor://localhost — so it stores the Host address the user enters on the
// "Connect to Host" screen under API_BASE_OVERRIDE_KEY. That saved value takes
// priority so the same build reaches the Host over LAN, Tailscale or a tunnel.
export const API_BASE_OVERRIDE_KEY = 'sech_lims_api_base';

export function getApiBaseOverride(): string | null {
  try { return typeof localStorage !== 'undefined' ? localStorage.getItem(API_BASE_OVERRIDE_KEY) : null; } catch { return null; }
}
/** Persist (or clear) the Host API base URL. Caller reloads to apply. */
export function setApiBaseOverride(url: string | null) {
  try {
    if (url && url.trim()) localStorage.setItem(API_BASE_OVERRIDE_KEY, url.trim().replace(/\/+$/, ''));
    else localStorage.removeItem(API_BASE_OVERRIDE_KEY);
  } catch { /* storage unavailable */ }
}

/** True when running inside the Capacitor native shell (Android/iOS app). */
export function isNativeApp(): boolean {
  return Boolean((window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.());
}

function resolveApiBase(): string {
  const override = getApiBaseOverride();
  if (override) return `${override}/api`;
  const fromPreload = window.sechLims?.apiBaseUrl;
  if (fromPreload) return fromPreload;
  const fromEnv = import.meta.env.VITE_API_BASE_URL;
  if (fromEnv) return fromEnv;
  // A native shell has no useful same-origin (capacitor://localhost) — the app
  // routes the user to the Host-connection screen until an override is saved.
  if (!isNativeApp() && typeof location !== 'undefined' && /^https?:$/.test(location.protocol) && location.port !== '5173') {
    return `${location.origin}/api`;
  }
  return 'http://127.0.0.1:4317/api';
}

export const API_BASE = resolveApiBase();
/** Whether the app still needs the user to configure a Host address (native only). */
export function needsHostConfig(): boolean {
  return isNativeApp() && !getApiBaseOverride();
}
console.log('[renderer] API_BASE resolved to', API_BASE);

/*
 * A window that keeps a sign-in of its own.
 *
 * The print window can be opened by the Result Filler, in a browser that may
 * be signed in to this host as somebody else in another tab, and a person may
 * sign in to the window as themselves to authorise a report. Either way the
 * window's session is held for that window alone, in its session storage, and
 * the browser's own session is left as it was. Once a window holds its own
 * session it never falls back to the browser's: signed out, it stays signed
 * out until somebody signs in to it.
 */
const WINDOW_SESSION_KEY = 'sech_lims_window_session';

function windowSession(): string | null {
  try { return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(WINDOW_SESSION_KEY) : null; } catch { return null; }
}

/** Whether this window keeps a sign-in of its own. */
export function hasWindowSession(): boolean { return windowSession() !== null; }

/** From now on this window keeps its own sign-in, starting signed out. */
export function beginWindowSession() {
  try { if (windowSession() === null) sessionStorage.setItem(WINDOW_SESSION_KEY, ''); } catch { /* storage unavailable */ }
}

// A window opened with a handoff code holds its own session from its first
// request: nothing may be asked under the browser's session before the code
// has been exchanged.
if (typeof location !== 'undefined' && /(^#|&)handoff=/.test(location.hash)) beginWindowSession();

export function getToken() {
  const held = windowSession();
  if (held !== null) return held || null;
  return localStorage.getItem('sech_lims_token');
}
export function setToken(token: string | null) {
  if (windowSession() !== null) { try { sessionStorage.setItem(WINDOW_SESSION_KEY, token ?? ''); } catch { /* storage unavailable */ } return; }
  if (token) localStorage.setItem('sech_lims_token', token); else localStorage.removeItem('sech_lims_token');
}

/**
 * A call the server refused. The status and the server's own payload travel
 * with the message, because some refusals carry an answer with them — a FEFO
 * warning names the older batch that should have been issued, and the screen
 * can only offer "issue that one instead" if it can see which one.
 */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly data: Record<string, unknown>, readonly method = 'GET') {
    super(message);
    this.name = 'ApiError';
  }
}

/** True when the server refused the call because of who the caller is. */
export function isPermissionDenied(e: unknown): boolean {
  return e instanceof ApiError && e.status === 403;
}

/**
 * The text a screen should put in its error banner for a failed call — empty
 * when a READ was refused on permission grounds.
 *
 * A person who may not reach something is never told they may not reach it.
 * Screens hide what their user has no right to; a red "Permission denied"
 * across a module the person legitimately opened is the opposite of that — it
 * announces the existence of the very thing that was meant to be out of sight,
 * and it does so for a restriction on one item inside the module. So a refused
 * read resolves to nothing to show. A refused WRITE keeps its message: the
 * control should have been hidden, and if one slipped through, silence would
 * leave the person clicking a button that does nothing.
 */
export function errorText(e: unknown): string {
  if (e instanceof ApiError && e.status === 403 && (e.method === 'GET' || e.method === 'HEAD')) return '';
  return e instanceof Error ? e.message : String(e ?? '');
}

/**
 * A read whose subject the caller may not be entitled to. A refusal comes back
 * as `fallback` instead of throwing, so one restricted item inside a module
 * cannot take down the loader that fetches the rest of it. Every other failure
 * (offline, server fault) still throws and still reaches the banner.
 */
export async function apiRead<T>(path: string, fallback: T): Promise<T> {
  try { return await api<T>(path); } catch (e) { if (isPermissionDenied(e)) return fallback; throw e; }
}

/**
 * How many writes have failed, and how many have succeeded, this session.
 *
 * A page reports an outcome by putting a sentence in its own state —
 * `catch (e) { setError(errorText(e)) }`. Do the same thing twice and it fails
 * the same way twice, so that state is set to a string it already holds, React
 * compares the two, finds them equal, and does nothing at all: no re-render, no
 * effect, no message. The person sees an answer the first time they are told
 * off and silence every time after, which reads as the application ignoring
 * them.
 *
 * Nothing inside React can tell those two cases apart, because to React nothing
 * happened. The request layer can: it knows a write just came back, and whether
 * it came back a refusal. These counters are what the message component watches
 * so that the second identical refusal is still an event.
 *
 * Reads are deliberately not counted. A register reloading in the background,
 * or a poll, must never re-raise a sentence that is already on screen.
 */
let writeFailures = 0;
let writeSuccesses = 0;
const outcomeWatchers = new Set<() => void>();

export function writeOutcomeCounts() { return { failures: writeFailures, successes: writeSuccesses }; }

export function onWriteOutcome(fn: () => void): () => void {
  outcomeWatchers.add(fn);
  return () => { outcomeWatchers.delete(fn); };
}

function recordOutcome(method: string, ok: boolean) {
  if (method === 'GET' || method === 'HEAD') return;
  if (ok) writeSuccesses++; else writeFailures++;
  for (const fn of outcomeWatchers) fn();
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (!(options.body instanceof FormData)) headers.set('Content-Type', 'application/json');
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const method = String(options.method ?? 'GET').toUpperCase();
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, { ...options, headers });
  } catch (e) {
    recordOutcome(method, false);
    throw e;
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText })) as Record<string, unknown>;
    recordOutcome(method, false);
    throw new ApiError(String(body.error ?? response.statusText), response.status, body, method);
  }
  recordOutcome(method, true);
  return response.json() as Promise<T>;
}

export const getSetupStatus = () => api<SetupStatus>('/setup/status');
export const getModules = () => api<SystemModule[]>('/system-modules');
