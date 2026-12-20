// Telegram-бот: реєстрація працівників, кнопка застосунку, вхід у веб-версію, відвантаження на сьогодні.
import { sb, tg, token, fullName, ROLES, WEB_URL } from "../_shared/common.ts";

const SECRET = Deno.env.get("WEBHOOK_SECRET") ?? "";
const ACTIVE = ["owner", "manager", "store", "worker"];
const appBtn = { inline_keyboard: [[{ text: "Відкрити облік", web_app: { url: WEB_URL } }]] };
const send = (chat_id: number, text: string, extra: Record<string, unknown> = {}) =>
  tg("sendMessage", { chat_id, text, parse_mode: "HTML", ...extra });
const esc = (s: unknown) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));

function kyivToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(new Date());
}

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
          [{ text: "Менеджер", callback_data: `role:${u.id}:manager` }, { text: "Відхилити", callback_data: `role:${u.id}:blocked` }],
        ] },
      });
    }
    return;
  }
  if (!ACTIVE.includes(me.role)) {
    await send(chat, me.role === "pending" ? "Ваш запит ще чекає на підтвердження власника." : "Доступ закрито. Зверніться до власника.");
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
    await send(chat, await today(), { reply_markup: appBtn });
    return;
  }
  await send(chat, `${esc(me.name)}, ваша роль: <b>${ROLES[me.role]}</b>.\n\n/today — що відвантажити сьогодні\n/web — вхід з комп'ютера`, { reply_markup: appBtn });
}

async function onCallback(q: any) {
  const [kind, id, role] = String(q.data ?? "").split(":");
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
