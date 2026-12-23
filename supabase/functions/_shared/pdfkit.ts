// Малювання простих документів А4: заголовки, поля, таблиці. Спільне для накладної та рахунку.
export async function sheetA4(lib: any, fontkit: unknown, regular: Uint8Array, bold: Uint8Array) {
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
  const hline = (x1: number, x2: number, at: number) => page.drawLine({ start: { x: x1, y: at }, end: { x: x2, y: at }, thickness: 0.5, color: ink });
  const text = (t: string, x: number, at: number, size = 9, b = false) => page.drawText(t, { x, y: at, size, font: b ? B : R, color: ink });

  return {
    M, CW, W,
    gap(h: number) { y -= h; },
    need,
    center(t: string, b: boolean, size: number) {
      need(size + 5);
      y -= size + 3;
      text(t, (W - (b ? B : R).widthOfTextAtSize(t, size)) / 2, y, size, b);
    },
    /** Рядок праворуч, не зсуває сторінку далі власної висоти. */
    right(t: string, size = 8, b = false) {
      need(size + 4);
      y -= size + 3;
      text(t, W - M - (b ? B : R).widthOfTextAtSize(t, size), y, size, b);
    },
    /** Абзац на всю ширину. */
    para(t: string, size = 9, b = false) {
      for (const l of wrap(t, b ? B : R, size, CW)) {
        need(size + 4);
        y -= size + 3;
        text(l, M, y, size, b);
      }
    },
    /** «Назва: значення»; без значення — лінія для ручного заповнення. */
    field(label: string, value = "", extra = 0) {
      const size = 9, lw = B.widthOfTextAtSize(`${label}: `, size);
      const lines = value ? wrap(value, R, size, CW - lw) : [""];
      need(15 * (lines.length + extra));
      y -= 15;
      text(`${label}:`, M, y, size, true);
      lines.forEach((t, i) => {
        if (i) y -= 12;
        if (t) text(t, M + lw, y, size);
      });
      if (!value) hline(M + lw, W - M, y - 2);
      for (let i = 0; i < extra; i++) { y -= 15; hline(M, W - M, y - 2); }
    },
    table(head: string[], rows: string[][], widths: number[], minRow = 18) {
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
    },
    /** Два місця для підпису поруч. */
    sign(left: string, right: string, hint = "посада, ПІБ, підпис") {
      need(46);
      y -= 14;
      const half = CW / 2;
      [left, right].forEach((t, i) => t && text(t, M + i * half, y, 9, true));
      y -= 22;
      [left, right].forEach((t, i) => {
        if (!t) return;
        hline(M + i * half, M + i * half + half - 20, y);
        text(hint, M + i * half, y - 9, 7);
      });
      y -= 10;
    },
    save: (): Promise<Uint8Array> => doc.save(),
  };
}

export const MONTHS = ["січня", "лютого", "березня", "квітня", "травня", "червня", "липня", "серпня", "вересня", "жовтня", "листопада", "грудня"];

export function longDate(d: string) {
  const [y, m, day] = d.split("-");
  return `«${day}» ${MONTHS[Number(m) - 1]} ${y} року`;
}

/** «ФОП Іваненко І. І., РНОКПП 1234567890» з картки довідника. */
export function party(c: Record<string, any> | undefined) {
  if (!c) return "";
  const name = String(c.fullName || c.name || "").trim();
  const kind = c.kind && c.kind !== "Інше" && !name.startsWith(String(c.kind)) ? `${c.kind} ` : "";
  const code = String(c.code || "").replace(/\s/g, "");
  return kind + name + (code ? `, ${code.length === 8 ? "ЄДРПОУ" : code.length === 10 ? "РНОКПП" : "код"} ${code}` : ", код ________________");
}
