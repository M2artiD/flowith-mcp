import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { CliError } from "./http";
import { jwtExpiresInMs, REFRESH_AHEAD_MS, type RefreshedTokens } from "./session";

export interface SessionState {
  sessionId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: string;
  validatedAt?: string;
  validationCacheVersion?: number;
  validationRetryAt?: string;
  refreshRetryAt?: string;
  refreshRejected?: boolean;
}
export const TOKEN_VALIDATION_CACHE_MS = 24 * 60 * 60 * 1000;
export const TOKEN_RETRY_MS = 30_000;
const CACHE_VERSION = 2;
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/**
 * Exclusive cross-process locks. A dead owner's lock is reported explicitly,
 * never stolen: automatic unlink/recreate has a race with another new owner.
 * Normal completion (including exceptions) always releases the owner's lock.
 */
function tryLock(file: string): (() => void) | null {
  mkdirSync(dirname(file), { recursive: true });
  const owner = JSON.stringify({ pid: process.pid, id: crypto.randomUUID() });
  try { writeFileSync(file, owner, { flag: "wx", mode: 0o600 }); }
  catch (error: any) {
    if (error?.code !== "EEXIST") throw error;
    try {
      const prior = JSON.parse(readFileSync(file, "utf8"));
      if (Number.isInteger(prior.pid) && prior.pid > 0) {
        try { process.kill(prior.pid, 0); }
        catch (e: any) {
          if (e?.code === "ESRCH") {
            throw new CliError("A previous process left a session lock. No credentials were changed.", "SESSION_LOCK_STALE", { lockFile: file });
          }
        }
      }
    } catch (e) { if (e instanceof CliError) throw e; }
    return null;
  }
  return () => {
    try { if (readFileSync(file, "utf8") === owner) unlinkSync(file); } catch {}
  };
}
function withSyncLock<T>(file: string, fn: () => T): T {
  const deadline = Date.now() + 3_000;
  for (;;) {
    const release = tryLock(file);
    if (release) { try { return fn(); } finally { release(); } }
    if (Date.now() >= deadline) throw new CliError("Session storage is busy; retry shortly.", "SESSION_BUSY");
    sleepSync(15);
  }
}
export async function withRefreshLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 25_000;
  for (;;) {
    const release = tryLock(file + ".refresh.lock");
    if (release) { try { return await fn(); } finally { release(); } }
    if (Date.now() >= deadline) throw new CliError("Another process is refreshing the session; retry shortly.", "SESSION_BUSY");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** Atomic saves, merging only fields changed since this object was loaded. */
export class SessionStore<T extends SessionState> {
  private snapshots = new WeakMap<T, T>();
  constructor(readonly file: string) {}
  track(value: T): T { this.snapshots.set(value, clone(value)); return value; }
  read(): T | null {
    if (!existsSync(this.file)) return null;
    return this.track(JSON.parse(readFileSync(this.file, "utf8")) as T);
  }
  adopt(target: T, source: T) {
    for (const key of Object.keys(target)) delete (target as any)[key];
    Object.assign(target, source);
    this.track(target);
  }
  save(value: T) {
    withSyncLock(this.file + ".write.lock", () => {
      const before = this.snapshots.get(value);
      const latest = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) as T : null;
      let next = clone(value);
      if (before && latest) {
        if (latest.sessionId !== before.sessionId) {
          throw new CliError("The saved session changed in another process; retry this operation.", "SESSION_CHANGED");
        }
        const changes = [...new Set([...Object.keys(before), ...Object.keys(value)])]
          .filter(key => JSON.stringify((before as any)[key]) !== JSON.stringify((value as any)[key]));
        const credentialsChanged = changes.some(key => ["accessToken", "refreshToken", "expiresAt"].includes(key));
        if (credentialsChanged && latest.accessToken !== before.accessToken) {
          throw new CliError("Session credentials changed in another process; retry this operation.", "SESSION_CHANGED");
        }
        next = clone(latest);
        for (const key of changes) {
          // An observation about an old access token must not overwrite new-token state.
          if (latest.accessToken !== before.accessToken && /^(validatedAt|validationCacheVersion|validationRetryAt|refreshRetryAt|refreshRejected)$/.test(key)) continue;
          if (Object.hasOwn(value, key)) (next as any)[key] = (value as any)[key];
          else delete (next as any)[key];
        }
      }
      const temp = this.file + "." + process.pid + "." + crypto.randomUUID() + ".tmp";
      try {
        writeFileSync(temp, JSON.stringify(next, null, 2), { flag: "wx", mode: 0o600 });
        renameSync(temp, this.file);
        try { chmodSync(this.file, 0o600); } catch {}
      } finally { try { unlinkSync(temp); } catch {} }
      // Keep caller's per-command canvas override, but remember its current view.
      // Credentials may have advanced while an unrelated field was being saved.
      if (next.accessToken !== value.accessToken) {
        value.accessToken = next.accessToken;
        value.refreshToken = next.refreshToken;
        value.expiresAt = next.expiresAt;
        for (const key of ["validatedAt", "validationCacheVersion", "validationRetryAt", "refreshRetryAt", "refreshRejected"]) {
          if (Object.hasOwn(next, key)) (value as any)[key] = (next as any)[key];
          else delete (value as any)[key];
        }
      }
      this.track(value);
    });
  }
}

export function markValidated(session: SessionState, now = Date.now()) {
  session.validatedAt = new Date(now).toISOString();
  session.validationCacheVersion = CACHE_VERSION;
  delete session.validationRetryAt;
}

function retryPending(value: string | undefined, now: number) {
  const remaining = value ? Date.parse(value) - now : 0;
  return remaining > 0 && remaining <= TOKEN_RETRY_MS;
}

export async function validateSession<T extends SessionState & { supabaseUrl: string; supabaseKey: string }>(
  session: T, save: (value: T) => void, fetcher: typeof fetch = fetch, now = Date.now(),
): Promise<boolean> {
  // A cached preflight never overrides the JWT's actual expiry.
  if (jwtExpiresInMs(session.accessToken) <= 0) return false;
  const age = session.validatedAt ? now - Date.parse(session.validatedAt) : Infinity;
  // Legacy validatedAt mixed successes with failures. Revalidate it once; no re-login.
  if (session.validationCacheVersion === CACHE_VERSION && age >= 0 && age < TOKEN_VALIDATION_CACHE_MS) return true;
  if (retryPending(session.validationRetryAt, now)) return true;
  let response: Response | undefined;
  try {
    response = await fetcher(session.supabaseUrl.replace(/\/$/, "") + "/rest/v1/conversation?select=id&limit=1", {
      headers: { apikey: session.supabaseKey, Authorization: "Bearer " + session.accessToken },
      signal: AbortSignal.timeout(5_000),
    });
  } catch { /* An inconclusive preflight may defer to the actual operation. */ }
  if (response?.status === 401 || response?.status === 403) {
    delete session.validatedAt;
    delete session.validationCacheVersion;
    delete session.validationRetryAt;
    save(session);
    return false;
  }
  if (response?.ok) markValidated(session, now);
  else session.validationRetryAt = new Date(now + TOKEN_RETRY_MS).toISOString();
  save(session);
  return true;
}

export async function refreshSession<T extends SessionState>(
  session: T, store: SessionStore<T>, exchange: (value: T) => Promise<RefreshedTokens>,
): Promise<boolean> {
  if (!session.refreshToken || jwtExpiresInMs(session.accessToken) > REFRESH_AHEAD_MS) return false;
  return withRefreshLock(store.file, async () => {
    const latest = store.read();
    if (!latest || latest.sessionId !== session.sessionId) {
      throw new CliError("Session changed while waiting for refresh; retry the operation.", "SESSION_CHANGED");
    }
    store.adopt(session, latest);
    if (!session.refreshToken || jwtExpiresInMs(session.accessToken) > REFRESH_AHEAD_MS) return false;
    if (retryPending(session.refreshRetryAt, Date.now())) {
      if (session.refreshRejected || jwtExpiresInMs(session.accessToken) > 0) return false;
      throw new CliError("Session refresh is temporarily unavailable; retry after the short backoff.", "TOKEN_REFRESH_UNAVAILABLE", { retryAfter: session.refreshRetryAt });
    }
    let tokens: RefreshedTokens;
    try { tokens = await exchange(session); }
    catch (error: any) {
      const rejected = [400, 401, 403].includes(error?.status);
      session.refreshRetryAt = new Date(Date.now() + TOKEN_RETRY_MS).toISOString();
      session.refreshRejected = rejected;
      // Preserve the refresh token even on rejection; no failed network call
      // should destructively rewrite the user's credential chain.
      store.save(session);
      if (rejected || jwtExpiresInMs(session.accessToken) > 0) return false;
      throw new CliError("Could not refresh the expired access token because of a temporary service or network error. Saved credentials were preserved.", "TOKEN_REFRESH_UNAVAILABLE", { retryAfter: session.refreshRetryAt });
    }
    session.accessToken = tokens.accessToken;
    session.refreshToken = tokens.refreshToken;
    session.expiresAt = tokens.expiresAt;
    delete session.refreshRetryAt;
    delete session.refreshRejected;
    markValidated(session);
    store.save(session);
    return true;
  });
}

export function browserDisabled() { return process.env.FLOWITH_NO_BROWSER === "1"; }
export function assertBrowserAllowed() {
  if (browserDisabled()) throw new CliError("Browser interaction is disabled for this call. Use the explicit login tool when authorization is needed.", "BROWSER_DISABLED");
}
