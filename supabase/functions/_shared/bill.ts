// Рахунок на оплату покупцю на підставі замовлення.
import { longDate, sheetA4 } from "./pdfkit.ts";

export type BillData = {
  number: string; // порожній — лишається лінія, щоб вписати рукою
  date: string;
  seller: string;
  sellerAddress: string;
  iban: string;
  vat: boolean; // продавець — платник ПДВ (з його картки)
  vatIncluded: boolean; // ціни замовлення вже з ПДВ
  buyer: string;
  buyerAddress: string;
  basis: string;
  items: { name: string; unit: string; qty: number; price: number }[];
};

const RATE = 0.2;
const cents = (n: number) => Math.round(n * 100);
const fmt = (c: number) => (c / 100).toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, " ");

const ONES = ["", "один", "два", "три", "чотири", "п’ять", "шість", "сім", "вісім", "дев’ять", "десять", "одинадцять", "дванадцять", "тринадцять", "чотирнадцять", "п’ятнадцять", "шістнадцять", "сімнадцять", "вісімнадцять", "дев’ятнадцять"];
const TENS = ["", "", "двадцять", "тридцять", "сорок", "п’ятдесят", "шістдесят", "сімдесят", "вісімдесят", "дев’яносто"];
const HUND = ["", "сто", "двісті", "триста", "чотириста", "п’ятсот", "шістсот", "сімсот", "вісімсот", "дев’ятсот"];
const plural = (n: number, f: string[]) => f[n % 100 >= 11 && n % 100 <= 14 ? 2 : n % 10 === 1 ? 0 : n % 10 >= 2 && n % 10 <= 4 ? 1 : 2];

/** Сума словами: «Одна тисяча двісті гривень 05 копійок». Приймає копійки. */
export function words(total: number) {
  const kop = total % 100;
  let n = Math.floor(total / 100);
  const units: [string[], boolean][] = [
    [["гривня", "гривні", "гривень"], true],
    [["тисяча", "тисячі", "тисяч"], true],
    [["мільйон", "мільйони", "мільйонів"], false],
    [["мільярд", "мільярди", "мільярдів"], false],
  ];
  const out: string[] = [];
  for (let i = 0; i < units.length; i++) {
    const g = n % 1000;
    n = Math.floor(n / 1000);
    const [forms, fem] = units[i];
    const w = [HUND[Math.floor(g / 100)]];
    const t = g % 100;
    w.push(t < 20 ? ONES[t] : `${TENS[Math.floor(t / 10)]} ${ONES[t % 10]}`);
    let part = w.join(" ").trim();
    if (fem) part = part.replace(/один$/, "одна").replace(/два$/, "дві");
    if (i === 0) out.unshift(part, plural(g, forms));
    else if (g) out.unshift(part, plural(g, forms));
    if (!n) break;
  }
  let s = out.join(" ").replace(/\s+/g, " ").trim();
  if (total < 100) s = `нуль ${s}`;
  return `${s[0].toUpperCase()}${s.slice(1)} ${String(kop).padStart(2, "0")} ${plural(kop, ["копійка", "копійки", "копійок"])}`;
}

/** Суми в копійках. */
export function totals(items: BillData["items"], vat: boolean, vatIncluded: boolean) {
  const rows = items.map((i) => cents(i.qty * i.price));
  const sum = rows.reduce((s, x) => s + x, 0);
  if (!vat) return { rows, sum, tax: 0, total: sum };
  if (vatIncluded) return { rows, sum, tax: Math.round((sum * RATE) / (1 + RATE)), total: sum };
  const tax = Math.round(sum * RATE);
  return { rows, sum, tax, total: sum + tax };
}

export async function buildBill(d: BillData, lib: any, fontkit: unknown, regular: Uint8Array, bold: Uint8Array): Promise<Uint8Array> {
  const p = await sheetA4(lib, fontkit, regular, bold);
  p.center(`РАХУНОК НА ОПЛАТУ № ${d.number || "________"}`, true, 14);
  p.center(`від ${longDate(d.date)}`, false, 10);
  p.gap(12);
  p.field("Постачальник", d.seller);
  p.field("Адреса", d.sellerAddress);
  p.field("IBAN", d.iban);
  p.field("Податковий статус", d.vat ? "платник ПДВ" : "не є платником ПДВ");
  p.gap(8);
  p.field("Покупець", d.buyer);
  p.field("Адреса", d.buyerAddress);
  p.field("Підстава", d.basis);
  p.gap(12);

  const t = totals(d.items, d.vat, d.vatIncluded);
  const tag = !d.vat ? "" : d.vatIncluded ? " з ПДВ" : " без ПДВ";
  p.table(
    ["№", "Найменування товару", "Од.", "Кількість", `Ціна${tag}, грн`, `Сума${tag}, грн`],
    d.items.map((i, n) => [String(n + 1), i.name, i.unit, String(i.qty), fmt(cents(i.price)), fmt(t.rows[n])]),
    [24, p.CW - 294, 34, 58, 84, 94],
  );
  p.gap(6);
  if (d.vat && !d.vatIncluded) {
    p.right(`Разом без ПДВ: ${fmt(t.sum)} грн`, 10);
    p.right(`ПДВ 20%: ${fmt(t.tax)} грн`, 10);
  }
  p.right(`Всього до сплати: ${fmt(t.total)} грн`, 11, true);
  if (d.vat && d.vatIncluded) p.right(`у тому числі ПДВ 20%: ${fmt(t.tax)} грн`, 10);
  if (!d.vat) p.right("без ПДВ", 10);
  p.gap(10);
  p.para(`Всього найменувань ${d.items.length}, на суму: ${words(t.total)}`, 10, true);
  p.gap(16);
  p.sign("Виписав(ла)", "", "ПІБ, підпис");
  return await p.save();
}
