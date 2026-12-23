// Товарно-транспортна накладна у PDF. Заповнюється лише те, що вирішив власник:
// дата, місце, відправник, одержувач і вантаж. Решта — порожні рядки для заповнення рукою. Цін немає.
// Бібліотеку PDF і шрифти передає той, хто викликає, тому файл можна перевірити поза сервером.

export type TtnData = {
  number: string;
  date: string; // РРРР-ММ-ДД
  sender: string;
  receiver: string;
  cargo: { name: string; unit: string; qty: number }[];
};

const MONTHS = ["січня", "лютого", "березня", "квітня", "травня", "червня", "липня", "серпня", "вересня", "жовтня", "листопада", "грудня"];

/** «ФОП Іваненко І. І., РНОКПП 1234567890» з картки довідника. */
export function party(c: Record<string, any> | undefined) {
  if (!c) return "";
  const name = String(c.fullName || c.name || "").trim();
  const kind = c.kind && c.kind !== "Інше" && !name.startsWith(String(c.kind)) ? `${c.kind} ` : "";
  const code = String(c.code || "").replace(/\s/g, "");
  return kind + name + (code ? `, ${code.length === 8 ? "ЄДРПОУ" : code.length === 10 ? "РНОКПП" : "код"} ${code}` : ", код ________________");
}

export async function buildTtn(data: TtnData, lib: any, fontkit: unknown, regular: Uint8Array, bold: Uint8Array): Promise<Uint8Array> {
  const { PDFDocument, rgb } = lib;
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const R = await doc.embedFont(regular, { subset: true });
  const B = await doc.embedFont(bold, { subset: true });
  const W = 595.28, H = 841.89, M = 28, CW = W - 2 * M;
  const ink = rgb(0, 0, 0);
  let page = doc.addPage([W, H]), y = H - M;

  const need = (h: number) => {
    if (y - h < M) { page = doc.addPage([W, H]); y = H - M; }
  };
  const wrap = (text: string, font: any, size: number, width: number) => {
    const out: string[] = [];
    let line = "";
    for (let word of String(text).split(/\s+/)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
      if (line) out.push(line);
      // Дуже довге слово ріжемо, щоб не вилазило за поле.
      while (font.widthOfTextAtSize(word, size) > width && word.length > 1) {
        let n = word.length - 1;
        while (n > 1 && font.widthOfTextAtSize(word.slice(0, n), size) > width) n--;
        out.push(word.slice(0, n));
        word = word.slice(n);
      }
      line = word;
    }
    if (line) out.push(line);
    return out.length ? out : [""];
  };
  const center = (text: string, font: any, size: number) => {
    need(size + 5);
    y -= size + 3;
    page.drawText(text, { x: (W - font.widthOfTextAtSize(text, size)) / 2, y, size, font, color: ink });
  };
  const hline = (x1: number, x2: number, at: number) => page.drawLine({ start: { x: x1, y: at }, end: { x: x2, y: at }, thickness: 0.5, color: ink });

  /** Рядок «Назва: значення»; без значення — лінія для ручного заповнення. */
  const field = (label: string, value = "", extra = 0) => {
    const size = 9, lw = B.widthOfTextAtSize(`${label}: `, size);
    const lines = value ? wrap(value, R, size, CW - lw) : [""];
    need(15 * (lines.length + extra));
    y -= 15;
    page.drawText(`${label}:`, { x: M, y, size, font: B, color: ink });
    lines.forEach((t, i) => {
      if (i) y -= 12;
      if (t) page.drawText(t, { x: M + lw, y, size, font: R, color: ink });
    });
    if (!value) hline(M + lw, W - M, y - 2);
    for (let i = 0; i < extra; i++) { y -= 15; hline(M, W - M, y - 2); }
  };

  const table = (head: string[], rows: string[][], widths: number[], minRow = 18) => {
    const size = 8;
    const draw = (cells: string[], font: any) => {
      const wrapped = cells.map((c, i) => wrap(c, font, size, widths[i] - 6));
      const h = Math.max(minRow, Math.max(...wrapped.map((l) => l.length)) * 10 + 7);
      need(h);
      let x = M;
      wrapped.forEach((lines, i) => {
        page.drawRectangle({ x, y: y - h, width: widths[i], height: h, borderColor: ink, borderWidth: 0.5 });
        lines.forEach((t, n) => page.drawText(t, { x: x + 3, y: y - 11 - n * 10, size, font, color: ink }));
        x += widths[i];
      });
      y -= h;
    };
    draw(head, B);
    rows.forEach((r) => draw(r, R));
  };

  const [yy, mm, dd] = data.date.split("-");
  page.drawText("Форма № 1-ТН", { x: W - M - R.widthOfTextAtSize("Форма № 1-ТН", 8), y: y - 8, size: 8, font: R, color: ink });
  y -= 12;
  center("ТОВАРНО-ТРАНСПОРТНА НАКЛАДНА", B, 13);
  center(`№ ${data.number} від «${dd}» ${MONTHS[Number(mm) - 1]} ${yy} року`, B, 10);
  center("Місце складання: м. Київ", R, 9);
  y -= 6;
  field("Автомобіль (марка, модель, тип, реєстраційний номер)");
  field("Причіп / напівпричіп");
  field("Місце, де зберігається автомобіль");
  field("Вид перевезень");
  field("Автомобільний перевізник (найменування / ПІБ, код)", "", 1);
  field("Водій (ПІБ, номер посвідчення)");
  field("Замовник");
  field("Вантажовідправник", data.sender);
  field("Вантажоодержувач", data.receiver);
  field("Пункт навантаження");
  field("Пункт розвантаження");
  field("Переадресування вантажу");
  field("Відпуск за довіреністю вантажоодержувача (серія, №, дата)");
  const places = data.cargo.reduce((s, c) => s + c.qty, 0);
  field("Вантаж наданий для перевезення, кількість місць", String(places));
  field("Маса брутто, т");
  field("Усього відпущено на загальну суму");
  field("Супровідні документи на вантаж");
  field("Габарити ТЗ, м (довжина × ширина × висота)");
  field("Загальна маса ТЗ з вантажем, т");

  y -= 8;
  center("ВІДОМОСТІ ПРО ВАНТАЖ", B, 10);
  y -= 5;
  table(
    ["№", "Найменування вантажу", "Од.", "Кількість місць", "Вид пакування", "Документи з вантажем", "Маса брутто, т"],
    [...data.cargo.map((c, i) => [String(i + 1), c.name, c.unit, String(c.qty), "", "", ""]), ["", "Усього", "", String(places), "", "", ""]],
    [22, 205, 30, 58, 70, 90, CW - 475],
  );

  const sign = (left: string, right: string) => {
    need(46);
    y -= 14;
    const half = CW / 2;
    [left, right].forEach((t, i) => page.drawText(t, { x: M + i * half, y, size: 9, font: B, color: ink }));
    y -= 22;
    [0, 1].forEach((i) => {
      hline(M + i * half, M + i * half + half - 20, y);
      page.drawText("посада, ПІБ, підпис", { x: M + i * half, y: y - 9, size: 7, font: R, color: ink });
    });
    y -= 10;
  };
  sign("Здав (вантажовідправник)", "Прийняв (водій)");
  sign("Здав (водій)", "Прийняв (вантажоодержувач)");

  y -= 14;
  need(80);
  center("ВАНТАЖНО-РОЗВАНТАЖУВАЛЬНІ ОПЕРАЦІЇ", B, 10);
  y -= 5;
  table(["Операція", "Маса брутто, т", "Прибуття", "Вибуття", "Простій", "Підпис відповідальної особи"],
    [["Навантаження", "", "", "", "", ""], ["Розвантаження", "", "", "", "", ""]], [110, 80, 70, 70, 70, CW - 400]);

  return await doc.save();
}
