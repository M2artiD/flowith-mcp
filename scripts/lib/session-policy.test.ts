import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SessionStore, markValidated, validateSession, refreshSession, assertBrowserAllowed, browserDisabled } from "./session-policy";

const jwt = (seconds: number) => "mock." + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString("base64url") + ".mock";
const initial = (seconds = 3600) => ({
  sessionId: "offline-test", accessToken: jwt(seconds), refreshToken: "fake-refresh",
  expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
  supabaseUrl: "https://example.invalid", supabaseKey: "fake-key", activeConvId: "canvas-a",
});
const fixture = () => {
  const dir = mkdtempSync(join(tmpdir(), "flowith-session-test-"));
  return { dir, file: join(dir, "session.json"), clean: () => rmSync(dir, { recursive: true, force: true }) };
};

test("only 2xx creates the 24-hour cache, and legacy cache is revalidated once", async () => {
  const s: any = initial(172800);
  s.validatedAt = new Date().toISOString(); // old format may represent a failed check
  let requests = 0;
  const fetcher: any = async () => { requests++; return new Response("[]", { status: 200 }); };
  await validateSession(s, () => {}, fetcher);
  expect(requests).toBe(1);
  expect(s.validationCacheVersion).toBe(2);
  await validateSession(s, () => {}, fetcher);
  expect(requests).toBe(1);
  const success = s.validatedAt;
  await validateSession(s, () => {}, (async () => new Response("busy", { status: 503 })) as any, Date.parse(success) + 86400001);
  expect(s.validatedAt).toBe(success);
  expect(s.validationRetryAt).toBeDefined();
});

test("429, 500 and timeout get a separate short retry, never a successful cache", async () => {
  for (const status of [429, 500, 0]) {
    const s: any = initial();
    let calls = 0;
    const fetcher: any = async () => { calls++; if (!status) throw new Error("offline timeout"); return new Response("busy", { status }); };
    await validateSession(s, () => {}, fetcher);
    expect(s.validatedAt).toBeUndefined();
    expect(s.validationCacheVersion).toBeUndefined();
    expect(s.validationRetryAt).toBeDefined();
    await validateSession(s, () => {}, fetcher);
    expect(calls).toBe(1);
  }
});

test("401/403 invalidate preflight state and actual JWT expiry overrides a warm cache", async () => {
  for (const status of [401, 403]) {
    const s: any = initial();
    expect(await validateSession(s, () => {}, (async () => new Response("denied", { status })) as any)).toBe(false);
    expect(s.validatedAt).toBeUndefined();
  }
  const expired: any = initial(-10);
  markValidated(expired);
  let calls = 0;
  expect(await validateSession(expired, () => {}, (async () => { calls++; return new Response("[]"); }) as any)).toBe(false);
  expect(calls).toBe(0);
});

test("refresh timeout preserves credentials and backs off, including expired access tokens", async () => {
  for (const seconds of [60, -10]) {
    const f = fixture();
    try {
      const store = new SessionStore<any>(f.file);
      store.save(initial(seconds));
      const s = store.read()!;
      let calls = 0;
      const exchange = async () => { calls++; throw new Error("offline timeout"); };
      if (seconds > 0) expect(await refreshSession(s, store, exchange)).toBe(false);
      else await expect(refreshSession(s, store, exchange)).rejects.toHaveProperty("code", "TOKEN_REFRESH_UNAVAILABLE");
      expect(store.read()!.refreshToken).toBe("fake-refresh");
      if (seconds > 0) expect(await refreshSession(s, store, exchange)).toBe(false);
      else await expect(refreshSession(s, store, exchange)).rejects.toHaveProperty("code", "TOKEN_REFRESH_UNAVAILABLE");
      expect(calls).toBe(1);
      expect(existsSync(f.file + ".refresh.lock")).toBe(false);
    } finally { f.clean(); }
  }
});

test("explicit refresh rejection retains credentials but expired access cannot pass validation", async () => {
  const f = fixture();
  try {
    const store = new SessionStore<any>(f.file);
    store.save(initial(-10));
    const s = store.read()!;
    expect(await refreshSession(s, store, async () => { throw Object.assign(new Error("rejected"), { status: 400 }); })).toBe(false);
    expect(store.read()!.refreshToken).toBe("fake-refresh");
    expect(await validateSession(s, () => {}, (async () => { throw Error("must not fetch"); }) as any)).toBe(false);
  } finally { f.clean(); }
});

test("an old canvas snapshot cannot overwrite a rotated credential pair", () => {
  const f = fixture();
  try {
    const a = new SessionStore<any>(f.file);
    a.save(initial());
    const stale = a.read()!;
    const b = new SessionStore<any>(f.file);
    const fresh = b.read()!;
    fresh.accessToken = jwt(7200);
    fresh.refreshToken = "fake-rotated";
    markValidated(fresh);
    b.save(fresh);
    stale.activeConvId = "canvas-b";
    a.save(stale);
    const saved = a.read()!;
    expect(saved.refreshToken).toBe("fake-rotated");
    expect(saved.accessToken).toBe(fresh.accessToken);
    expect(saved.activeConvId).toBe("canvas-b");
    expect(saved.validationCacheVersion).toBe(2);
    expect(existsSync(f.file + ".write.lock")).toBe(false);
  } finally { f.clean(); }
});

test("two independent processes share one refresh and both observe the rotated token", async () => {
  const f = fixture();
  try {
    new SessionStore<any>(f.file).save(initial(60));
    const moduleUrl = pathToFileURL(join(import.meta.dir, "session-policy.ts")).href;
    const worker = join(f.dir, "worker.ts");
    writeFileSync(worker, `
      import { SessionStore, refreshSession } from ${JSON.stringify(moduleUrl)};
      import { appendFileSync, writeFileSync, existsSync } from "node:fs";
      const [file, marker, ready, go] = process.argv.slice(2);
      const store = new SessionStore(file);
      const s = store.read();
      writeFileSync(ready, "ready");
      while (!existsSync(go)) await new Promise(r => setTimeout(r, 10));
      await refreshSession(s, store, async () => {
        appendFileSync(marker, "refresh\\n");
        await new Promise(r => setTimeout(r, 100));
        return { accessToken: "mock." + Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+3600})).toString("base64url") + ".mock", refreshToken:"fake-shared", expiresAt:new Date(Date.now()+3600000).toISOString(), userId:null };
      });
      if (s.refreshToken !== "fake-shared") throw new Error("did not observe refresh");
    `);
    const marker = join(f.dir, "count");
    const ready = [join(f.dir, "ready-a"), join(f.dir, "ready-b")];
    const go = join(f.dir, "go");
    const children = ready.map(r => Bun.spawn([process.execPath, worker, f.file, marker, r, go], { stdout: "pipe", stderr: "pipe", windowsHide: true }));
    const limit = Date.now() + 5000;
    while (!ready.every(existsSync) && Date.now() < limit) await new Promise(r => setTimeout(r, 10));
    expect(ready.every(existsSync)).toBe(true);
    writeFileSync(go, "go");
    const codes = await Promise.all(children.map(c => c.exited));
    const errors = await Promise.all(children.map(c => new Response(c.stderr).text()));
    expect(errors).toEqual(["", ""]);
    expect(codes).toEqual([0, 0]);
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1);
    expect(new SessionStore<any>(f.file).read()!.refreshToken).toBe("fake-shared");
  } finally { f.clean(); }
}, 10000);

test("silent mode rejects browser operations without performing any external action", () => {
  const previous = process.env.FLOWITH_NO_BROWSER;
  try {
    process.env.FLOWITH_NO_BROWSER = "1";
    expect(browserDisabled()).toBe(true);
    expect(() => assertBrowserAllowed()).toThrow("Browser interaction is disabled");
    delete process.env.FLOWITH_NO_BROWSER;
    expect(() => assertBrowserAllowed()).not.toThrow();
  } finally {
    if (previous === undefined) delete process.env.FLOWITH_NO_BROWSER;
    else process.env.FLOWITH_NO_BROWSER = previous;
  }
});
