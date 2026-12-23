// API застосунку. Кожен запит перевіряє, хто це (Telegram initData або сесія з веб-входу), і що йому дозволено.
import { sb, verifyInitData, token, fullName, tg, ROLES } from "../_shared/common.ts";
import { sendBill, sendTtn } from "../_shared/ttn-send.ts";
import { weeklyBackup, sendSheets } from "../_shared/backup.ts";
import { act, notifyNew, cleanLines, SUBMIT, APPROVE, CATS } from "../_shared/invoices.ts";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "x-auth, content-type, authorization, apikey",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "content-type": "application/json" } });

const COLS = ["clients", "products", "orders", "production", "shipments", "receipts", "money", "billing", "settings", "materials", "cards", "stockdocs"] as const;
// Гроші бачить і змінює лише власник.
const OWNER_ONLY: string[] = ["money", "billing", "settings"];
// Записи, які свій автор може виправити протягом доби.
const LOGS: string[] = ["production", "shipments", "receipts", "stockdocs"];
// Після зміни цих документів журнал складу перебудовується.
const STOCK: string[] = ["production", "receipts", "stockdocs", "materials", "cards", "orders"];
type Col = typeof COLS[number];
const MONEY = ["owner", "manager"];
const WRITE: Record<Col, string[]> = {
  clients: ["owner", "manager"],
  products: ["owner", "manager"],
  orders: ["owner", "manager"],
  production: ["owner", "manager", "store", "worker"],
  shipments: ["owner", "manager", "store"],
  receipts: ["owner", "manager", "store"],
  money: ["owner"],
  billing: ["owner"],
  settings: ["owner"],
  materials: ["owner"],
  cards: ["owner"],
  stockdocs: ["owner", "manager", "store"],
};
const AUTO_BACKUP: boolean = false;
const ACTIVE = ["owner", "manager", "store", "worker", "accountant"];

type Who = { tg_id: number; name: string; role: string };

async function who(req: Request): Promise<Who | null> {
  const a = req.headers.get("x-auth") ?? "";
  if (a.startsWith("tma ")) {
    const u = await verifyInitData(a.slice(4));
    if (!u) return null;
    const { data, error } = await sb.from("staff").select("tg_id,name,role").eq("tg_id", u.id).maybeSingle();
    if (error) throw error;
    if (data) return data as Who;
    // Новий користувач: записуємо як «очікує доступу»; першого в системі робимо власником.
    const { count, error: e2 } = await sb.from("staff").select("tg_id", { count: "exact", head: true }).eq("role", "owner");
    if (e2) throw e2;
    const role = count ? "pending" : "owner";
    const row = { tg_id: u.id, name: fullName(u), username: u.username ?? "", role };
    const { error: e3 } = await sb.from("staff").upsert(row);
    if (e3) throw e3;
    return row;
  }
  if (a.startsWith("session ")) {
    const { data } = await sb.from("sessions").select("tg_id,expires_at").eq("token", a.slice(8)).eq("kind", "session").maybeSingle();
    if (!data || new Date(data.expires_at) < new Date()) return null;
    const { data: s } = await sb.from("staff").select("tg_id,name,role").eq("tg_id", data.tg_id).maybeSingle();
    return (s as Who) ?? null;
  }
  return null;
}

function strip(col: Col, d: Record<string, unknown>, role: string) {
  // Ціни закупівлі і собівартість бачить лише власник.
  if (role !== "owner") {
    if (col === "materials") { const { startPrice: _s, ...m } = d; return m; }
    if (col === "cards") { const { labor: _l, laborPct: _p, other: _o, ...c } = d; return c; }
    if (col === "receipts") { const { sum: _s, ...r } = d; return r; }
  }
  if (MONEY.includes(role)) return d;
  if (col === "orders") {
    const o = { ...d } as Record<string, unknown>;
    o.items = ((o.items as Record<string, unknown>[]) ?? []).map(({ price: _p, ...i }) => i);
    delete o.payment;
    delete o.contract;
    return o;
  }
  if (col === "products") {
    const { price: _p, ...p } = d;
    return p;
  }
  if (col === "clients") {
    // Склад бачить лише адреси доставки і контакти приймання/логістики; реквізити й умови — ні.
    if (role !== "store") return { id: d.id, name: d.name, fullName: d.fullName, types: d.types, ours: d.ours };
    const contacts = ((d.contacts as Record<string, any>[]) ?? []).filter((p) => (p.roles ?? []).some((r: string) => r === "recv" || r === "log"));
    return { id: d.id, name: d.name, fullName: d.fullName, types: d.types, ours: d.ours, addresses: d.addresses ?? [], contacts };
  }
  return d;
}

async function stock(w: Who) {
  if (!["owner", "manager", "store"].includes(w.role)) return { stock: [], costs: {} };
  const { data, error } = await sb.rpc("stock_view");
  if (error) throw error;
  if (w.role === "owner") return data;
  return { stock: (data.stock as Record<string, unknown>[]).map(({ price: _p, ...s }) => s), costs: {} };
}

/** Документ уже збережено, тому збій перебудови не скасовує запис: наступна зміна перебудує журнал заново. */
async function rebuild(w: Who) {
  try {
    const { error } = await sb.rpc("rebuild_stock");
    if (error) throw error;
    return { stock: await stock(w) };
  } catch (e) {
    console.error("rebuild", e);
    return { stockError: true };
  }
}

async function load(w: Who) {
  const out: Record<string, unknown> = {};
  // Бухгалтеру з довідників — лише назви виробів і матеріалів (без цін), щоб уточнювати позиції рахунків.
  const cols: readonly Col[] = w.role === "accountant" ? ["clients", "products", "materials"] : COLS;
  for (const c of COLS) out[c] = [];
  for (const c of cols) {
    if (OWNER_ONLY.includes(c) && w.role !== "owner") continue;
    if (w.role === "worker" && ["materials", "cards", "stockdocs", "receipts"].includes(c)) continue;
    const rows: Record<string, unknown>[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from(c).select("data").range(from, from + 999);
      if (error) throw error;
      rows.push(...data.map((r) => strip(c, r.data, w.role)));
      if (data.length < 1000) break;
    }
    out[c] = w.role === "worker" && c === "orders" ? rows.filter((o) => o.status === "accepted") : rows;
  }
  let inv: Record<string, any>[] = [];
  if (w.role !== "worker") {
    const { data, error } = await sb.from("invoices").select("data").order("updated_at", { ascending: false }).limit(1000);
    if (error) throw error;
    inv = (data ?? []).map((r) => r.data);
    // Склад бачить лише свої рахунки; менеджер — усі, але без права погоджувати.
    if (w.role === "store") inv = inv.filter((x) => x.createdBy === w.tg_id);
    if (w.role === "accountant") inv = inv.filter((x) => ["sent", "paid", "received"].includes(x.status));
  }
  out.invoices = inv;
  const paths = [
    ...(out.shipments as Record<string, unknown>[]).map((s) => s.photo),
    ...inv.flatMap((x) => (x.files ?? []).map((f: any) => f.path)),
  ].filter(Boolean) as string[];
  const photos: Record<string, string> = {};
  if (paths.length) {
    const { data } = await sb.storage.from("docs").createSignedUrls(paths, 3600 * 6);
    (data ?? []).forEach((x) => { if (x.signedUrl && x.path) photos[x.path] = x.signedUrl; });
  }
  out.photos = photos;
  out.stock = await stock(w);
  return out;
}

async function audit(w: Who, tbl: string, id: string, action: string, before: unknown, after: unknown) {
  await sb.from("audit").insert({ tg_id: w.tg_id, tbl, row_id: id, action, before, after });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let body: Record<string, any> = {};
  try { body = await req.json(); } catch { return json({ error: "bad_request" }, 400); }

  // Вхід у веб-версію за одноразовим кодом із бота.
  if (body.action === "login") {
    const { data } = await sb.from("sessions").select("tg_id,expires_at").eq("token", String(body.code ?? "")).eq("kind", "login").maybeSingle();
    if (!data || new Date(data.expires_at) < new Date()) return json({ error: "login_expired" }, 401);
    await sb.from("sessions").delete().eq("token", String(body.code));
    const t = token();
    await sb.from("sessions").insert({ token: t, tg_id: data.tg_id, kind: "session", expires_at: new Date(Date.now() + 30 * 86400e3).toISOString() });
    return json({ token: t });
  }

  let w: Who | null;
  try { w = await who(req); } catch (e) { console.error(e); return json({ error: "server_error", detail: String((e as any)?.message ?? e) }, 500); }
  if (!w) return json({ error: "unauthorized" }, 401);
  if (body.action === "me") return json({ tg_id: w.tg_id, name: w.name, role: w.role });
  if (!ACTIVE.includes(w.role)) return json({ error: "no_access", role: w.role }, 403);

  try {
    switch (body.action) {
      case "load": {
        const out = await load(w);
        // Щотижнева копія вимкнена на час тестування (рішення власника 21.12). Увімкнути: AUTO_BACKUP = true.
        if (AUTO_BACKUP) {
          const job = weeklyBackup().catch((e) => console.error("backup", e));
          (globalThis as any).EdgeRuntime?.waitUntil?.(job);
        }
        return json(out);
      }

      case "moves": {
        if (!["owner", "manager", "store"].includes(w.role)) return json({ error: "forbidden" }, 403);
        const { data, error } = await sb.from("stock_moves").select("date,qty,kind,doc_id").eq("material_id", String(body.id ?? "")).order("date", { ascending: false }).order("at", { ascending: false }).order("id", { ascending: false }).limit(60);
        if (error) throw error;
        return json({ moves: data });
      }

      // Рух матеріалів для аналітики: залишок на початок і записи за період. Ціни — лише власнику.
      case "period": {
        if (!["owner", "manager", "store"].includes(w.role)) return json({ error: "forbidden" }, 403);
        const from = String(body.from ?? ""), to = String(body.to ?? "");
        if (!/^\d{4}-\d\d-\d\d$/.test(from) || !/^\d{4}-\d\d-\d\d$/.test(to)) return json({ error: "bad_request" }, 400);
        const rows: Record<string, any>[] = [];
        for (let i = 0; ; i += 1000) {
          const { data, error } = await sb.from("stock_moves").select("date,material_id,qty,kind,price").lte("date", to).order("id").range(i, i + 999);
          if (error) throw error;
          rows.push(...data);
          if (data.length < 1000) break;
        }
        const open: Record<string, number> = {};
        const moves: Record<string, unknown>[] = [];
        for (const { price, ...m } of rows) {
          if (m.date < from) open[m.material_id] = (open[m.material_id] ?? 0) + Number(m.qty);
          else moves.push(w.role === "owner" ? { ...m, price } : m);
        }
        return json({ moves, open: Object.entries(open).map(([id, qty]) => ({ id, qty })) });
      }

      // Excel з аналітики: лише власнику, файл іде в його власний чат із ботом.
      case "export": {
        if (w.role !== "owner") return json({ error: "forbidden" }, 403);
        const sheets = Array.isArray(body.sheets) ? body.sheets.slice(0, 10) : [];
        if (!sheets.length || JSON.stringify(sheets).length > 3_000_000) return json({ error: "bad_request" }, 400);
        const day = (v: unknown) => String(v ?? "").replace(/[^\d-]/g, "").slice(0, 10);
        await sendSheets(w.tg_id, `analityka-${day(body.from)}-${day(body.to)}.xlsx`, sheets, String(body.caption ?? "").slice(0, 200));
        return json({ ok: true });
      }

      // Накладна на відвантаження: PDF у чат того, хто натиснув. Цін у ній немає, тому доступна і складу.
      case "ttn": {
        if (!WRITE.shipments.includes(w.role)) return json({ error: "forbidden" }, 403);
        const r = await sendTtn(w.tg_id, String(body.id ?? ""), String(body.orgId ?? ""));
        if ("error" in r) return json({ error: r.error }, 409);
        for (const c of r.changed) await audit(w, "shipments", c.id, "update", c.before, c.after);
        return json({ ok: true, number: r.number, docs: r.changed.map((c) => c.after), warn: r.warn, file: r.file });
      }

      // Рахунок покупцю: лише власнику, як і всі розрахунки з клієнтами.
      case "bill": {
        if (w.role !== "owner") return json({ error: "forbidden" }, 403);
        const date = String(body.date ?? "");
        if (!/^\d{4}-\d\d-\d\d$/.test(date)) return json({ error: "bad_request" }, 400);
        const r = await sendBill(w.tg_id, { orderId: String(body.orderId ?? ""), orgId: String(body.orgId ?? ""), number: String(body.number ?? "").trim().slice(0, 30), date, vatIncluded: body.vatIncluded !== false });
        if ("error" in r) return json({ error: r.error }, 409);
        return json({ ok: true, ...r });
      }

      case "put": {
        const col = body.col as Col, doc = body.doc as Record<string, any>;
        if (!COLS.includes(col) || !doc?.id) return json({ error: "bad_request" }, 400);
        if (!WRITE[col].includes(w.role)) return json({ error: "forbidden" }, 403);
        const { data: prev } = await sb.from(col).select("data,updated_by").eq("id", doc.id).maybeSingle();
        if (prev && LOGS.includes(col) && !MONEY.includes(w.role)) {
          // Свій запис можна виправити протягом доби; пізніше — лише власник або менеджер.
          const fresh = prev.data?.author === w.tg_id && Date.now() - Number(prev.data?.createdAt ?? 0) < 86400e3;
          if (!fresh) return json({ error: "forbidden" }, 403);
        }
        const data: Record<string, any> = { ...doc, author: prev?.data?.author ?? w.tg_id, authorName: prev?.data?.authorName ?? w.name };
        // Хто не бачить суми приходу, той її й не змінює.
        if (col === "receipts" && w.role !== "owner" && prev) data.sum = prev.data?.sum ?? "";
        // Позначку «наша організація» ставить лише власник; номер накладної не губиться при виправленні запису.
        if (col === "clients" && w.role !== "owner") data.ours = prev?.data?.ours ?? false;
        if (col === "shipments" && prev?.data?.docNo) data.docNo = prev.data.docNo;
        const { error } = await sb.from(col).upsert({ id: doc.id, data, updated_at: new Date().toISOString(), updated_by: w.tg_id });
        if (error) throw error;
        await audit(w, col, doc.id, prev ? "update" : "insert", prev?.data ?? null, data);
        return json({ ok: true, doc: strip(col, data, w.role), ...(STOCK.includes(col) ? await rebuild(w) : {}) });
      }

      case "del": {
        const col = body.col as Col, id = String(body.id ?? "");
        if (!COLS.includes(col) || !id) return json({ error: "bad_request" }, 400);
        const { data: prev } = await sb.from(col).select("data").eq("id", id).maybeSingle();
        if (!prev) return json({ ok: true });
        const own = LOGS.includes(col) && prev.data.author === w.tg_id &&
          Date.now() - Number(prev.data.createdAt ?? 0) < 86400e3;
        if (!MONEY.includes(w.role) && !own) return json({ error: "forbidden" }, 403);
        if (!WRITE[col].includes(w.role)) return json({ error: "forbidden" }, 403);
        const { error } = await sb.from(col).delete().eq("id", id);
        if (error) throw error;
        await audit(w, col, id, "delete", prev.data, null);
        return json({ ok: true, ...(STOCK.includes(col) ? await rebuild(w) : {}) });
      }

      case "upload": {
        if (![...WRITE.shipments, ...SUBMIT].includes(w.role)) return json({ error: "forbidden" }, 403);
        const type = String(body.type ?? "");
        const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" }[type];
        if (!ext) return json({ error: "unsupported_type" }, 400);
        const bytes = Uint8Array.from(atob(String(body.b64 ?? "")), (c) => c.charCodeAt(0));
        if (!bytes.length || bytes.length > 10 * 1024 * 1024) return json({ error: "too_large" }, 400);
        const path = `${body.kind === "inv" ? "inv" : "ship"}/${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}.${ext}`;
        const { error } = await sb.storage.from("docs").upload(path, bytes, { contentType: type });
        if (error) throw error;
        const { data } = await sb.storage.from("docs").createSignedUrl(path, 3600 * 6);
        return json({ path, url: data?.signedUrl, type });
      }

      case "invSave": {
        const d = body.doc as Record<string, any>;
        if (!d?.id) return json({ error: "bad_request" }, 400);
        const { data: prevRow } = await sb.from("invoices").select("data").eq("id", d.id).maybeSingle();
        const prev = prevRow?.data;
        const fields = {
          supplier: String(d.supplier ?? "").trim().slice(0, 200),
          // Зв’язок із довідником контрагентів; порожньо — назву вписано вручну.
          supplierId: String(d.supplierId ?? "").slice(0, 60),
          amount: d.amount === "" || d.amount === null || d.amount === undefined ? null : Math.round(Number(d.amount) * 100) / 100,
          purpose: String(d.purpose ?? "").trim().slice(0, 500),
          category: CATS[d.category] ? d.category : "materials",
          orderId: String(d.orderId ?? ""),
          number: String(d.number ?? "").trim().slice(0, 60),
          files: (Array.isArray(d.files) ? d.files : []).slice(0, 10).map((f: any) => ({ path: String(f.path ?? ""), type: String(f.type ?? ""), tgFileId: f.tgFileId ?? "", kind: f.kind ?? "" })),
        };
        const lines = d.lines === undefined ? prev?.lines ?? [] : cleanLines(d.lines);
        if (fields.amount !== null && !(fields.amount > 0)) return json({ error: "bad_amount" }, 400);
        let inv: Record<string, any>;
        if (!prev) {
          if (!SUBMIT.includes(w.role)) return json({ error: "forbidden" }, 403);
          inv = { id: d.id, ...fields, lines, status: "new", createdBy: w.tg_id, createdByName: w.name, createdAt: Date.now(), hist: [{ at: Date.now(), by: w.tg_id, name: w.name, a: "create" }] };
        } else {
          const may = APPROVE.includes(w.role) || (prev.createdBy === w.tg_id && prev.status === "new");
          // Бухгалтер уточнює переданий рахунок: постачальника, номер і позиції. Суму не змінює.
          const acc = !may && w.role === "accountant" && ["sent", "paid", "received"].includes(prev.status);
          if (!may && !acc) return json({ error: "forbidden" }, 403);
          const patch = acc ? { supplier: fields.supplier, supplierId: fields.supplierId, number: fields.number, purpose: fields.purpose } : fields;
          inv = { ...prev, ...patch, lines, hist: [...(prev.hist ?? []), { at: Date.now(), by: w.tg_id, name: w.name, a: "edit" }] };
        }
        const { error } = await sb.from("invoices").upsert({ id: inv.id, data: inv, updated_at: new Date().toISOString(), updated_by: w.tg_id });
        if (error) throw error;
        await audit(w, "invoices", inv.id, prev ? "update" : "insert", prev ?? null, inv);
        const becameReady = inv.status === "new" && Number(inv.amount) > 0 && !(prev && Number(prev.amount) > 0);
        if (becameReady) await notifyNew(inv).catch((e) => console.error(e));
        return json({ ok: true, doc: inv, ...(prev ? await rebuild(w) : {}) });
      }

      case "invAct": {
        const r = await act(w, String(body.id ?? ""), String(body.act ?? ""), { reason: body.reason, date: body.date });
        if (r.error) return json({ error: "invalid_state", detail: r.error }, 409);
        return json({ ok: true, doc: r.inv, ...(body.act === "send" || body.act === "paid" ? {} : await rebuild(w)) });
      }

      case "staff": {
        if (w.role !== "owner") return json({ error: "forbidden" }, 403);
        const { data } = await sb.from("staff").select("tg_id,name,username,role,created_at").order("created_at");
        return json({ staff: data });
      }

      case "setRole": {
        if (w.role !== "owner") return json({ error: "forbidden" }, 403);
        const id = Number(body.tg_id), role = String(body.role);
        if (!ROLES[role] || id === w.tg_id) return json({ error: "bad_request" }, 400);
        const { data: prev } = await sb.from("staff").select("*").eq("tg_id", id).maybeSingle();
        await sb.from("staff").update({ role, updated_at: new Date().toISOString() }).eq("tg_id", id);
        await audit(w, "staff", String(id), "role", prev, { role });
        if (prev && prev.role !== role && ["manager", "store", "worker"].includes(role)) {
          await tg("sendMessage", { chat_id: id, text: `Вам відкрито доступ до обліку: ${ROLES[role]}. Натисніть кнопку «Облік» внизу чату.` }).catch(() => {});
        }
        return json({ ok: true });
      }

      default:
        return json({ error: "unknown_action" }, 400);
    }
  } catch (e) {
    console.error(e);
    return json({ error: "server_error", detail: String((e as any)?.message ?? e) }, 500);
  }
});
