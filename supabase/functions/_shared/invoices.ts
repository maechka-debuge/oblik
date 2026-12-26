// Рахунки на оплату: перехід між статусами, журнал і сповіщення в Telegram. Спільне для api і bot.
import { sb, tg } from "./common.ts";

export type Who = { tg_id: number; name: string; role: string };
export type Inv = Record<string, any>;

export const ST: Record<string, string> = {
  new: "На погодженні",
  sent: "Передано бухгалтеру",
  paid: "Оплачено",
  received: "Товар отримано",
  rejected: "Відхилено",
};
export const CATS: Record<string, string> = {
  kits: "Комплекти деталей (субпідряд)",
  materials: "Матеріали",
  boxes: "Покупні вироби, коробки",
  cutting: "Порізка, субпідряд",
  fittings: "Фурнітура, комплектуючі",
  delivery: "Доставка",
  rent: "Оренда",
  utilities: "Комунальні, електрика, зв’язок",
  repair: "Ремонт і обслуговування",
  services: "Інші послуги",
  other: "Інші товари",
};
/** Послуги: товар за такими рахунками не очікується. */
export const SERVICES = ["delivery", "cutting", "rent", "utilities", "repair", "services"];
export const SUBMIT = ["owner", "manager", "store"];
export const APPROVE = ["owner"];
export const PAY = ["accountant", "owner"];
/** Товар і оплата — незалежні позначки. Старий статус «received» означає «оплачено й отримано». */
export const goodsOf = (inv: Inv): string => inv.goods || (inv.status === "received" ? "full" : "");
/** Позиції рахунку необов'язкові: з довідника («m:…», «p:…») або кількома словами. */
export const cleanLines = (lines: unknown): Inv[] =>
  (Array.isArray(lines) ? lines : []).slice(0, 30).map((l: any) => ({
    id: String(l?.id ?? "").slice(0, 60),
    ref: /^[mp]:/.test(String(l?.ref ?? "")) ? String(l.ref).slice(0, 80) : "",
    text: String(l?.text ?? "").trim().slice(0, 200),
    qty: Number(l?.qty) > 0 ? Number(l.qty) : "",
    sum: Number(l?.sum) > 0 ? Math.round(Number(l.sum) * 100) / 100 : "",
  })).filter((l) => l.ref || l.text || l.qty || l.sum);

const esc = (s: unknown) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
export const money = (n: unknown) =>
  n === null || n === undefined || n === "" ? "сума не вказана" : Math.round(Number(n) * 100) / 100 + " ₴";
const fmtMoney = (n: unknown) =>
  n === null || n === undefined || n === "" ? "сума не вказана"
    : Number(n).toLocaleString("uk-UA", { minimumFractionDigits: 0, maximumFractionDigits: 2 }).replace(/\u00a0/g, " ") + " ₴";
export const kyivToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(new Date());

/** «12 500,50 Черкіс коробки 760» → сума і решта тексту.
 * Сума — число з «грн/₴», інакше найбільше число, не приліплене до літер (6мм, 20шт не беремо). */
export function parseCaption(t: string): { amount: number | null; text: string } {
  const s = String(t ?? "").trim();
  const re = /(\d{1,3}(?:[ \u00a0]\d{3})+|\d+)(?:[.,](\d{1,2}))?(\s*(?:грн|₴|uah)\.?)?/gi;
  let best: { v: number; i: number; len: number; cur: boolean } | null = null;
  for (const m of s.matchAll(re)) {
    const end = (m.index ?? 0) + m[0].length;
    if (!m[3] && /[A-Za-zА-Яа-яІіЇїЄєҐґ]/.test(s[end] ?? "")) continue;
    const v = Number(m[1].replace(/[ \u00a0]/g, "") + (m[2] ? "." + m[2] : ""));
    const c = { v, i: m.index ?? 0, len: m[0].length, cur: !!m[3] };
    if (!best || (c.cur && !best.cur) || (c.cur === best.cur && c.v > best.v)) best = c;
  }
  if (!best || !(best.v > 0)) return { amount: null, text: s };
  const text = (s.slice(0, best.i) + " " + s.slice(best.i + best.len)).replace(/\s+/g, " ").replace(/^[\s,;:–-]+|[\s,;:–-]+$/g, "");
  return { amount: best.v, text };
}

export function summary(inv: Inv, orderNo?: string) {
  return [
    `<b>${esc(inv.supplier || "Контрагент не вказаний")}</b> · <b>${fmtMoney(inv.amount)}</b>`,
    inv.purpose ? esc(inv.purpose) : "",
    [CATS[inv.category] ?? "", orderNo ? `замовлення № ${esc(orderNo)}` : ""].filter(Boolean).join(" · "),
    `Подав: ${esc(inv.createdByName)}`,
  ].filter(Boolean).join("\n");
}

export async function staffWith(roles: string[]): Promise<number[]> {
  const { data } = await sb.from("staff").select("tg_id").in("role", roles);
  return (data ?? []).map((r) => r.tg_id);
}

async function orderNo(inv: Inv) {
  if (!inv.orderId) return undefined;
  const { data } = await sb.from("orders").select("data").eq("id", inv.orderId).maybeSingle();
  return data?.data?.number as string | undefined;
}

/** Надсилає файли рахунку і текст з кнопками. Файли з Telegram — за file_id, завантажені в застосунку — за посиланням. */
export async function sendInvoice(chat: number, inv: Inv, text: string, kb?: unknown) {
  const files: Inv[] = inv.files ?? [];
  for (const f of files.slice(0, 5)) {
    let src = f.tgFileId;
    if (!src && f.path) {
      const { data } = await sb.storage.from("docs").createSignedUrl(f.path, 3600);
      src = data?.signedUrl;
    }
    if (!src) continue;
    const isPhoto = f.kind === "photo" || (!f.tgFileId && String(f.type).startsWith("image/"));
    await tg(isPhoto ? "sendPhoto" : "sendDocument", { chat_id: chat, [isPhoto ? "photo" : "document"]: src }).catch(() => {});
  }
  return tg("sendMessage", { chat_id: chat, text, parse_mode: "HTML", ...(kb ? { reply_markup: kb } : {}) });
}

export const kbApprove = (id: string) => ({ inline_keyboard: [[{ text: "Передати бухгалтеру", callback_data: `inv:send:${id}` }], [{ text: "Відхилити", callback_data: `inv:rej:${id}` }]] });
export const kbPay = (id: string) => ({ inline_keyboard: [[{ text: "✅ Оплачено", callback_data: `inv:paid:${id}` }]] });
export const kbRecv = (id: string) => ({ inline_keyboard: [[{ text: "📦 Товар отримано", callback_data: `inv:recv:${id}` }]] });

/** Новий рахунок готовий до погодження: сповіщаємо власника і менеджерів. */
export async function notifyNew(inv: Inv) {
  const to = await staffWith(APPROVE);
  const no = await orderNo(inv);
  for (const id of to) await sendInvoice(id, inv, "🧾 Новий рахунок на оплату\n" + summary(inv, no), kbApprove(inv.id));
}

export async function load(id: string): Promise<Inv | null> {
  const { data } = await sb.from("invoices").select("data").eq("id", id).maybeSingle();
  return data?.data ?? null;
}

export async function save(w: Who, inv: Inv, action: string, before: Inv | null) {
  const { error } = await sb.from("invoices").upsert({ id: inv.id, data: inv, updated_at: new Date().toISOString(), updated_by: w.tg_id });
  if (error) throw error;
  await sb.from("audit").insert({ tg_id: w.tg_id, tbl: "invoices", row_id: inv.id, action, before, after: inv });
}

/** Крок процесу: send | reject | paid | reopen, а для товару — received | part | unreceived. Повертає оновлений рахунок або текст помилки. */
export async function act(w: Who, id: string, action: string, extra: Record<string, any> = {}): Promise<{ inv?: Inv; error?: string }> {
  const before = await load(id);
  if (!before) return { error: "Рахунок не знайдено." };
  const inv: Inv = structuredClone(before);
  const own = inv.createdBy === w.tg_id;
  const need = (roles: string[], from: string[]) => roles.includes(w.role) && from.includes(inv.status);
  let ok = false;
  if (action === "send") ok = need(APPROVE, ["new"]) && Number(inv.amount) > 0;
  if (action === "reject") ok = need(APPROVE, ["new", "sent"]);
  if (action === "paid") ok = need(PAY, ["sent"]);
  const goods = goodsOf(inv), mayGoods = SUBMIT.includes(w.role) && (w.role !== "store" || own) && inv.status !== "rejected";
  if (action === "received") ok = mayGoods && goods !== "full";
  if (action === "part") ok = mayGoods && goods !== "part";
  if (action === "unreceived") ok = mayGoods && goods !== "";
  if (action === "reopen") ok = need(APPROVE, ["rejected"]);
  if (!ok) {
    if (action === "send" && !(Number(inv.amount) > 0)) return { error: "Спершу вкажіть суму рахунку." };
    return { error: inv.status === ({ send: "sent", paid: "paid", reject: "rejected" } as any)[action] || (action === "received" && goods === "full")
      ? "Це вже зроблено." : `Зараз статус «${ST[inv.status] ?? inv.status}», ця дія недоступна.` };
  }
  const now = Date.now(), stamp = { at: now, by: w.tg_id, name: w.name, a: action };
  inv.hist = [...(inv.hist ?? []), stamp];
  if (action === "send") Object.assign(inv, { status: "sent", sentAt: now, sentByName: w.name });
  if (action === "reject") Object.assign(inv, { status: "rejected", rejectReason: String(extra.reason ?? "").trim(), rejectedByName: w.name });
  if (action === "paid") Object.assign(inv, { status: "paid", paidAt: now, paidDate: extra.date || kyivToday(), paidByName: w.name });
  if (action === "received") Object.assign(inv, { goods: "full", receivedAt: now, receivedByName: w.name });
  if (action === "part" || action === "unreceived") {
    if (inv.status === "received") inv.status = "paid";
    Object.assign(inv, { goods: action === "part" ? "part" : "", receivedAt: null, receivedByName: "" });
  }
  if (action === "reopen") Object.assign(inv, { status: "new", rejectReason: "" });
  await save(w, inv, action, before);

  const no = await orderNo(inv), s = summary(inv, no);
  const others = async (roles: string[]) => (await staffWith(roles)).filter((x) => x !== w.tg_id);
  try {
    if (action === "send") {
      const acc = await staffWith(["accountant"]);
      for (const a of acc) await sendInvoice(a, inv, "💳 Рахунок до оплати\n" + s, kbPay(inv.id));
      if (!acc.length) await tg("sendMessage", { chat_id: w.tg_id, text: "Бухгалтера в системі ще немає. Хай він напише боту /start, а ви дасте йому роль «Бухгалтер». Поки що відмітку «Оплачено» можете поставити ви." });
      if (inv.createdBy !== w.tg_id) await tg("sendMessage", { chat_id: inv.createdBy, parse_mode: "HTML", text: "Рахунок передано на оплату.\n" + s });
    }
    if (action === "reject" && inv.createdBy !== w.tg_id) {
      await tg("sendMessage", { chat_id: inv.createdBy, parse_mode: "HTML", text: "❌ Рахунок відхилено" + (inv.rejectReason ? ": " + esc(inv.rejectReason) : "") + "\n" + s });
    }
    if (action === "paid") {
      for (const o of await others(["owner"])) await tg("sendMessage", { chat_id: o, parse_mode: "HTML", text: `✅ Бухгалтер оплатив рахунок (${esc(w.name)})\n` + s });
      const noGoods = goodsOf(inv) === "full" || SERVICES.includes(inv.category);
      if (inv.createdBy !== w.tg_id) await tg("sendMessage", { chat_id: inv.createdBy, parse_mode: "HTML", text: (noGoods ? "✅ Рахунок оплачено.\n" : "✅ Рахунок оплачено, можна забирати товар.\n") + s, ...(noGoods ? {} : { reply_markup: kbRecv(inv.id) }) });
    }
    if (action === "part") {
      for (const o of await others(["owner"])) await tg("sendMessage", { chat_id: o, parse_mode: "HTML", text: `📦 Отримано частину товару за рахунком (${esc(w.name)})\n` + s });
    }
    if (action === "received") {
      for (const o of await others(["owner"])) await tg("sendMessage", { chat_id: o, parse_mode: "HTML", text: `📦 Товар за рахунком отримано (${esc(w.name)})\n` + s });
    }
  } catch (e) {
    console.error("notify", e);
  }
  return { inv };
}
