// Збирає дані для накладної з бази, присвоює номер і надсилає PDF у чат.
import { PDFDocument, rgb } from "npm:pdf-lib@1.17.1";
import fontkit from "npm:@pdf-lib/fontkit@1.1.1";
import { sb } from "./common.ts";
import { sendDoc } from "./backup.ts";
import { buildTtn, party } from "./ttn.ts";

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

/** Одна накладна — усі відвантаження одному покупцю за день, які ще не мають накладної. */
export async function sendTtn(chat: number, id: string) {
  const [shipments, orders, clients, products] = await Promise.all(["shipments", "orders", "clients", "products"].map(all));
  const first = shipments.find((s) => s.id === id);
  if (!first) return { error: "no_shipment" };
  const order = orders.find((o) => o.id === first.orderId);
  const buyer = clients.find((c) => c.id === order?.clientId);
  if (!order || !buyer) return { error: "no_buyer" };
  const us = clients.find((c) => c.ours);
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

  const pdf = await buildTtn(
    { number, date: first.date, sender: party(us), receiver: party(buyer), cargo: [...cargo.values()] },
    { PDFDocument, rgb }, fontkit, await font("DejaVuSans.ttf"), await font("DejaVuSans-Bold.ttf"),
  );

  for (const s of group) {
    if (s.docNo) continue;
    const after = { ...s, docNo: number };
    const { error } = await sb.from("shipments").update({ data: after, updated_at: new Date().toISOString(), updated_by: chat }).eq("id", s.id);
    if (error) throw error;
    changed.push({ id: s.id, before: s, after });
  }
  await sendDoc(chat, `TTN-${number}.pdf`, pdf, "application/pdf", `ТТН № ${number} · ${buyer.name}`);
  const warn = [!us.code && "наша організація", !buyer.code && "покупець"].filter(Boolean);
  return { number, changed, warn };
}
