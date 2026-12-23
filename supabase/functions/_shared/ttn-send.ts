// Накладна і рахунок: збирає дані з бази, будує PDF, кладе у сховище і надсилає в чат.
import { PDFDocument, rgb } from "npm:pdf-lib@1.17.1";
import fontkit from "npm:@pdf-lib/fontkit@1.1.1";
import { sb } from "./common.ts";
import { sendDoc } from "./backup.ts";
import { buildTtn } from "./ttn.ts";
import { buildBill, type BillData } from "./bill.ts";
import { party } from "./pdfkit.ts";

const FONTS = "https://cdn.jsdelivr.net/npm/dejavu-fonts-ttf@2.37.3/ttf/";
const cache: Record<string, Uint8Array> = {};
async function font(name: string) {
  if (!cache[name]) {
    const r = await fetch(FONTS + name);
    if (!r.ok) throw new Error(`font ${r.status}`);
    cache[name] = new Uint8Array(await r.arrayBuffer());
  }
  return cache[name];
}

async function all(table: string) {
  const rows: Record<string, any>[] = [];
  for (let i = 0; ; i += 1000) {
    const { data, error } = await sb.from(table).select("data").order("id").range(i, i + 999);
    if (error) throw error;
    rows.push(...data.map((r) => r.data));
    if (data.length < 1000) return rows;
  }
}

const lib = async () => [{ PDFDocument, rgb }, fontkit, await font("DejaVuSans.ttf"), await font("DejaVuSans-Bold.ttf")] as const;

/** Посилання на файл (на годину) для відкриття й пересилання; копія йде в чат бота. */
async function deliver(chat: number, path: string, name: string, pdf: Uint8Array, caption: string) {
  const up = await sb.storage.from("docs").upload(path, pdf, { contentType: "application/pdf", upsert: true });
  if (up.error) throw up.error;
  const { data, error } = await sb.storage.from("docs").createSignedUrl(path, 3600, { download: name });
  if (error) throw error;
  const inChat = await sendDoc(chat, name, pdf, "application/pdf", caption).then(() => true, (e) => { console.error(e); return false; });
  return { url: data.signedUrl, name, inChat };
}

/** Яка з наших організацій: обрана, або єдина. */
function ourOrg(clients: Record<string, any>[], orgId: string) {
  const ours = clients.filter((c) => c.ours);
  return ours.find((c) => c.id === orgId) ?? (ours.length === 1 ? ours[0] : undefined);
}

/** Одна накладна — усі відвантаження одному покупцю за день, які ще не мають накладної. */
export async function sendTtn(chat: number, id: string, orgId: string) {
  const [shipments, orders, clients, products] = await Promise.all(["shipments", "orders", "clients", "products"].map(all));
  const first = shipments.find((s) => s.id === id);
  if (!first) return { error: "no_shipment" };
  const order = orders.find((o) => o.id === first.orderId);
  const buyer = clients.find((c) => c.id === order?.clientId);
  if (!order || !buyer) return { error: "no_buyer" };
  const us = ourOrg(clients, orgId);
  if (!us) return { error: "no_org" };

  const sameBuyer = (s: Record<string, any>) => orders.find((o) => o.id === s.orderId)?.clientId === buyer.id;
  const group = shipments
    .filter((s) => s.date === first.date && sameBuyer(s) && (first.docNo ? s.docNo === first.docNo : !s.docNo))
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));

  // Номер: ДДММРР-порядковий за день.
  const prefix = first.date.slice(8, 10) + first.date.slice(5, 7) + first.date.slice(2, 4);
  let number: string = first.docNo;
  const changed: { id: string; before: unknown; after: Record<string, any> }[] = [];
  if (!number) {
    const used = shipments.map((s) => String(s.docNo ?? "")).filter((n) => n.startsWith(prefix + "-")).map((n) => Number(n.slice(7)) || 0);
    number = `${prefix}-${String(Math.max(0, ...used) + 1).padStart(2, "0")}`;
  }

  const cargo = new Map<string, { name: string; unit: string; qty: number }>();
  for (const s of group) {
    const item = orders.find((o) => o.id === s.orderId)?.items?.find((i: any) => i.id === s.itemId);
    const name = products.find((p) => p.id === item?.productId)?.name ?? "Виріб";
    const row = cargo.get(name) ?? { name, unit: "шт", qty: 0 };
    row.qty += Number(s.qty) || 0;
    cargo.set(name, row);
  }

  const pdf = await buildTtn({ number, date: first.date, sender: party(us), receiver: party(buyer), cargo: [...cargo.values()] }, ...await lib());

  for (const s of group) {
    if (s.docNo) continue;
    const after = { ...s, docNo: number };
    const { error } = await sb.from("shipments").update({ data: after, updated_at: new Date().toISOString(), updated_by: chat }).eq("id", s.id);
    if (error) throw error;
    changed.push({ id: s.id, before: s, after });
  }
  const file = await deliver(chat, `pdf/ttn/${number}.pdf`, `TTN-${number}.pdf`, pdf, `ТТН № ${number} · ${buyer.name}`);
  const warn = [!us.code && "наша організація", !buyer.code && "покупець"].filter(Boolean);
  return { number, changed, warn, file };
}

/** Рахунок на оплату за замовленням. Нічого в обліку не змінює. */
export async function sendBill(chat: number, q: { orderId: string; orgId: string; number: string; date: string; vatIncluded: boolean }) {
  const [orders, clients, products] = await Promise.all(["orders", "clients", "products"].map(all));
  const order = orders.find((o) => o.id === q.orderId);
  const buyer = clients.find((c) => c.id === order?.clientId);
  if (!order) return { error: "no_order" };
  if (!buyer) return { error: "no_buyer" };
  const us = ourOrg(clients, q.orgId);
  if (!us) return { error: "no_org" };
  const items: BillData["items"] = (order.items ?? []).filter((i: any) => Number(i.qty) > 0).map((i: any) => ({
    name: products.find((p) => p.id === i.productId)?.name ?? "Виріб", unit: "шт", qty: Number(i.qty), price: Number(i.price) || 0,
  }));
  if (!items.length || items.some((i) => !(i.price > 0))) return { error: "no_price" };
  const [y, m, d] = String(order.date ?? "").split("-");
  const pdf = await buildBill({
    number: q.number, date: q.date, seller: party(us), sellerAddress: us.legalAddress ?? "", iban: us.iban ?? "",
    vat: !!us.vat, vatIncluded: q.vatIncluded, buyer: party(buyer), buyerAddress: buyer.legalAddress ?? "",
    basis: `замовлення № ${order.number}${d ? ` від ${d}.${m}.${y}` : ""}`, items,
  }, ...await lib());
  const tail = q.number.replace(/[^0-9A-Za-zА-Яа-яІіЇїЄєҐґ-]+/g, "-") || `zam-${String(order.number).replace(/\W+/g, "-")}`;
  const file = await deliver(chat, `pdf/bill/${crypto.randomUUID()}.pdf`, `Rahunok-${tail}.pdf`, pdf, `Рахунок на оплату · ${buyer.name}`);
  const warn = [!us.iban && "IBAN нашої організації", !us.code && "код нашої організації", !buyer.code && "код покупця"].filter(Boolean);
  return { file, warn };
}
