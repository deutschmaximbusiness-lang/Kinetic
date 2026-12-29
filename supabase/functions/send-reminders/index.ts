// Kinetic · Push-Erinnerungen an Einnahme-Tagen.
// Wird alle 10 Minuten vom Zeitplan (pg_cron) aufgerufen.
// Zusätzlich: angemeldete Nutzer können sich eine Test-Benachrichtigung schicken ({ test: true }).
import { createClient } from "jsr:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// Datum/Uhrzeit in der Zeitzone des Geräts
function localNow(tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}
const isoDay = (d: string) => (new Date(d + "T12:00:00Z").getUTCDay() || 7);
const addDays = (d: string, n: number) => {
  const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10);
};

// Gleiche Logik wie in der App: Ist heute eine Einnahme fällig und noch offen?
function dueToday(state: any, today: string): boolean {
  if (!state || state.doseTracking === false) return false;
  const days: number[] = Array.isArray(state.doseDays) && state.doseDays.length ? state.doseDays : [1, 4];
  if (!days.includes(isoDay(today))) return false;
  const past = (state.doses || []).map((d: any) => d.date).filter((d: string) => d && d <= today).sort();
  const last = past[past.length - 1];
  if (!last) return true;
  if (last === today) return false;
  const cov = !days.includes(isoDay(last)) && days.includes(isoDay(addDays(last, 1))) ? addDays(last, 1) : last;
  return cov < today;
}
// Wochenrückblick: Montag bis heute
function weekRecap(state: any, today: string): string {
  const ws = addDays(today, 1 - isoDay(today));
  const w = Object.entries(state.weights || {}).map(([d, kg]) => ({ d, kg: Number(kg) })).sort((a, b) => (a.d < b.d ? -1 : 1));
  const inWeek = w.filter((x) => x.d >= ws && x.d <= today);
  const before = w.filter((x) => x.d < ws).pop();
  const fmt = (n: number) => (n > 0 ? "+" : n < 0 ? "−" : "±") + Math.abs(n).toFixed(1).replace(".", ",");
  const parts: string[] = [];
  if (inWeek.length) {
    const ref = before ? before.kg : inWeek[0].kg;
    parts.push(`${fmt(inWeek[inWeek.length - 1].kg - ref)} kg`);
    parts.push(`${inWeek.length}× gewogen`);
  }
  if (state.doseTracking !== false) {
    const planned = Array.isArray(state.doseDays) && state.doseDays.length ? state.doseDays.length : 2;
    const taken = (state.doses || []).filter((d: any) => d.date >= ws && d.date <= today).length;
    parts.push(`${taken}/${planned} Einnahmen`);
  }
  if (!inWeek.length) return "Diese Woche noch kein Gewicht eingetragen. Kurz auf die Waage?";
  return "Deine Woche: " + parts.join(" · ");
}
const toMin = (t: string) => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ""); return m ? +m[1] * 60 + +m[2] : 9 * 60; };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const admin = createClient(URL_, SERVICE, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: cfg } = await admin.rpc("push_config");
  const c = cfg?.[0];
  if (!c?.vapid_private) return json(500, { error: "config" });
  webpush.setVapidDetails("mailto:noreply@kinetic-app.de", c.vapid_public, c.vapid_private);

  let body: any = {};
  try { body = await req.json(); } catch { /* leer */ }

  const send = async (sub: any, payload: unknown) => {
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload), { TTL: 6 * 3600, urgency: "high" });
      return "ok";
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) { await admin.from("push_subscriptions").delete().eq("id", sub.id); return "gone"; }
      return "error " + (e?.statusCode || e?.message);
    }
  };

  // Test-Benachrichtigung für den angemeldeten Nutzer
  if (body.test) {
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await admin.auth.getUser(token);
    if (!u?.user) return json(401, { error: "auth" });
    const { data: subs } = await admin.from("push_subscriptions").select("*").eq("user_id", u.user.id);
    const res = [];
    for (const s of subs || []) res.push(await send(s, { title: "Kinetic", body: "Erinnerungen sind aktiv. So sieht es an deinen Einnahme-Tagen aus.", url: "./?tab=einnahme" }));
    return json(200, { sent: res });
  }

  // Zeitplan
  if (req.headers.get("x-cron-secret") !== c.cron_secret) return json(401, { error: "forbidden" });
  const { data: subs } = await admin.from("push_subscriptions").select("*");
  if (!subs?.length) return json(200, { checked: 0 });

  // 0) Fällige Nachrichten an alle (im Dashboard geplant)
  const { data: due } = await admin.from("broadcasts").select("*").is("sent_at", null).lte("send_at", new Date().toISOString());
  const bcast: unknown[] = [];
  for (const b of due || []) {
    if (body.dry) { bcast.push({ id: b.id, would_send: subs.length }); continue; }
    // zuerst als verschickt markieren (nur wenn noch offen): so geht nie etwas doppelt raus
    const { data: claimed } = await admin.from("broadcasts").update({ sent_at: new Date().toISOString() }).eq("id", b.id).is("sent_at", null).select("id");
    if (!claimed?.length) continue;
    let ok = 0;
    for (const s of subs) if ((await send(s, { title: b.title, body: b.body, url: b.url, tag: "kinetic-news-" + b.id })) === "ok") ok++;
    await admin.from("broadcasts").update({ sent_count: ok }).eq("id", b.id);
    bcast.push({ id: b.id, sent: ok });
  }
  const ids = [...new Set(subs.map((s) => s.user_id))];
  const { data: states } = await admin.from("user_state").select("user_id, state").in("user_id", ids);
  const byUser = new Map((states || []).map((s) => [s.user_id, s.state]));

  const out: unknown[] = [];
  for (const s of subs) {
    const st = byUser.get(s.user_id);
    if (!st) continue;
    const now = localNow(s.tz || "Europe/Berlin");

    // 1) Einnahme-Erinnerung
    const r = st.remind;
    if (r?.on && s.last_sent !== now.date && now.minutes >= toMin(r.time) && dueToday(st, now.date)) {
      if (body.dry) out.push({ id: s.id, kind: "dose", would_send: true });
      else {
        const res = await send(s, { title: "Kinetic", body: "Heute ist Einnahme-Tag. Tippe zum Abhaken.", url: "./?tab=einnahme", tag: "kinetic-dose" });
        if (res === "ok") await admin.from("push_subscriptions").update({ last_sent: now.date }).eq("id", s.id);
        out.push({ id: s.id, kind: "dose", res });
        if (res === "gone") continue;
      }
    }

    // 3) Wochenrückblick: Sonntag ab 18 Uhr, einmal
    if (st.weeklyRecap?.on && isoDay(now.date) === 7 && now.minutes >= 18 * 60 && s.last_recap_sent !== now.date) {
      const text = weekRecap(st, now.date);
      if (body.dry) out.push({ id: s.id, kind: "recap", would_send: true, text });
      else {
        const res = await send(s, { title: "Dein Wochenrückblick", body: text, url: "./?tab=chart", tag: "kinetic-recap" });
        if (res === "ok") await admin.from("push_subscriptions").update({ last_recap_sent: now.date }).eq("id", s.id);
        out.push({ id: s.id, kind: "recap", res });
        if (res === "gone") continue;
      }
    }

    // 2) Wöchentliches Form-Foto (nur am gewählten Tag, wenn heute noch kein Foto gemacht wurde)
    const pr = st.photoRemind;
    if (pr?.on && isoDay(now.date) === Number(pr.day || 7) && s.last_photo_sent !== now.date
        && now.minutes >= toMin(pr.time) && st.lastPhotoDate !== now.date) {
      if (body.dry) out.push({ id: s.id, kind: "photo", would_send: true });
      else {
        const res = await send(s, { title: "Kinetic", body: "Zeit für dein wöchentliches Form-Foto.", url: "./?tab=fotos", tag: "kinetic-photo" });
        if (res === "ok") await admin.from("push_subscriptions").update({ last_photo_sent: now.date }).eq("id", s.id);
        out.push({ id: s.id, kind: "photo", res });
      }
    }
  }
  return json(200, { checked: subs.length, broadcasts: bcast, results: out });
});
