// Oura middleman for Brenda's Soft Life planner.
// Keeps the Oura keys and tokens on the server (never in the public repo or the browser).
// Routes:  POST /oura/start   (signed-in admin)  -> { url } to Oura's approve page
//          GET  /oura/callback (Oura sends you back here) -> saves tokens, returns to planner
//          POST /oura/sync    (signed-in admin)  -> latest sleep / readiness / resting HR + 7 days
//          POST /oura/unlink  (signed-in admin)
// Deploy with "Verify JWT" turned OFF (the callback comes from Oura with no login); the code checks logins itself.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CLIENT_ID = Deno.env.get("OURA_CLIENT_ID") ?? "";
const CLIENT_SECRET = Deno.env.get("OURA_CLIENT_SECRET") ?? "";
const PLANNER = Deno.env.get("PLANNER_URL") ?? "https://breegal.github.io/life-planner/soft/";
const REDIRECT = `${SB_URL}/functions/v1/oura/callback`;
const SCOPES = "daily heartrate";
const OURA = "https://api.ouraring.com";

const db = createClient(SB_URL, SERVICE, { auth: { persistSession: false } });
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

async function requireAdmin(req: Request) {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) return null;
  const { data, error } = await db.auth.getUser(jwt);
  if (error || !data.user) return null;
  const { data: p } = await db.from("profiles").select("is_admin").eq("id", data.user.id).maybeSingle();
  return p?.is_admin ? data.user : null;
}

async function saveTokens(t: any) {
  await db.from("oura_link").upsert({
    id: 1,
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_at: new Date(Date.now() + (Number(t.expires_in) || 86400) * 1000).toISOString(),
    state: null,
    linked_at: new Date().toISOString(),
  });
}

async function tokenCall(body: Record<string, string>) {
  const r = await fetch(`${OURA}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...body, client_id: CLIENT_ID, client_secret: CLIENT_SECRET }),
  });
  const t = await r.json().catch(() => ({}));
  if (!r.ok || !t.access_token) throw new Error("Oura token step failed: " + (t.error_description || t.error || r.status));
  return t;
}

async function accessToken() {
  const { data: row } = await db.from("oura_link").select("*").eq("id", 1).maybeSingle();
  if (!row?.access_token) return null;
  if (new Date(row.expires_at).getTime() - Date.now() > 5 * 60 * 1000) return row.access_token as string;
  const t = await tokenCall({ grant_type: "refresh_token", refresh_token: row.refresh_token });
  await saveTokens(t); // Oura refresh tokens are single-use, so always keep the new one
  return t.access_token as string;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
function la(d = new Date()) { // today in San Diego
  return new Date(d.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
}

async function pull(token: string, path: string, start: string, end: string) {
  const r = await fetch(`${OURA}/v2/usercollection/${path}?start_date=${start}&end_date=${end}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (r.status === 401) throw new Error("relink");
  if (!r.ok) return [];
  return (await r.json()).data ?? [];
}

const hm = (sec?: number) => (sec ? `${Math.floor(sec / 3600)}h ${String(Math.round((sec % 3600) / 60)).padStart(2, "0")}m` : null);

async function sync() {
  const token = await accessToken();
  if (!token) return json({ linked: false });
  const today = la(), start = new Date(today), end = new Date(today);
  start.setDate(start.getDate() - 7);
  end.setDate(end.getDate() + 1);
  const [s, r, a, p] = await Promise.all(
    ["daily_sleep", "daily_readiness", "daily_activity", "sleep"].map((x) => pull(token, x, iso(start), iso(end))),
  );
  const days: Record<string, any> = {};
  const D = (d: string) => (days[d] ??= { day: d });
  s.forEach((x: any) => (D(x.day).sleep = x.score));
  r.forEach((x: any) => (D(x.day).readiness = x.score));
  a.forEach((x: any) => (D(x.day).activity = x.score));
  // main night's sleep (long_sleep): Oura's "resting heart rate" = lowest HR that night
  p.filter((x: any) => x.type === "long_sleep").forEach((x: any) => {
    const d = D(x.day);
    if (!d._dur || x.total_sleep_duration > d._dur) {
      d._dur = x.total_sleep_duration;
      d.rhr = x.lowest_heart_rate ?? null;
      d.hrv = x.average_hrv ?? null;
    }
  });
  const week = Object.values(days).sort((x: any, y: any) => x.day.localeCompare(y.day)).slice(-7)
    .map((d: any) => ({ day: d.day, sleep: d.sleep ?? null, readiness: d.readiness ?? null, rhr: d.rhr ?? null, hrv: d.hrv ?? null, total: d._dur ?? null, activity: d.activity ?? null }));
  const last = [...week].reverse().find((d) => d.sleep != null || d.readiness != null) ?? null;
  return json({
    linked: true,
    day: last?.day ?? null,
    sleep: last?.sleep ?? null,
    readiness: last?.readiness ?? null,
    activity: last?.activity ?? null,
    total: hm(last?.total ?? undefined),
    rhr: last?.rhr != null ? `${last.rhr} bpm` : null,
    hrv: last?.hrv != null ? `${last.hrv} ms` : null,
    week,
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const route = new URL(req.url).pathname.split("/").filter(Boolean).pop();
  try {
    if (route === "callback") {
      const u = new URL(req.url), code = u.searchParams.get("code"), state = u.searchParams.get("state");
      const back = (q: string) => Response.redirect(`${PLANNER}?oura=${q}#home`, 302);
      if (!code || !state) return back("cancelled");
      const { data: row } = await db.from("oura_link").select("state,state_at").eq("id", 1).maybeSingle();
      const fresh = row?.state_at && Date.now() - new Date(row.state_at).getTime() < 15 * 60 * 1000;
      if (!row?.state || row.state !== state || !fresh) return back("expired");
      await saveTokens(await tokenCall({ grant_type: "authorization_code", code, redirect_uri: REDIRECT }));
      return back("linked");
    }
    if (!(await requireAdmin(req))) return json({ error: "Only Brenda's admin login can do this." }, 401);
    if (route === "start") {
      if (!CLIENT_ID || !CLIENT_SECRET) return json({ error: "Oura keys are not set in Supabase yet." }, 500);
      const state = crypto.randomUUID();
      await db.from("oura_link").upsert({ id: 1, state, state_at: new Date().toISOString() });
      const q = new URLSearchParams({ response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT, scope: SCOPES, state });
      return json({ url: `https://cloud.ouraring.com/oauth/authorize?${q}` });
    }
    if (route === "sync") return await sync();
    if (route === "unlink") {
      await db.from("oura_link").delete().eq("id", 1);
      return json({ linked: false });
    }
    return json({ error: "Unknown route" }, 404);
  } catch (e) {
    const m = String((e as Error).message || e);
    return json(m === "relink" ? { linked: false, relink: true } : { error: m }, m === "relink" ? 200 : 500);
  }
});
