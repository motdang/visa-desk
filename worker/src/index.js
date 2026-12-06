import { handle as payVerify, checkSlip, slipOn } from "./pay/verify.js";

// Fixed-price items a page may ask to be paid for. The amount checked is this one,
// never one sent by the browser.
const FIXED = { plan: { baht: 2000, ref: "CMVD-EST", what: "Written plan" } };

async function fixedPay(request, env, ctx, origin) {
  if (request.method === "GET") return json({ on: slipOn(env) }, 200, origin);
  if (request.method !== "POST") return json({ ok: false, why: "unread" }, 405, origin);
  let form;
  try { form = await request.formData(); } catch (e) { return json({ ok: false, why: "nofile" }, 400, origin); }
  const item = FIXED[str(form.get("item"))];
  if (!item) return json({ ok: false, why: "unread" }, 400, origin);
  const r = await checkSlip(env, form.get("slip"), item.baht);
  if (!r.ok) return json({ ok: false, why: r.why }, 200, origin);
  const ref = `${item.ref}-${r.transRef.slice(-6)}`;
  const key = env.RESEND_API_KEY || env.RESEND_KEY;
  if (key && env.PAY_MAIL_TO && env.PAY_MAIL_FROM) {
    const m = fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.PAY_MAIL_FROM, to: env.PAY_MAIL_TO.split(","),
        subject: `Paid: ฿${item.baht} · ${item.what} · ${ref}`,
        text: `฿${item.baht} for ${item.what.toLowerCase()}.\nReference given to the payer: ${ref}\n` +
          `Bank reference: ${r.transRef}\nConfirmed by SlipOK on chiangmaivisadesk.com.` }) }).catch(() => {});
    if (ctx && ctx.waitUntil) ctx.waitUntil(m); else await m;
  }
  return json({ ok: true, ref, amount: item.baht }, 200, origin);
}
/**
 * Quote + partner intake for the site.
 *
 * POST /quote   { name, contact, visa, need, date, where, notes, ref, idempotencyKey }
 * GET  /health
 *
 * Writes the enquiry to D1 with its referral token, then emails everyone on
 * the desk. The token is what the commission is calculated from, so it is
 * stored even when the email step fails.
 *
 * Recipients come from the DESK_RECIPIENTS secret — a comma-separated list —
 * so the addresses are not in this repository:
 *
 *     wrangler secret put DESK_RECIPIENTS
 *
 * TWO BOOKS OF BUSINESS SHARE THIS WORKER.
 *   line=th  Thailand-side work, shared with the partner agency. Goes to
 *            DESK_RECIPIENTS and is stamped ORIGIN_CODE.
 *   line=us  Thai nationals applying for US visas. A separate book. Goes to
 *            US_RECIPIENTS and is stamped ORIGIN_CODE_US. It does not reach
 *            the Thailand-side recipient list.
 *   line=wl  Someone wanting a licensed copy of this site for their own city.
 *            Goes to WL_RECIPIENTS and is stamped ORIGIN_CODE_WL.
 *   line=plan The ฿2,000 written plan on /answers/ pages, which Nan writes.
 *            Goes to PLAN_RECIPIENTS only and is stamped ORIGIN_CODE_PLAN.
 *
 * A licensed copy carries a licence id in its config. That id rides on every
 * enquiry it sends and is stored beside the origin, so a licensed deployment
 * is counted whether or not anyone remembers to invoice it.
 *
 * ATTRIBUTION HAS TWO LAYERS.
 *   origin  — set here from ORIGIN_CODE, never from the request body. Every
 *             enquiry that comes through this site carries it, so the desk's
 *             commission does not depend on a URL parameter surviving.
 *   ref     — an optional partner code carried in from ?ref=. It sits beside
 *             the origin and is paid out of the desk's share, not instead of it.
 */

// SITE_ORIGIN may list several origins, comma separated, so the site works at
// its pages.dev address before the domain is pointed at it.
function allowed(request, env) {
  const list = String(env.SITE_ORIGIN || "*").split(",").map((s) => s.trim()).filter(Boolean);
  if (list.includes("*")) return "*";
  const sent = request.headers.get("origin") || "";
  return list.includes(sent) ? sent : list[0];
}

const CORS = (origin) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Idempotency-Key",
  "Access-Control-Max-Age": "86400"
});

// Fields the page is allowed to set. "origin" is deliberately not among them:
// it is stamped here, from the Worker's own config, so an enquiry that came
// through this site carries the desk's attribution whatever the URL said.
const FIELDS = ["name", "contact", "visa", "need", "date", "where", "who", "notes", "ref", "page", "landing", "licence"];
const LINES = ["th", "us", "wl", "plan"];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = allowed(request, env);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS(origin) });
    if (url.pathname === "/health") return json({ ok: true }, 200, origin);
    // The translation payment box (nanobotco-pay, Nan 2026-10-12): GET says whether the
    // slip check is on, POST takes the slip. Same CORS allowance as the quote form.
    if (url.pathname === "/pay/verify") {
      const r = await payVerify(request, env, { prices: { new: [1500, 5, 500], check: [500, 5, 150], stamp: 100 },
        refPrefix: "CMVD", site: "chiangmaivisadesk.com" }, { waitUntil: ctx && ctx.waitUntil ? (p) => ctx.waitUntil(p) : null });
      const h = new Headers(r.headers);
      for (const [k, v] of Object.entries(CORS(origin))) h.set(k, v);
      h.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      return new Response(r.body, { status: r.status, headers: h });
    }
    // One fixed price (site/pay/fixed.js): the page names the item, the price comes from FIXED above.
    if (url.pathname === "/pay/fixed") return fixedPay(request, env, ctx, origin);
    if (url.pathname !== "/quote" || request.method !== "POST") return json({ error: "not found" }, 404, origin);

    let body;
    try { body = await request.json(); } catch (e) { return json({ error: "bad json" }, 400, origin); }

    if (body.company) return json({ ok: true }, 202, origin);          // bait field filled: drop quietly
    // Bot check (ticket 115): with TURNSTILE_SECRET set, every enquiry needs a
    // Turnstile token that Cloudflare confirms. Unset = no check, as before.
    if (env.TURNSTILE_SECRET && !(await human(str(body.cfToken), request, env))) {
      return json({ error: "challenge" }, 403, origin);
    }
    const name = str(body.name), contact = str(body.contact);
    if (!name || !contact) return json({ error: "name and contact required" }, 422, origin);

    const key = str(body.idempotencyKey) || request.headers.get("Idempotency-Key") || crypto.randomUUID();
    const row = {};
    for (const f of FIELDS) row[f] = str(body[f]);
    row.ref = row.ref.slice(0, 40);                       // partner code, may be empty
    row.line = LINES.includes(str(body.line)) ? str(body.line) : "th";
    row.origin = ({
      us: env.ORIGIN_CODE_US || "USOUT",
      wl: env.ORIGIN_CODE_WL || "WLABEL",
      plan: env.ORIGIN_CODE_PLAN || "CMVD-EST",
    }[row.line] || env.ORIGIN_CODE || "DESK").slice(0, 40); // ours, always, not the page's
    row.licence = row.licence.slice(0, 40);                 // which copy of the site sent it

    const seen = await env.DB.prepare("SELECT id FROM enquiries WHERE idem = ?").bind(key).first();
    if (seen) return json({ ok: true, id: seen.id, duplicate: true }, 200, origin);

    const res = await env.DB.prepare(
      `INSERT INTO enquiries (idem, name, contact, visa, need, travel_date, area, us_side, notes,
                              line, origin, ref, licence, page, landing, referer, received_at, ip_country)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(
      key, row.name, row.contact, row.visa, row.need, row.date, row.where, row.who, row.notes,
      row.line, row.origin, row.ref, row.licence, row.page, row.landing,
      str(request.headers.get("referer")).slice(0, 500),
      new Date().toISOString(), request.headers.get("cf-ipcountry") || ""
    ).run();

    const id = res.meta.last_row_id;

    const to = recipients(env, row.line);
    if (env.RESEND_KEY && to.length) {
      try {
        await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${env.RESEND_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: env.MAIL_FROM || "desk@chiangmaivisadesk.com",
            to,
            reply_to: contact.includes("@") ? contact : undefined,
            subject: `#${id} ${
              { us: "US visa", wl: "White label", plan: "Written plan ฿2,000" }[row.line] || row.need || "enquiry"
            } — ${row.name} [${row.origin}${row.ref ? "/" + row.ref : ""}${row.licence ? " " + row.licence : ""}]`,
            text:
              `line:   ${{
                us: "US visas — this book only",
                wl: "White-label enquiry — this book only",
                plan: "Written plan — Nan only",
              }[row.line] || "Thailand side — the whole desk"}\n` +
              `from:   ${row.licence ? "licensed copy " + row.licence : "the original site"}\n` +
              `origin: ${row.origin}   (commission: the desk)\n` +
              `ref:    ${row.ref || "—"}${row.ref ? "   (partner share out of the desk's)" : ""}\n\n` +
              FIELDS.map((f) => `${f}: ${row[f]}`).join("\n") +
              `\n\nid: ${id}\nidem: ${key}`
          })
        });
      } catch (e) { /* the row is already saved; the desk can read the table */ }
    }

    return json({ ok: true, id }, 200, origin);
  }
};

function recipients(env, line) {
  // The US and white-label books are not shared, so they get no fallback to
  // the desk list: an unset secret means the mail does not go, rather than
  // going to the wrong people.
  const list = line === "us" ? env.US_RECIPIENTS
    : line === "wl" ? env.WL_RECIPIENTS || env.US_RECIPIENTS
    : line === "plan" ? env.PLAN_RECIPIENTS
    : env.DESK_RECIPIENTS || env.DESK_INBOX;
  return String(list || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.includes("@"));
}

async function human(token, request, env) {
  if (!token) return false;
  const f = new FormData();
  f.append("secret", env.TURNSTILE_SECRET);
  f.append("response", token);
  const ip = request.headers.get("cf-connecting-ip");
  if (ip) f.append("remoteip", ip);
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: f });
    const o = await r.json();
    return !!o.success;
  } catch (e) {
    return true;   // Cloudflare's check unreachable: let the enquiry in rather than lose a real one
  }
}

function str(v) { return typeof v === "string" ? v.trim().slice(0, 2000) : ""; }
function json(o, status, origin) {
  return new Response(JSON.stringify(o), {
    status, headers: { "Content-Type": "application/json", ...CORS(origin) }
  });
}
