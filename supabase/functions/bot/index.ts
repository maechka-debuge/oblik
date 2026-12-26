// Telegram-бот: реєстрація працівників, кнопка застосунку, вхід у веб-версію, відвантаження на сьогодні.
import { sb, tg, token, fullName, ROLES, WEB_URL, BOT_TOKEN } from "../_shared/common.ts";
import { sendBackup } from "../_shared/backup.ts";
import { act, notifyNew, parseCaption, load as loadInv, summary, SUBMIT, ST, kyivToday } from "../_shared/invoices.ts";

const SECRET = Deno.env.get("WEBHOOK_SECRET") ?? "";
const ACTIVE = ["owner", "manager", "store", "worker", "accountant"];
const appBtn = { inline_keyboard: [[{ text: "Відкрити облік", web_app: { url: WEB_URL } }]] };
const send = (chat_id: number, text: string, extra: Record<string, unknown> = {}) =>
  tg("sendMessage", { chat_id, text, parse_mode: "HTML", ...extra });
const esc = (s: unknown) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));


async function today(): Promise<string> {
  const [{ data: orders }, { data: ships }, { data: clients }] = await Promise.all([
    sb.from("orders").select("data"), sb.from("shipments").select("data"), sb.from("clients").select("data"),
  ]);
  const cn: Record<string, string> = {};
  (clients ?? []).forEach((c) => (cn[c.data.id] = c.data.name));
  const t = kyivToday(), lines: string[] = [];
  for (const { data: o } of orders ?? []) {
    if (o.status !== "accepted") continue;
    for (const it of o.items ?? []) {
      let left = (ships ?? []).filter((s) => s.data.orderId === o.id && s.data.itemId === it.id).reduce((a, s) => a + (+s.data.qty || 0), 0);
      const rows = (o.schedule ?? []).filter((r: any) => r.itemId === it.id).sort((a: any, b: any) => (a.date < b.date ? -1 : 1));
      for (const r of rows) {
        const got = Math.min(left, +r.qty || 0);
        left -= got;
        const rest = (+r.qty || 0) - got;
        if (rest > 0 && r.date <= t) lines.push(`${r.date < t ? "🔴 прострочено " + r.date.slice(8) + "." + r.date.slice(5, 7) : "🟡 сьогодні"} · № ${esc(o.number)} ${esc(cn[o.clientId] ?? "")} · ${rest} шт`);
      }
    }
  }
  return lines.length ? "<b>До відвантаження</b>\n" + lines.join("\n") : "На сьогодні відвантажень немає, прострочених теж.";
}

async function owners(): Promise<number[]> {
  const { data } = await sb.from("staff").select("tg_id").eq("role", "owner");
  return (data ?? []).map((r) => r.tg_id);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ASK = "Напишіть суму і постачальника одним повідомленням, наприклад:\n<code>12500 Черкіс, коробки 760</code>";

/** З підпису видно, що це послуга, — тоді не чекатимемо товар. Інакше категорію не чіпаємо. */
function serviceCategory(t: string): { category?: string } {
  const found = ([["delivery", /доставк|перевез/i], ["cutting", /порізк/i], ["rent", /оренд/i], ["utilities", /комунал|електроенерг|інтернет/i], ["repair", /ремонт/i], ["services", /послуг/i]] as [string, RegExp][])
    .find(([, re]) => re.test(t));
  return found ? { category: found[0] } : {};
}

function splitText(t: string) {
  const m = t.match(/^(.+?)\s*[,;—–]\s*(.+)$/);
  if (m) return { supplier: m[1], purpose: m[2] };
  const [first, ...rest] = t.split(" ");
  return { supplier: first ?? "", purpose: rest.join(" ") };
}

async function storeFile(fileId: string, type: string): Promise<string> {
  try {
    const f = await tg("getFile", { file_id: fileId });
    if (!f.ok) return "";
    const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${f.result.file_path}`);
    if (!r.ok) return "";
    const ext = type === "application/pdf" ? "pdf" : type === "image/png" ? "png" : "jpg";
    const path = `inv/${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}.${ext}`;
    const { error } = await sb.storage.from("docs").upload(path, new Uint8Array(await r.arrayBuffer()), { contentType: type });
    return error ? "" : path;
  } catch {
    return "";
  }
}

async function onInvoiceFile(m: any, me: any) {
  const chat = m.chat.id;
  let fileId = "", type = "", kind = "";
  if (m.photo?.length) { fileId = m.photo.at(-1).file_id; type = "image/jpeg"; kind = "photo"; }
  else if (m.document) {
    type = m.document.mime_type ?? "";
    if (!(type === "application/pdf" || type.startsWith("image/"))) { await send(chat, "Надішліть рахунок як PDF або фото."); return; }
    fileId = m.document.file_id; kind = "document";
  }
  const path = await storeFile(fileId, type);
  const file = { tgFileId: fileId, type, kind, path };
  const cap = m.caption ? parseCaption(m.caption) : null;
  const patch: Record<string, unknown> = {};
  if (cap) Object.assign(patch, { amount: cap.amount, ...splitText(cap.text), ...serviceCategory(cap.text) });
  const id = m.media_group_id ? `mg${m.chat.id}-${m.media_group_id}` : crypto.randomUUID();
  const base = { id, supplier: "", amount: null, purpose: "", category: "materials", orderId: "", number: "", status: "new",
    createdBy: me.tg_id, createdByName: me.name, createdAt: Date.now(), hist: [{ at: Date.now(), by: me.tg_id, name: me.name, a: "create" }] };
  const { data: created, error } = await sb.rpc("append_invoice_file", { p_id: id, p_base: base, p_patch: patch, p_file: file, p_by: me.tg_id });
  if (error) { console.error(error); await send(chat, "Не вдалося зберегти рахунок. Спробуйте ще раз."); return; }
  if (m.media_group_id) await sleep(2500); // даємо дійти решті фото альбому
  const inv = await loadInv(id);
  if (!inv) return;
  if (cap?.amount) {
    await sb.from("bot_state").delete().eq("tg_id", me.tg_id);
    await notifyNew(inv);
    await send(chat, "Рахунок прийнято і передано на погодження.\n" + summary(inv));
  } else if (created && !(Number(inv.amount) > 0)) {
    await sb.from("bot_state").upsert({ tg_id: me.tg_id, invoice_id: id, updated_at: new Date().toISOString() });
    await send(chat, "Рахунок прийнято. " + ASK);
  }
}

async function onInvoiceText(m: any, me: any, invId: string): Promise<boolean> {
  const inv = await loadInv(invId);
  if (!inv || inv.status !== "new") { await sb.from("bot_state").delete().eq("tg_id", me.tg_id); return false; }
  const cap = parseCaption(m.text);
  if (!cap.amount) { await send(m.chat.id, "Не бачу суми. " + ASK); return true; }
  const before = structuredClone(inv);
  Object.assign(inv, { amount: cap.amount, ...(cap.text ? { ...splitText(cap.text), ...serviceCategory(cap.text) } : {}) });
  await sb.from("invoices").update({ data: inv, updated_at: new Date().toISOString(), updated_by: me.tg_id }).eq("id", inv.id);
  await sb.from("audit").insert({ tg_id: me.tg_id, tbl: "invoices", row_id: inv.id, action: "update", before, after: inv });
  await sb.from("bot_state").delete().eq("tg_id", me.tg_id);
  await notifyNew(inv);
  await send(m.chat.id, "Дякую, рахунок передано на погодження.\n" + summary(inv));
  return true;
}

async function payList(): Promise<string> {
  const { data } = await sb.from("invoices").select("data");
  const list = (data ?? []).map((r) => r.data).filter((x) => x.status === "sent");
  if (!list.length) return "Рахунків до оплати немає.";
  const sum = list.reduce((a, x) => a + (Number(x.amount) || 0), 0);
  return `<b>До оплати: ${list.length}, разом ${sum.toLocaleString("uk-UA").replace(/\u00a0/g, " ")} ₴</b>\n` +
    list.map((x) => `• ${esc(x.supplier || "—")} · ${Number(x.amount).toLocaleString("uk-UA").replace(/\u00a0/g, " ")} ₴`).join("\n") +
    "\n\nКожен рахунок вище в чаті має кнопку «Оплачено».";
}

async function onMessage(m: any) {
  const u = m.from, chat = m.chat.id, text: string = m.text ?? "";
  if (m.chat.type !== "private") return;
  let { data: me, error } = await sb.from("staff").select("*").eq("tg_id", u.id).maybeSingle();
  if (error) { console.error(error); await send(chat, "Сервер тимчасово недоступний. Спробуйте за хвилину."); return; }
  if (!me) {
    const ow = await owners();
    me = { tg_id: u.id, name: fullName(u), username: u.username ?? "", role: ow.length ? "pending" : "owner" };
    await sb.from("staff").insert(me);
    if (me.role === "owner") {
      await send(chat, "Вітаю! Ви перший у системі, тому отримали роль <b>власника</b>.\n\nДодавайте працівників так: хай вони напишуть цьому боту /start, а вам прийде запит із кнопками ролей.", { reply_markup: appBtn });
      return;
    }
    await send(chat, `Запит на доступ надіслано власнику. Щойно він його підтвердить, вам прийде повідомлення.`);
    for (const o of ow) {
      await send(o, `Новий запит на доступ: <b>${esc(me.name)}</b>${me.username ? " @" + esc(me.username) : ""}.\nЯку роль дати?`, {
        reply_markup: { inline_keyboard: [
          [{ text: "Склад", callback_data: `role:${u.id}:store` }, { text: "Робітник", callback_data: `role:${u.id}:worker` }],
          [{ text: "Менеджер", callback_data: `role:${u.id}:manager` }, { text: "Бухгалтер", callback_data: `role:${u.id}:accountant` }],
          [{ text: "Відхилити", callback_data: `role:${u.id}:blocked` }],
        ] },
      });
    }
    return;
  }
  if (!ACTIVE.includes(me.role)) {
    await send(chat, me.role === "pending" ? "Ваш запит ще чекає на підтвердження власника." : "Доступ закрито. Зверніться до власника.");
    return;
  }
  if ((m.photo?.length || m.document) && SUBMIT.includes(me.role)) { await onInvoiceFile(m, me); return; }
  if (text && !text.startsWith("/")) {
    const { data: st } = await sb.from("bot_state").select("invoice_id").eq("tg_id", u.id).maybeSingle();
    if (st?.invoice_id && await onInvoiceText(m, me, st.invoice_id)) return;
  }
  if (text.startsWith("/pay") && ["accountant", "owner"].includes(me.role)) { await send(chat, await payList()); return; }
  if (text.startsWith("/backup") && me.role === "owner") {
    try { await sendBackup(u.id); } catch (e) { console.error(e); await send(chat, "Не вдалося зробити копію. Спробуйте за кілька хвилин."); }
    return;
  }
  if (text.startsWith("/web")) {
    const code = token(16);
    await sb.from("sessions").insert({ token: code, tg_id: u.id, kind: "login", expires_at: new Date(Date.now() + 15 * 60e3).toISOString() });
    await send(chat, `Посилання для входу з комп'ютера (діє 15 хвилин, одноразове):\n${WEB_URL}#login=${code}`, { disable_web_page_preview: true });
    return;
  }
  if (text.startsWith("/today")) {
    if (me.role === "worker") { await send(chat, "Відкрийте облік, щоб записати виготовлене.", { reply_markup: appBtn }); return; }
    if (me.role === "accountant") { await send(chat, await payList()); return; }
    await send(chat, await today(), { reply_markup: appBtn });
    return;
  }
  const help = me.role === "accountant"
    ? "Сюди приходитимуть рахунки до оплати. Після оплати натисніть під рахунком «✅ Оплачено».\n\n/pay — що зараз до оплати\n/web — вхід з комп'ютера"
    : "/today — що відвантажити сьогодні\n/web — вхід з комп'ютера" + (SUBMIT.includes(me.role)
      ? "\n\n<b>Рахунок на оплату:</b> надішліть сюди PDF або фото рахунку, у підписі — сума і постачальник, наприклад <code>12500 Черкіс, коробки 760</code>." : "") +
      (me.role === "owner" ? "\n/pay — рахунки, що чекають оплати\n/backup — копія всіх даних файлом" : "");
  await send(chat, `${esc(me.name)}, ваша роль: <b>${ROLES[me.role]}</b>.\n\n${help}`, { reply_markup: appBtn });
}

const DONE: Record<string, string> = { send: "✓ Передано бухгалтеру", rej: "✗ Відхилено", paid: "✓ Оплачено", recv: "✓ Товар отримано" };
const ACT: Record<string, string> = { send: "send", rej: "reject", paid: "paid", recv: "received" };

async function onCallback(q: any) {
  const [kind, id, role] = String(q.data ?? "").split(":");
  if (kind === "noop") { await tg("answerCallbackQuery", { callback_query_id: q.id }); return; }
  if (kind === "inv") {
    const a = id, invId = String(q.data).split(":").slice(2).join(":");
    const { data: w } = await sb.from("staff").select("tg_id,name,role").eq("tg_id", q.from.id).maybeSingle();
    if (!w || !ACTIVE.includes(w.role)) { await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Немає доступу." }); return; }
    const r = await act(w, invId, ACT[a] ?? "", a === "paid" ? { date: kyivToday() } : {});
    if (r.error) {
      await tg("answerCallbackQuery", { callback_query_id: q.id, text: r.error, show_alert: true });
      const cur = await loadInv(invId);
      if (cur) await tg("editMessageReplyMarkup", { chat_id: q.message.chat.id, message_id: q.message.message_id,
        reply_markup: { inline_keyboard: [[{ text: "Статус: " + (ST[cur.status] ?? cur.status), callback_data: "noop" }]] } });
      return;
    }
    if (a === "recv" || a === "rej") await sb.rpc("rebuild_stock").then(({ error }) => error && console.error("rebuild", error));
    await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Готово" });
    await tg("editMessageReplyMarkup", { chat_id: q.message.chat.id, message_id: q.message.message_id,
      reply_markup: { inline_keyboard: [[{ text: DONE[a] ?? "Готово", callback_data: "noop" }]] } });
    if (a === "recv") {
      await send(q.message.chat.id, "Вкажіть, що саме і скільки прийшло (наприклад, комплекти деталей), щоб це потрапило на склад:",
        { reply_markup: { inline_keyboard: [[{ text: "Внести прихід", web_app: { url: WEB_URL + "?inv=" + encodeURIComponent(invId) } }]] } });
    }
    return;
  }
  const { data: me } = await sb.from("staff").select("role").eq("tg_id", q.from.id).maybeSingle();
  if (kind !== "role" || me?.role !== "owner" || !ROLES[role]) {
    await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Лише власник може це зробити." });
    return;
  }
  const { data: target } = await sb.from("staff").select("*").eq("tg_id", Number(id)).maybeSingle();
  if (!target) return;
  await sb.from("staff").update({ role, updated_at: new Date().toISOString() }).eq("tg_id", Number(id));
  await sb.from("audit").insert({ tg_id: q.from.id, tbl: "staff", row_id: id, action: "role", before: target, after: { role } });
  await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Готово" });
  await tg("editMessageText", { chat_id: q.message.chat.id, message_id: q.message.message_id, parse_mode: "HTML",
    text: `${esc(target.name)}: <b>${ROLES[role]}</b>. Змінити роль можна в застосунку, розділ «Працівники».` });
  if (role !== "blocked") await send(Number(id), `Вам відкрито доступ: <b>${ROLES[role]}</b>.`, { reply_markup: appBtn });
  else await send(Number(id), "Власник відхилив запит на доступ.");
}

Deno.serve(async (req) => {
  if (req.headers.get("x-telegram-bot-api-secret-token") !== SECRET) return new Response("forbidden", { status: 403 });
  try {
    const u = await req.json();
    if (u.message) await onMessage(u.message);
    else if (u.callback_query) await onCallback(u.callback_query);
  } catch (e) {
    console.error(e);
  }
  return new Response("ok");
});
