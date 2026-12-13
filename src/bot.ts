import { Bot, type Context, GrammyError } from "grammy";
import { MAX_PLAYERS, MIN_PLAYERS } from "./config";
import type { Database } from "./db";
import * as kb from "./keyboards";
import type { Markup } from "./keyboards";
import { type OutMsg, type Outbox } from "./outbox";
import { type PlayerReadiness, isReady } from "./db";
import { type YMD, formatDeadline, formatRu, ymdToString } from "./dates";
import { DrawImpossible, NotReadyError, Service, UserError } from "./service";
import * as t from "./texts";

const { e } = t;
const HTML = "HTML" as const;

type Handler = (ctx: Context, ...ids: number[]) => Promise<void>;

function nameOf(ctx: Context): string {
  const u = ctx.from!;
  return t.displayName([u.first_name, u.last_name].filter(Boolean).join(" "), u.username);
}

async function safeSend(ctx: Context, chatId: number, text: string, markup?: Markup): Promise<boolean> {
  try {
    await ctx.api.sendMessage(chatId, text, { parse_mode: HTML, reply_markup: markup });
    return true;
  } catch (err) {
    if (err instanceof GrammyError) return false; // заблокировал бота и т. п.
    throw err;
  }
}

/** Редактирует сообщение с кнопкой или отправляет новое в ответ на текст. */
async function show(ctx: Context, text: string, markup?: Markup): Promise<void> {
  const opts = { parse_mode: HTML, reply_markup: markup };
  if (ctx.callbackQuery) {
    try {
      await ctx.editMessageText(text, opts);
    } catch (err) {
      if (err instanceof GrammyError && /not modified/i.test(err.description)) return;
      await ctx.api.sendMessage(ctx.from!.id, text, opts);
    }
  } else {
    await ctx.reply(text, opts);
  }
}

/** Показывает текст из нескольких частей: первая правит/заменяет экран, последняя получает клавиатуру. */
async function showParts(ctx: Context, parts: string[], markup: Markup): Promise<void> {
  if (parts.length === 1) return show(ctx, parts[0], markup);
  await show(ctx, parts[0]);
  for (let i = 1; i < parts.length; i++) {
    await ctx.api.sendMessage(ctx.from!.id, parts[i], {
      parse_mode: HTML,
      reply_markup: i === parts.length - 1 ? markup : undefined,
    });
  }
}

/** Регистрирует все обработчики на переданном боте. */
export function registerHandlers(bot: Bot, db: Database, outbox: Outbox): void {
  const svc = new Service(db);

  // Любая ошибка обработчика: сообщаем пользователю и отвечаем Telegram успехом. Иначе webhook вернёт 500,
  // а Telegram будет повторять то же обновление (подарок добавился бы дважды). bot.catch для webhook не вызывается.
  bot.use(async (ctx, next) => {
    try {
      await next();
    } catch (err) {
      console.error("handler error", err);
      try {
        const text = "Что-то пошло не так. Попробуйте ещё раз чуть позже.";
        if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text, show_alert: true });
        else await ctx.reply(text);
      } catch {
        /* отправить не получилось — ничего не поделать */
      }
    }
  });

  // Бот работает только в личных сообщениях: в группе меню и пары увидели бы все участники чата.
  bot.use(async (ctx, next) => {
    if (ctx.chat && ctx.chat.type !== "private") {
      if (ctx.callbackQuery) {
        await ctx.answerCallbackQuery({ text: "Я работаю только в личных сообщениях.", show_alert: true });
      } else if (ctx.message?.text?.startsWith("/")) {
        await ctx.reply(`Я работаю только в личных сообщениях: https://t.me/${ctx.me.username}`);
      }
      return;
    }
    if (!ctx.from) return;
    await next();
  });

  // ------------------------------------------------------------ экраны
  async function screenGames(ctx: Context, uid: number, forceList = false): Promise<void> {
    const games = await db.gamesOfUser(uid);
    if (games.length === 1 && !forceList) return screenGame(ctx, uid, games[0].id);
    if (!games.length) return show(ctx, t.WELCOME + "\n\n" + t.NO_GAMES, kb.gamesList([], uid));
    const hasOrg = games.some((g) => g.organizer_id === uid);
    await show(
      ctx,
      "🎅 <b>Ваши игры</b>" + (hasOrg ? "\n👑 — вы организатор, 🎄 — вы участник" : ""),
      kb.gamesList(games, uid),
    );
  }

  async function screenGame(ctx: Context, uid: number, gid: number): Promise<void> {
    const game = await svc.gameForPlayer(gid, uid);
    const isOrg = game.organizer_id === uid;
    const all = await db.getReadiness(gid);
    const me = all.find((p) => p.user_id === uid)!;
    const ready = me.ready === 1; // то, что участник отметил сам; изменяется только его кликом
    await show(
      ctx,
      t.gameMenu(game, all.length, isOrg, ready, me.wish_count, t.deadlineLine(game, Date.now())),
      kb.gameMenu(game, isOrg, me.wish_count),
    );
  }

  async function screenWishlist(ctx: Context, uid: number, gid: number): Promise<void> {
    const game = await svc.gameForPlayer(gid, uid);
    const wishes = await db.getWishes(gid, uid);
    const me = (await db.getReadiness(gid)).find((p) => p.user_id === uid)!;
    const ready = game.status === "open" ? me.ready === 1 : undefined; // после жеребьёвки кнопки нет
    await show(ctx, t.myWishlist(wishes, game.status === "drawn", ready), kb.myWishlist(gid, wishes, ready));
  }

  async function screenManage(ctx: Context, uid: number, gid: number): Promise<void> {
    const game = await svc.gameForOrganizer(gid, uid);
    const open = game.status === "open";
    const { ready, total } = await svc.readiness(gid);
    let text = t.gameMenu(game, total, true, undefined, 1, t.deadlineLine(game, Date.now())) + "\n\n⚙️ <b>Управление игрой</b>";
    text += open ? `\nСписки готовы: ${ready} из ${total}` : "\nЖеребьёвка проведена: участников и правила менять нельзя.";
    await show(ctx, text, kb.manage(gid, open));
  }

  async function screenPlayers(ctx: Context, uid: number, gid: number): Promise<void> {
    const game = await svc.gameForOrganizer(gid, uid);
    const plist = await db.getReadiness(gid);
    const open = game.status === "open";
    const lines = plist.map((p, i) => t.playerLine(p, i + 1, game.organizer_id, open));
    const parts = t.splitParts(
      `👥 <b>Участники</b> (${plist.length})\n`,
      lines,
      open ? "\n\n✅ — список готов, ⏳ — ещё не готов. Можно убрать участника до жеребьёвки." : "",
    );
    await showParts(ctx, parts, kb.players(gid, plist, game.organizer_id, open));
  }

  async function screenRules(ctx: Context, uid: number, gid: number): Promise<void> {
    const game = await svc.gameForOrganizer(gid, uid);
    const names = new Map((await db.getPlayers(gid)).map((p) => [p.user_id, p.name]));
    const rules = await db.getRules(gid);
    const text =
      "🚫 <b>Правила «кто кому не дарит»</b>\nПравило — группа от 2 человек (например, живут вместе): внутри группы никто никому не достаётся.\n";
    const label = (members: number[]) => members.map((m) => names.get(m) ?? "?").join(", ");
    const open = game.status === "open";
    const lines = rules.length
      ? rules.map((r, i) => `${i + 1}. ${r.members.map((m) => t.listName(names.get(m) ?? "?")).join(", ")}`)
      : ["<i>Правил пока нет.</i>"];
    await showParts(
      ctx,
      t.splitParts(text, lines, rules.length && open ? "\n\nЧтобы удалить правило, нажмите на него ниже." : ""),
      kb.rules(gid, rules.map((r) => ({ id: r.id, label: label(r.members) })), open),
    );
  }

  async function screenDeadline(ctx: Context, uid: number, gid: number): Promise<void> {
    const game = await svc.organizerOpenGame(gid, uid);
    await show(ctx, t.deadlineScreen(game, Date.now()), kb.deadlineMenu(gid, game.deadline_date !== null));
  }

  async function screenTarget(ctx: Context, uid: number, gid: number): Promise<void> {
    const game = await svc.gameForPlayer(gid, uid);
    const target = await db.getReceiver(gid, uid);
    if (game.status !== "drawn" || target === null) throw new UserError("Жеребьёвка ещё не проведена.");
    const player = (await db.getPlayer(gid, target))!;
    await showParts(ctx, t.assignmentParts(game.title, player.name, await db.getWishes(gid, target)), kb.back(gid));
  }

  /** Если жеребьёвка была, анонимно сообщаем Санте об изменении списка. */
  async function notifySanta(ctx: Context, gid: number, uid: number): Promise<void> {
    const santa = await svc.santaOf(gid, uid);
    if (santa === null) return;
    const player = (await db.getPlayer(gid, uid))!;
    for (const part of t.wishesUpdatedParts(player.name, await db.getWishes(gid, uid))) {
      if (!(await safeSend(ctx, santa, part))) break;
    }
  }

  /** Сообщение всем участникам, кроме организатора (через очередь: лимит внешних запросов на вызов). */
  async function notifyPlayers(gid: number, organizerId: number, text: string): Promise<void> {
    const msgs: OutMsg[] = (await db.getPlayers(gid))
      .filter((p) => p.user_id !== organizerId)
      .map((p) => ({ chat: p.user_id, text, markup: kb.openGame(gid) }));
    if (msgs.length) await outbox.send(msgs);
  }

  async function inviteLink(ctx: Context, code: string): Promise<string> {
    return `https://t.me/${ctx.me.username}?start=${code}`;
  }

  /** Приглашение отдельным сообщением: его удобно переслать, в нём нет служебных текстов для организатора. */
  async function sendInvite(ctx: Context, game: { title: string; code: string }): Promise<void> {
    await ctx.api.sendMessage(uidOf(ctx), t.inviteMessage(game.title, await inviteLink(ctx, game.code)), {
      parse_mode: HTML,
      link_preview_options: { is_disabled: true },
    });
  }

  async function showWishCard(ctx: Context, gid: number, wid: number): Promise<void> {
    const wish = await svc.ownWish(gid, uidOf(ctx), wid);
    await show(ctx, t.wishCard(wish), kb.wishItem(gid, wish));
  }

  // -------------------------------------------- действия (callback-кнопки)
  const routes = new Map<string, { fn: Handler; n: number; clear: boolean }>();
  const route = (action: string, n: number, fn: Handler, clear = true) => routes.set(action, { fn, n, clear });
  const uidOf = (ctx: Context) => ctx.from!.id;

  route("menu", 0, (ctx) => screenGames(ctx, uidOf(ctx), true));
  route("new", 0, async (ctx) => {
    await db.setState(uidOf(ctx), "title");
    await show(ctx, t.ASK_TITLE);
  });
  route("g", 1, (ctx, gid) => screenGame(ctx, uidOf(ctx), gid));
  route("w", 1, (ctx, gid) => screenWishlist(ctx, uidOf(ctx), gid));
  route("wa", 1, async (ctx, gid) => {
    await svc.gameForPlayer(gid, uidOf(ctx));
    await db.setState(uidOf(ctx), "wish_add", { gid });
    await show(ctx, t.ASK_WISH, kb.cancelInput(gid));
  });
  route("wi", 2, async (ctx, gid, wid) => {
    const wish = await svc.ownWish(gid, uidOf(ctx), wid);
    await show(ctx, t.wishCard(wish), kb.wishItem(gid, wish));
  });
  route("wl", 2, async (ctx, gid, wid) => {
    await svc.ownWish(gid, uidOf(ctx), wid);
    await db.setState(uidOf(ctx), "wish_link", { gid, wid });
    await show(ctx, t.ASK_LINK, kb.cancelToItem(gid, wid));
  });
  route("wp", 2, async (ctx, gid, wid) => {
    await svc.ownWish(gid, uidOf(ctx), wid);
    await db.setState(uidOf(ctx), "wish_price", { gid, wid });
    await show(ctx, t.ASK_PRICE, kb.cancelToItem(gid, wid));
  });
  route("wlx", 2, async (ctx, gid, wid) => {
    await svc.setWishLink(gid, uidOf(ctx), wid, null);
    await showWishCard(ctx, gid, wid);
    await notifySanta(ctx, gid, uidOf(ctx));
  });
  route("wpx", 2, async (ctx, gid, wid) => {
    await svc.setWishPrice(gid, uidOf(ctx), wid, null);
    await showWishCard(ctx, gid, wid);
    await notifySanta(ctx, gid, uidOf(ctx));
  });
  route("we", 2, async (ctx, gid, wid) => {
    const wish = await svc.ownWish(gid, uidOf(ctx), wid);
    await db.setState(uidOf(ctx), "wish_edit", { gid, wid });
    await show(ctx, `Сейчас: ${e(wish.text)}\n\nОтправьте новый текст.`, kb.cancelInput(gid));
  });
  route("wd", 2, async (ctx, gid, wid) => {
    await svc.deleteWish(gid, uidOf(ctx), wid);
    await screenWishlist(ctx, uidOf(ctx), gid);
    await notifySanta(ctx, gid, uidOf(ctx));
  });
  route("rd", 1, async (ctx, gid) => {
    const uid = uidOf(ctx);
    const game = await svc.gameForPlayer(gid, uid);
    const me = (await db.getReadiness(gid)).find((p) => p.user_id === uid)!;
    const makeReady = me.ready !== 1;
    const { ready, total } = await svc.setReady(gid, uid, makeReady);
    await screenWishlist(ctx, uid, gid);
    if (!makeReady) return;
    // организатору — прогресс; когда готовы все, он узнаёт, что можно проводить жеребьёвку
    const note =
      ready === total
        ? `🎉 Все списки готовы (${total} из ${total}) — можно проводить жеребьёвку в «Управление игрой».`
        : uid !== game.organizer_id
          ? `✅ ${e(nameOf(ctx))} отметил(а) список готовым. Готовы: ${ready} из ${total}.`
          : null;
    if (note) await safeSend(ctx, game.organizer_id, note);
  });
  route("dl", 1, (ctx, gid) => screenDeadline(ctx, uidOf(ctx), gid));
  // дата зашита в кнопки числом YYYYMMDD, время — HHMM (например 1830), чтобы не хранить промежуточное состояние
  const toYmd = (n: number): YMD => ({ y: Math.floor(n / 10000), m: Math.floor(n / 100) % 100, d: n % 100 });
  const ymdNum = ({ y, m, d }: YMD): number => y * 10000 + m * 100 + d;
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const timeStr = (n: number) => `${pad2(Math.floor(n / 100))}:${pad2(n % 100)}`;
  const timeNum = (hhmm: string) => Number(hhmm.replace(":", ""));
  const dateNum = (iso: string) => ymdNum({ y: +iso.slice(0, 4), m: +iso.slice(5, 7), d: +iso.slice(8, 10) });

  /** Ставит/меняет дедлайн и оповещает всех участников (при смене — «было → стало»). */
  async function applyDeadline(ctx: Context, gid: number, date: YMD, time: string, tz: number): Promise<void> {
    const { game, previous } = await svc.setDeadline(gid, uidOf(ctx), date, time, tz);
    const now = { date: game.deadline_date!, time: game.deadline_time, tz: game.tz_offset };
    const was = previous.deadline_date
      ? { date: previous.deadline_date, time: previous.deadline_time, tz: previous.tz_offset }
      : null;
    const same = was && was.date === now.date && was.time === now.time && was.tz === now.tz;
    if (!same) await notifyPlayers(gid, uidOf(ctx), was ? t.deadlineChangedNotice(game.title, was, now) : t.deadlineSetNotice(game.title, now));
    await screenDeadline(ctx, uidOf(ctx), gid);
  }

  async function existingDeadline(gid: number, uid: number) {
    const game = await svc.organizerOpenGame(gid, uid);
    if (!game.deadline_date) throw new UserError("Сначала задайте дедлайн.");
    return game;
  }

  route("dls", 1, async (ctx, gid) => {
    await svc.organizerOpenGame(gid, uidOf(ctx));
    await db.setState(uidOf(ctx), "deadline_date", { gid, mode: "new" });
    await show(ctx, t.ASK_DEADLINE_DATE, kb.cancelToDeadline(gid));
  });
  route("dld", 1, async (ctx, gid) => {
    await existingDeadline(gid, uidOf(ctx));
    await db.setState(uidOf(ctx), "deadline_date", { gid, mode: "edit" });
    await show(ctx, t.ASK_DEADLINE_DATE, kb.cancelToDeadline(gid));
  });
  route("dlt", 1, async (ctx, gid) => {
    await existingDeadline(gid, uidOf(ctx));
    await db.setState(uidOf(ctx), "deadline_time", { gid, mode: "edit" });
    await show(ctx, t.ASK_DEADLINE_TIME, kb.cancelToDeadline(gid));
  });
  route("dlz", 1, async (ctx, gid) => {
    const game = await existingDeadline(gid, uidOf(ctx));
    await show(
      ctx,
      `Сейчас: ${formatDeadline(game.deadline_date!, game.deadline_time, game.tz_offset)}.\nВыберите часовой пояс: время дедлайна останется тем же по часам этого пояса.`,
      kb.tzPicker(gid, dateNum(game.deadline_date!), timeNum(game.deadline_time)),
    );
  });
  route("dlx", 1, async (ctx, gid) => {
    const game = await svc.organizerOpenGame(gid, uidOf(ctx));
    const had = game.deadline_date !== null;
    await svc.clearDeadline(gid, uidOf(ctx));
    if (had) await notifyPlayers(gid, uidOf(ctx), t.deadlineClearedNotice(game.title));
    await screenDeadline(ctx, uidOf(ctx), gid);
  });
  route("dz", 4, (ctx, gid, ymd, hhmm, tz) => applyDeadline(ctx, gid, toYmd(ymd), timeStr(hhmm), tz));
  route("to", 1, (ctx, gid) => screenTarget(ctx, uidOf(ctx), gid));
  route("lv", 1, async (ctx, gid) => {
    await svc.gameForPlayer(gid, uidOf(ctx));
    await show(
      ctx,
      "Выйти из игры? Ваш список подарков будет удалён.",
      kb.confirm(`lvy:${gid}`, `g:${gid}`, "🚪 Да, выйти", "⬅️ Остаться"),
    );
  });
  route("lvy", 1, async (ctx, gid) => {
    const game = await svc.gameForPlayer(gid, uidOf(ctx));
    await svc.leave(gid, uidOf(ctx));
    await safeSend(ctx, game.organizer_id, `👋 Участник ${e(nameOf(ctx))} вышел из игры «${e(game.title)}».`);
    await screenGames(ctx, uidOf(ctx));
  });
  route("m", 1, (ctx, gid) => screenManage(ctx, uidOf(ctx), gid));
  // Приглашение доступно любому участнику открытой игры: ссылка отдельным сообщением — её удобно переслать.
  route("il", 1, async (ctx, gid) => {
    const game = await svc.gameForPlayer(gid, uidOf(ctx));
    if (game.status !== "open") throw new UserError("Жеребьёвка проведена — приглашать уже поздно.");
    await show(ctx, t.inviteIntro(game.title), kb.back(gid));
    await sendInvite(ctx, game);
  });
  route("ml", 1, async (ctx, gid) => {
    const game = await svc.gameForOrganizer(gid, uidOf(ctx));
    await show(ctx, t.inviteIntro(game.title), kb.backManage(gid));
    await sendInvite(ctx, game);
  });
  route("mp", 1, (ctx, gid) => screenPlayers(ctx, uidOf(ctx), gid));
  route("mpr", 2, async (ctx, gid, target) => {
    await svc.organizerOpenGame(gid, uidOf(ctx));
    const player = await db.getPlayer(gid, target);
    if (!player || target === uidOf(ctx)) throw new UserError("Этого участника нельзя убрать.");
    await show(
      ctx,
      `Убрать ${e(player.name)} из игры? Его список подарков удалится.`,
      kb.confirm(`mpy:${gid}:${target}`, `mp:${gid}`, "❌ Убрать", "⬅️ Отмена"),
    );
  });
  route("mpy", 2, async (ctx, gid, target) => {
    const game = await svc.gameForOrganizer(gid, uidOf(ctx));
    await svc.removePlayer(gid, uidOf(ctx), target);
    await safeSend(ctx, target, `Организатор убрал вас из игры «${e(game.title)}».`);
    await screenPlayers(ctx, uidOf(ctx), gid);
  });
  route("mr", 1, (ctx, gid) => screenRules(ctx, uidOf(ctx), gid));
  route("mra", 1, async (ctx, gid) => {
    await svc.organizerOpenGame(gid, uidOf(ctx));
    await db.setState(uidOf(ctx), "rule", { gid, sel: [] });
    await showPicker(ctx, gid, new Set());
  });
  async function showPicker(ctx: Context, gid: number, selected: Set<number>): Promise<void> {
    await show(
      ctx,
      "Отметьте людей, которые не должны дарить друг другу (минимум 2):",
      kb.rulePicker(gid, await db.getPlayers(gid), selected),
    );
  }
  route(
    "mrt",
    2,
    async (ctx, gid, uid) => {
      await svc.organizerOpenGame(gid, uidOf(ctx));
      const st = await db.getState(uidOf(ctx));
      const sel = new Set<number>(st && st.state === "rule" && st.data.gid === gid ? st.data.sel : []);
      if (!sel.delete(uid)) sel.add(uid);
      await db.setState(uidOf(ctx), "rule", { gid, sel: [...sel].sort((a, b) => a - b) });
      await showPicker(ctx, gid, sel);
    },
    false,
  );
  route(
    "mrs",
    1,
    async (ctx, gid) => {
      const st = await db.getState(uidOf(ctx));
      const sel = new Set<number>(st && st.state === "rule" && st.data.gid === gid ? st.data.sel : []);
      await svc.createRule(gid, uidOf(ctx), sel);
      await db.clearState(uidOf(ctx));
      await screenRules(ctx, uidOf(ctx), gid);
    },
    false,
  );
  route("mrd", 2, async (ctx, gid, rid) => {
    await svc.deleteRule(gid, uidOf(ctx), rid);
    await screenRules(ctx, uidOf(ctx), gid);
  });
  route("mx", 1, async (ctx, gid) => {
    const game = await svc.gameForOrganizer(gid, uidOf(ctx));
    await show(
      ctx,
      `Удалить игру «${e(game.title)}»? Все участники получат уведомление, а списки подарков и пары будут стёрты без возможности восстановления.`,
      kb.confirm(`mxy:${gid}`, `m:${gid}`, "🗑 Да, удалить", "⬅️ Отмена"),
    );
  });
  route("mxy", 1, async (ctx, gid) => {
    const { game, players } = await svc.deleteGame(gid, uidOf(ctx));
    await outbox.send(
      players
        .filter((p) => p.user_id !== game.organizer_id)
        .map((p) => ({ chat: p.user_id, text: `🗑 Организатор удалил игру «${e(game.title)}».` })),
    );
    await screenGames(ctx, uidOf(ctx));
  });
  async function showNotReady(ctx: Context, gid: number, notReady: PlayerReadiness[]): Promise<void> {
    const org = await db.getPlayer(gid, uidOf(ctx));
    await showParts(ctx, t.notReadyParts(notReady, org?.name), kb.backManage(gid));
  }
  route("md", 1, async (ctx, gid) => {
    const game = await svc.organizerOpenGame(gid, uidOf(ctx));
    const n = (await db.getPlayers(gid)).length;
    if (n < MIN_PLAYERS) throw new UserError(`Для жеребьёвки нужно минимум ${MIN_PLAYERS} участника, сейчас ${n}.`);
    const notReady = (await db.getReadiness(gid)).filter((p) => !isReady(p));
    if (notReady.length) return showNotReady(ctx, gid, notReady);
    await show(
      ctx,
      `Запустить жеребьёвку в «${e(game.title)}»? Участников: ${n}.\n\n` +
        "После этого новые участники вступить не смогут, а правила менять нельзя.",
      kb.confirm(`mdy:${gid}`, `m:${gid}`, "🎲 Запустить", "⬅️ Отмена"),
    );
  });
  route("mdy", 1, async (ctx, gid) => {
    const game = await svc.gameForOrganizer(gid, uidOf(ctx));
    let assignment: Map<number, number>;
    try {
      assignment = await svc.runDraw(gid, uidOf(ctx));
    } catch (err) {
      if (err instanceof NotReadyError) return showNotReady(ctx, gid, err.notReady);
      if (err instanceof DrawImpossible) {
        await show(ctx, t.drawImpossible(game.title), kb.drawRetry(gid));
        return;
      }
      throw err;
    }
    const players = new Map((await db.getPlayers(gid)).map((p) => [p.user_id, p.name]));
    const messages: OutMsg[] = [];
    for (const [giver, receiver] of assignment) {
      const parts = t.assignmentParts(game.title, players.get(receiver)!, await db.getWishes(gid, receiver));
      parts.forEach((text, i) =>
        messages.push({
          chat: giver,
          text,
          markup: i === parts.length - 1 ? kb.back(gid) : undefined,
          failNotify:
            i === 0
              ? {
                  chat: game.organizer_id,
                  text: `⚠️ Не удалось доставить пару участнику ${e(players.get(giver)!)}. Пусть откроет бота и нажмёт «🎯 Кому я дарю» в меню игры.`,
                }
              : undefined,
        }),
      );
    }
    try {
      await outbox.send(messages);
    } catch (err) {
      console.error("outbox failed", err);
      await show(
        ctx,
        "✅ Жеребьёвка проведена и сохранена, но рассылку личных сообщений отправить не удалось. " +
          "Попросите участников открыть бота и нажать «🎯 Кому я дарю» в меню игры: пара у каждого уже есть.",
        kb.backManage(gid),
      );
      return;
    }
    await show(
      ctx,
      "🎉 Жеребьёвка проведена! Участникам рассылаются личные сообщения со своей парой — это занимает несколько секунд. " +
        "Если кому-то не дойдёт, я сообщу.\n\nВаша пара придёт вам отдельным сообщением; чужих пар вы не видите.",
      kb.backManage(gid),
    );
  });

  bot.on("callback_query:data", async (ctx) => {
    const [action, ...raw] = ctx.callbackQuery.data.split(":");
    const r = routes.get(action);
    try {
      if (!r || raw.length !== r.n || raw.some((x) => !/^-?\d+$/.test(x))) throw new UserError(t.STALE);
      if (r.clear) await db.clearState(uidOf(ctx));
      await r.fn(ctx, ...raw.map(Number));
    } catch (err) {
      if (err instanceof UserError) {
        await ctx.answerCallbackQuery({ text: err.message, show_alert: true });
        return;
      }
      throw err;
    }
    await ctx.answerCallbackQuery();
  });

  // ----------------------------------------------------------- команды
  bot.command("start", async (ctx) => {
    const uid = uidOf(ctx);
    const name = nameOf(ctx);
    await db.clearState(uid);
    await db.updatePlayerName(uid, name);
    const code = String(ctx.match ?? "").trim();
    if (!code) return screenGames(ctx, uid);
    const { result, game } = await svc.join(code, uid, name);
    if (result === "not_found") {
      await ctx.reply("Игра по этой ссылке не найдена. Попросите организатора прислать ссылку заново.");
      return screenGames(ctx, uid);
    }
    const title = e(game!.title);
    if (result === "closed") {
      await ctx.reply(`В игре «${title}» жеребьёвка уже проведена — вступить нельзя.`);
      return screenGames(ctx, uid);
    }
    if (result === "full") {
      await ctx.reply(`В игре «${title}» уже максимум участников (${MAX_PLAYERS}).`);
      return screenGames(ctx, uid);
    }
    if (result === "joined") {
      await ctx.reply(`Вы в игре «${title}»! 🎉 Добавьте в список подарки, которые хотели бы получить.`);
      const count = (await db.getPlayers(game!.id)).length;
      await safeSend(ctx, game!.organizer_id, `👤 Новый участник игры «${title}»: ${e(name)}. Всего: ${count}.`);
    }
    await screenGame(ctx, uid, game!.id);
  });

  bot.command("menu", async (ctx) => {
    await db.clearState(uidOf(ctx));
    await screenGames(ctx, uidOf(ctx));
  });
  bot.command("new", async (ctx) => {
    await db.setState(uidOf(ctx), "title");
    await ctx.reply(t.ASK_TITLE);
  });
  bot.command("cancel", async (ctx) => {
    await db.clearState(uidOf(ctx));
    await ctx.reply(t.CANCELLED);
    await screenGames(ctx, uidOf(ctx));
  });

  // --------------------------------------------------- ввод текста (FSM)
  async function afterWishSaved(ctx: Context, gid: number, wid: number, saved: string): Promise<void> {
    const uid = uidOf(ctx);
    await db.clearState(uid);
    const game = (await db.getGame(gid))!;
    await ctx.reply(`${saved} ✅\n\n` + t.myWishlist(await db.getWishes(gid, uid), game.status === "drawn"), {
      parse_mode: HTML,
      reply_markup: kb.afterWish(gid, wid),
    });
    await notifySanta(ctx, gid, uid);
  }

  bot.on("message:text", async (ctx) => {
    const uid = uidOf(ctx);
    const text = ctx.message.text;
    const st = text.startsWith("/") ? null : await db.getState(uid);
    if (!st) return void (await ctx.reply(t.UNKNOWN_TEXT));
    try {
      if (st.state === "title") {
        const game = await svc.createGame(text, uid, nameOf(ctx));
        await db.clearState(uid);
        await ctx.reply(
          `Игра «${e(game.title)}» создана! 🎄\n\nПерешлите следующее сообщение тем, кого хотите пригласить. ` +
            "Когда все вступят и добавят подарки — запустите жеребьёвку в «Управление игрой».",
          { parse_mode: HTML },
        );
        await sendInvite(ctx, game);
        await screenGame(ctx, uid, game.id);
      } else if (st.state === "wish_add") {
        const wid = await svc.addWish(st.data.gid, uid, text);
        await afterWishSaved(ctx, st.data.gid, wid, "Добавлено");
      } else if (st.state === "wish_edit") {
        await svc.editWish(st.data.gid, uid, st.data.wid, text);
        await afterWishSaved(ctx, st.data.gid, st.data.wid, "Изменено");
      } else if (st.state === "deadline_date") {
        const date = svc.parseDeadlineDate(text);
        const { gid, mode } = st.data;
        if (mode === "edit") {
          const game = await existingDeadline(gid, uid);
          await applyDeadline(ctx, gid, date, game.deadline_time, game.tz_offset);
          await db.clearState(uid);
        } else {
          await svc.organizerOpenGame(gid, uid);
          await db.setState(uid, "deadline_time", { gid, mode: "new", ymd: ymdNum(date) });
          await ctx.reply(`Дата: ${formatRu(ymdToString(date))}.\n${t.ASK_DEADLINE_TIME}`, { reply_markup: kb.cancelToDeadline(gid) });
        }
      } else if (st.state === "deadline_time") {
        const time = svc.parseDeadlineTime(text);
        const { gid, mode, ymd } = st.data;
        if (mode === "edit") {
          const game = await existingDeadline(gid, uid);
          await applyDeadline(ctx, gid, toYmd(dateNum(game.deadline_date!)), time, game.tz_offset);
          await db.clearState(uid);
        } else {
          await svc.organizerOpenGame(gid, uid);
          await db.clearState(uid);
          await ctx.reply(
            `Дедлайн: ${formatRu(ymdToString(toYmd(ymd)))} ${time}.\nВ каком часовом поясе это время? Напоминания и отсчёт идут по нему.`,
            { reply_markup: kb.tzPicker(gid, ymd, timeNum(time)) },
          );
        }
      } else if (st.state === "wish_link" || st.state === "wish_price") {
        const { gid, wid } = st.data;
        if (st.state === "wish_link") await svc.setWishLink(gid, uid, wid, text);
        else await svc.setWishPrice(gid, uid, wid, text);
        await db.clearState(uid);
        const wish = await svc.ownWish(gid, uid, wid);
        await ctx.reply(`${st.state === "wish_link" ? "Ссылка сохранена" : "Стоимость сохранена"} ✅\n\n${t.wishCard(wish)}`, {
          parse_mode: HTML,
          reply_markup: kb.wishItem(gid, wish),
        });
        await notifySanta(ctx, gid, uid);
      } else {
        await ctx.reply(t.UNKNOWN_TEXT);
      }
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      // состояние сохраняется: можно сразу прислать исправленный текст
      const { gid, wid } = st.data ?? {};
      if (st.state.startsWith("deadline_")) return void (await ctx.reply(err.message, { reply_markup: kb.cancelToDeadline(gid) }));
      const cancel = gid && wid && (st.state === "wish_link" || st.state === "wish_price") ? kb.cancelToItem(gid, wid) : gid ? kb.cancelInput(gid) : undefined;
      await ctx.reply(err.message, cancel ? { reply_markup: cancel } : undefined);
    }
  });

  bot.on("message", async (ctx) => {
    const st = await db.getState(uidOf(ctx));
    await ctx.reply(st && ["title", "wish_add", "wish_edit", "wish_link", "wish_price", "deadline_date", "deadline_time"].includes(st.state) ? t.NON_TEXT : t.UNKNOWN_TEXT);
  });
}
