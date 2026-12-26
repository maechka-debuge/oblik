import { SERVICES } from "./invoices.ts";
// Копія всіх даних власнику в Telegram: Excel для читання і JSON для відновлення.
import * as XLSX from "npm:xlsx@0.18.5";
import { sb, BOT_TOKEN } from "./common.ts";

const TABLES = ["staff", "clients", "products", "materials", "cards", "orders", "production", "shipments", "receipts", "stockdocs", "invoices", "billing", "money", "settings"];
const KEY: Record<string, string> = { staff: "tg_id" };
const DAY = 86400e3;

async function all(t: string): Promise<Record<string, any>[]> {
  const out: Record<string, any>[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from(t).select("*").order(KEY[t] ?? "id").range(from, from + 999);
    if (error) throw error;
    out.push(...data);
    if (data.length < 1000) return out;
  }
}

export function workbook(db: Record<string, Record<string, any>[]>): Uint8Array {
  const d = (t: string) => (db[t] ?? []).map((r) => r.data);
  const by = (t: string) => Object.fromEntries(d(t).map((x) => [x.id, x]));
  const C = by("clients"), P = by("products"), M = by("materials"), O = by("orders");
  const n = (v: unknown) => (v === "" || v === null || v === undefined || isNaN(Number(v)) ? null : Number(v));
  const item = (o: any, id: string) => P[(o?.items ?? []).find((i: any) => i.id === id)?.productId]?.name ?? "";
  const wb = XLSX.utils.book_new();
  const add = (name: string, head: string[], rows: unknown[][]) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([head, ...rows]), name);
  const orders = d("orders");
  add("Замовлення", ["Номер", "Клієнт", "Дата", "Статус", "Виріб", "Кількість", "Ціна", "Сума"], orders.flatMap((o) => (o.items ?? []).map((i: any) => [o.number, C[o.clientId]?.name, o.date, o.status, P[i.productId]?.name, n(i.qty), n(i.price), (n(i.qty) ?? 0) * (n(i.price) ?? 0)])));
  add("Графік", ["Замовлення", "Дата", "Виріб", "План"], orders.flatMap((o) => (o.schedule ?? []).map((r: any) => [o.number, r.date, item(o, r.itemId), n(r.qty)])));
  const log = (t: string) => d(t).map((x) => [x.date, O[x.orderId]?.number, item(O[x.orderId], x.itemId), n(x.qty), x.ttn ?? "", x.authorName, x.note]);
  add("Виготовлення", ["Дата", "Замовлення", "Виріб", "Кількість", "", "Хто", "Коментар"], log("production"));
  add("Відвантаження", ["Дата", "Замовлення", "Виріб", "Кількість", "ТТН", "Хто", "Коментар"], log("shipments"));
  add("Прихід", ["Дата", "Що", "Кількість", "Сума", "Постачальник", "Хто", "Коментар"], d("receipts").map((x) => [x.date, M[x.materialId]?.name ?? "Комплект: " + (P[x.productId]?.name ?? ""), n(x.qty), n(x.sum), x.supplier, x.authorName, x.note]));
  add("Рахунки", ["Контрагент", "Номер", "Сума", "Статус", "Оплачено", "Замовлення", "За що", "Товар"], d("invoices").map((x) => [x.supplier, x.number, n(x.amount), x.status, x.paidDate, O[x.orderId]?.number, x.purpose, SERVICES.includes(x.category) && !x.goods ? "послуга" : x.goods === "part" ? "частково" : x.goods === "full" || x.status === "received" ? "отримано" : ""]));
  add("Гроші", ["Дата", "Вид", "Гаманець", "Стаття", "Сума", "Замовлення", "Коментар", "Рахунок клієнту"], d("money").map((x) => [x.date, x.kind, x.wallet, x.category, n(x.amount), x.billId ? "" : O[x.orderId]?.number, x.note, d("billing").find((b) => b.id === x.billId)?.number]));
  add("Рахунки клієнтам", ["Дата", "Номер", "Замовлення", "Сума"], d("billing").flatMap((x) => (x.lines ?? [{ orderId: x.orderId, amount: x.amount }]).map((l: any) => [x.date, x.number, O[l.orderId]?.number, n(l.amount)])));
  add("Матеріали", ["Назва", "Одиниця", "Стартова ціна", "Мінімум"], d("materials").map((x) => [x.name, x.unit, n(x.startPrice), n(x.min)]));
  add("Техкарти", ["Виріб", "Діє з", "Матеріал", "Норма", "Одиниця"], d("cards").flatMap((c) => (c.lines ?? []).map((l: any) => [P[c.productId]?.name, c.from, M[l.materialId]?.name, n(l.qty), M[l.materialId]?.unit])));
  add("Контрагенти", ["Назва", "Тип", "Код", "Контакти", "Примітка"], d("clients").map((c) => [c.name, (c.types ?? []).map((t: string) => ({ buyer: "Замовник", supplier: "Постачальник", carrier: "Перевізник" } as Record<string, string>)[t]).join(", "), c.code, (c.contacts ?? []).map((p: any) => [p.name, p.phone].filter(Boolean).join(" ")).join("; "), c.note]));
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }));
}

export async function sendDoc(chat: number, name: string, bytes: Uint8Array, type: string, caption = "") {
  const f = new FormData();
  f.set("chat_id", String(chat));
  if (caption) f.set("caption", caption);
  f.set("document", new Blob([bytes as BlobPart], { type }), name);
  const r = await (await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendDocument`, { method: "POST", body: f })).json();
  if (!r.ok) throw new Error("telegram: " + r.description);
}

/** Excel із готових рядків (аналітика) у чат. */
export async function sendSheets(chat: number, name: string, sheets: { name: string; rows: unknown[][] }[], caption: string) {
  const wb = XLSX.utils.book_new();
  for (const s of sheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(Array.isArray(s.rows) ? s.rows : []), String(s.name).slice(0, 31));
  const bytes = new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }));
  await sendDoc(chat, name, bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", caption);
}

export async function sendBackup(to?: number) {
  const db: Record<string, Record<string, any>[]> = {};
  for (const t of TABLES) db[t] = await all(t);
  const owners = to ? [to] : db.staff.filter((s) => s.role === "owner").map((s) => s.tg_id);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(new Date());
  const x = workbook(db), j = new TextEncoder().encode(JSON.stringify({ version: 1, at: new Date().toISOString(), tables: db }));
  for (const o of owners) {
    await sendDoc(o, `oblik-${day}.xlsx`, x, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", `Копія даних обліку за ${day}. Excel — щоб переглянути, JSON — щоб відновити. Фото документів у копію не входять.`);
    await sendDoc(o, `oblik-${day}.json`, j, "application/json");
  }
}

/** Раз на 7 днів, за першим відкриттям застосунку. Рядок у jobs не дає надіслати двічі. */
export async function weeklyBackup() {
  const now = new Date(), due = new Date(now.getTime() - 7 * DAY).toISOString();
  await sb.from("jobs").upsert({ name: "backup", last_at: "2000-01-01T00:00:00Z" }, { onConflict: "name", ignoreDuplicates: true });
  const { data, error } = await sb.from("jobs").update({ last_at: now.toISOString() }).eq("name", "backup").lt("last_at", due).select("name");
  if (error) throw error;
  if (!data?.length) return;
  try {
    await sendBackup();
  } catch (e) {
    // Наступна спроба за годину, а не за тиждень.
    await sb.from("jobs").update({ last_at: new Date(now.getTime() - 7 * DAY + 3600e3).toISOString() }).eq("name", "backup");
    throw e;
  }
}
