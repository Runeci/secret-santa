import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "../src/db";
import { type OutMsg, type Outbox } from "../src/outbox";
import { runReminders } from "../src/reminders";
import { Service, UserError } from "../src/service";
import { createD1 } from "./helpers/d1";
import { plain } from "./helpers/telegram";

const at = (iso: string) => Date.parse(iso + "Z");
const H = 3_600_000;

describe("Service.setDeadline (дата + время)", () => {
  let svc: Service;
  let gid: number;
  beforeEach(async () => {
    svc = new Service(new Database(createD1()));
    gid = (await svc.createGame("Игра", 1, "Орг")).id;
    await svc.join((await svc.db.getGame(gid))!.code, 2, "А");
  });
  const NOW = at("2026-11-13T12:00:00"); // 15:00 по UTC+3
  const set = (time: string, tz = 3, date = { y: 2026, m: 12, d: 20 }, now = NOW) => svc.setDeadline(gid, 1, date, time, tz, now);

  it("ставит, меняет (возвращая прежнюю версию) и убирает", async () => {
    const first = await set("18:00");
    expect([first.game.deadline_date, first.game.deadline_time, first.game.tz_offset]).toEqual(["2026-12-20", "18:00", 3]);
    expect(first.previous.deadline_date).toBeNull();
    expect(first.game.last_saturday).toBe("2026-11-13"); // в день установки субботнее не шлём
    expect([first.game.rem_day_before, first.game.rem_hour_before]).toEqual([0, 0]);

    const second = await set("09:30", 5, { y: 2026, m: 12, d: 25 });
    expect([second.game.deadline_date, second.game.deadline_time, second.game.tz_offset]).toEqual(["2026-12-25", "09:30", 5]);
    expect([second.previous.deadline_date, second.previous.deadline_time, second.previous.tz_offset]).toEqual(["2026-12-20", "18:00", 3]);

    await svc.clearDeadline(gid, 1);
    const g = (await svc.db.getGame(gid))!;
    expect([g.deadline_date, g.rem_day_before, g.rem_hour_before, g.last_saturday]).toEqual([null, 0, 0, null]);
  });

  it("смена дедлайна сбрасывает отметки отправленных напоминаний", async () => {
    await set("18:00");
    await svc.db.markReminded(gid, { dayBefore: true, hourBefore: true, saturday: "2026-11-14" });
    const g = (await set("20:00")).game;
    expect([g.rem_day_before, g.rem_hour_before]).toEqual([0, 0]);
  });

  it("если до дедлайна меньше суток/часа, соответствующие напоминания считаются отработанными (не придут задним числом)", async () => {
    // сейчас 15:00 местных; дедлайн сегодня в 18:00 (через 3 часа): «за сутки» уже в прошлом
    const near = (await set("18:00", 3, { y: 2026, m: 11, d: 13 })).game;
    expect([near.rem_day_before, near.rem_hour_before]).toEqual([1, 0]);
    // через 30 минут (15:30) — «за час» тоже в прошлом
    const veryNear = (await set("15:30", 3, { y: 2026, m: 11, d: 13 })).game;
    expect([veryNear.rem_day_before, veryNear.rem_hour_before]).toEqual([1, 1]);
    // ровно через 25 часов — ни то ни другое
    const far = (await set("16:00", 3, { y: 2026, m: 11, d: 14 })).game;
    expect([far.rem_day_before, far.rem_hour_before]).toEqual([0, 0]);
  });

  it("время в прошлом нельзя (с запасом в минуту); сегодня позже — можно", async () => {
    await expect(set("14:00", 3, { y: 2026, m: 11, d: 13 })).rejects.toThrow(/уже прошло/); // 14:00 < 15:00 местных
    await expect(set("15:00", 3, { y: 2026, m: 11, d: 13 })).rejects.toThrow(/уже прошло/);
    await expect(set("15:01", 3, { y: 2026, m: 11, d: 13 })).rejects.toThrow(/уже прошло/); // меньше минуты до дедлайна
    await set("15:02", 3, { y: 2026, m: 11, d: 13 });
    await expect(set("12:00", 3, { y: 2026, m: 11, d: 12 })).rejects.toThrow(/уже прошло/); // вчера
  });

  it("граница суток по поясу: тот же момент — «уже прошло» в одном поясе и будущее в другом", async () => {
    const n = at("2026-11-12T23:00:00"); // UTC+3: 13.11 02:00; UTC+0: 12.11 23:00
    await svc.setDeadline(gid, 1, { y: 2026, m: 11, d: 12 }, "23:30", 0, n); // через 30 минут по UTC+0
    await expect(svc.setDeadline(gid, 1, { y: 2026, m: 11, d: 12 }, "23:30", 3, n)).rejects.toThrow(/уже прошло/);
  });

  it("часовой пояс и время проверяются", async () => {
    for (const tz of [0, 12]) await set("18:00", tz);
    for (const tz of [13, 15, -1, -5, 2.5, NaN]) await expect(set("18:00", tz), String(tz)).rejects.toThrow(/часовой пояс/);
    for (const time of ["24:00", "18:60", "6:00", "abc", "", "18:00:00"]) await expect(set(time), time).rejects.toThrow(/Неверное время/);
  });

  it("только организатор и только до жеребьёвки", async () => {
    await expect(svc.setDeadline(gid, 2, { y: 2026, m: 12, d: 20 }, "18:00", 3, NOW)).rejects.toThrow(UserError);
    await expect(svc.clearDeadline(gid, 2)).rejects.toThrow(UserError);
    await svc.join((await svc.db.getGame(gid))!.code, 3, "Б");
    for (const p of await svc.db.getPlayers(gid)) {
      await svc.db.addWish(gid, p.user_id, "x");
      await svc.db.setReady(gid, p.user_id, true);
    }
    await svc.runDraw(gid, 1);
    await expect(set("18:00")).rejects.toThrow(/уже проведена/);
    await expect(svc.clearDeadline(gid, 1)).rejects.toThrow(/уже проведена/);
  });

  it("разбор ввода: дата и время — UserError с подсказкой", () => {
    expect(() => svc.parseDeadlineDate("завтра", NOW)).toThrow(UserError);
    expect(svc.parseDeadlineDate("20.12", NOW)).toEqual({ y: 2026, m: 12, d: 20 });
    expect(svc.parseDeadlineTime("18.30")).toBe("18:30");
    expect(() => svc.parseDeadlineTime("поздно")).toThrow(UserError);
  });
});

describe("runReminders: кому и когда приходят напоминания", () => {
  let db: Database;
  let gid: number;
  let svc: Service;
  let sent: OutMsg[];
  const outbox: Outbox = { send: async (m) => void sent.push(...m) };
  const run = (iso: string) => runReminders(db, outbox, at(iso));
  const chats = () => sent.map((m) => m.chat).sort();
  const texts = (chat: number) => sent.filter((m) => m.chat === chat).map((m) => plain(m.text));

  // дедлайн 25.11.2026 18:00 по UTC+3 = 15:00 UTC; суббота — 14.11 и 21.11
  beforeEach(async () => {
    db = new Database(createD1());
    svc = new Service(db);
    const g = await svc.createGame("Офис", 1, "Орг");
    gid = g.id;
    for (const u of [2, 3, 4]) await svc.join(g.code, u, `U${u}`);
    await db.addWish(gid, 2, "книга"); // готов только участник 2
    await db.setReady(gid, 2, true);
    await svc.setDeadline(gid, 1, { y: 2026, m: 11, d: 25 }, "18:00", 3, at("2026-11-01T09:00:00"));
    sent = [];
  });

  it("по субботам в 10:00 — не готовым участникам; готового не беспокоим; организатор тоже участник", async () => {
    expect(await run("2026-11-18T07:00:00")).toBe(0); // среда
    expect(await run("2026-11-14T06:55:00")).toBe(0); // суббота 09:55 — рано
    expect(await run("2026-11-14T07:00:00")).toBe(3); // суббота 10:00
    expect(chats()).toEqual([1, 3, 4]);
    expect(sent.every((m) => m.markup && /Открыть игру/.test(JSON.stringify(m.markup)))).toBe(true);
    expect(texts(3)[0]).toContain("Напоминание");
    expect(texts(3)[0]).toContain("25.11.2026 18:00 (UTC+3)");
    expect(texts(3)[0]).toContain("осталось 11 дн.");
  });

  it("субботнее приходит один раз за день, а через неделю — снова, но уже только не готовым", async () => {
    await run("2026-11-14T07:00:00");
    sent = [];
    for (const t of ["2026-11-14T07:05:00", "2026-11-14T08:00:00", "2026-11-14T17:55:00"]) expect(await run(t), t).toBe(0);
    await db.addWish(gid, 3, "чай");
    await db.setReady(gid, 3, true);
    expect(await run("2026-11-21T07:00:00")).toBe(2);
    expect(chats()).toEqual([1, 4]);
    expect(texts(1)[0]).toContain("осталось 4 дн.");
  });

  it("за сутки: напоминание не готовым + сводка организатору; повторный запуск ничего не добавляет", async () => {
    expect(await run("2026-11-24T14:55:00")).toBe(0); // за 24 ч 5 мин — рано (вторник)
    const n = await run("2026-11-24T15:00:00");
    expect(n).toBe(4); // 1, 3, 4 — напоминание + сводка организатору
    expect(texts(3)).toHaveLength(1);
    expect(texts(3)[0]).toContain("через сутки");
    expect(texts(1)).toHaveLength(2);
    expect(texts(1).some((m) => m.includes("до дедлайна осталось меньше суток") && m.includes("Списки ещё не готовы у"))).toBe(true);
    expect(texts(1).join("\n")).toContain("U3 — нет подарков");
    sent = [];
    expect(await run("2026-11-24T15:05:00")).toBe(0);
    expect(await run("2026-11-25T10:00:00")).toBe(0);
  });

  it("за час: ещё одно напоминание и сводка; после — тишина", async () => {
    await run("2026-11-24T15:00:00"); // «за сутки» отработало
    sent = [];
    expect(await run("2026-11-25T13:55:00")).toBe(0); // за 65 минут — рано
    expect(await run("2026-11-25T14:00:00")).toBe(4);
    expect(texts(4)[0]).toContain("остался час");
    expect(texts(1).some((m) => m.includes("остался час") && m.includes("Списки ещё не готовы у"))).toBe(true);
    sent = [];
    for (const t of ["2026-11-25T14:05:00", "2026-11-25T14:55:00", "2026-11-25T15:00:00", "2026-11-25T15:05:00", "2026-11-26T09:00:00"])
      expect(await run(t), t).toBe(0); // в момент дедлайна и после — ничего
  });

  it("сбой расписания: если «за сутки» и «за час» пропущены, шлём только «за час», а не оба сразу", async () => {
    const n = await run("2026-11-25T14:40:00"); // за 20 минут до дедлайна, ничего ещё не слали
    expect(n).toBe(4);
    expect(texts(3)).toHaveLength(1);
    expect(texts(3)[0]).toContain("остался час");
    sent = [];
    expect(await run("2026-11-25T14:45:00")).toBe(0); // «за сутки» тоже помечено, не придёт следом
  });

  it("все готовы — никому ничего, но отметка ставится: «за час» всё равно проверится заново", async () => {
    for (const u of [1, 3, 4]) {
      await db.addWish(gid, u, "подарок");
      await db.setReady(gid, u, true);
    }
    expect(await run("2026-11-14T07:00:00")).toBe(0);
    expect(await run("2026-11-24T15:00:00")).toBe(0);
    expect((await db.getGame(gid))!.rem_day_before).toBe(1);
    await db.setReady(gid, 4, false); // кто-то вернул список в работу — к «за час» напомним ему
    expect(await run("2026-11-25T14:00:00")).toBe(2); // участнику 4 — напоминание, организатору — сводка
    expect(chats()).toEqual([1, 4]);
  });

  it("не трогаем игры без дедлайна и разыгранные; после жеребьёвки напоминаний нет", async () => {
    const other = await svc.createGame("Без дедлайна", 1, "Орг");
    await svc.join(other.code, 2, "U2");
    sent = [];
    await run("2026-11-14T07:00:00");
    expect(sent.every((m) => !plain(m.text).includes("Без дедлайна"))).toBe(true);

    for (const p of await db.getPlayers(gid)) {
      if (!(await db.getWishes(gid, p.user_id)).length) await db.addWish(gid, p.user_id, "x");
      await db.setReady(gid, p.user_id, true);
    }
    await svc.runDraw(gid, 1);
    expect((await db.gamesWithDeadline()).length).toBe(0);
    sent = [];
    expect(await run("2026-11-24T15:00:00")).toBe(0);
    expect(await run("2026-11-25T14:00:00")).toBe(0);
  });

  it("сбой рассылки не помечает напоминание: повтор в следующий запуск", async () => {
    const failing: Outbox = {
      send: async () => {
        throw new Error("queue down");
      },
    };
    await expect(runReminders(db, failing, at("2026-11-24T15:00:00"))).rejects.toThrow("queue down");
    expect((await db.getGame(gid))!.rem_day_before).toBe(0);
    sent = [];
    expect(await run("2026-11-24T15:05:00")).toBe(4); // следующий запуск — отправили
  });

  it("часовой пояс организатора: у UTC+10 суббота 10:00 — это 00:00 по UTC", async () => {
    await svc.setDeadline(gid, 1, { y: 2026, m: 11, d: 25 }, "18:00", 10, at("2026-11-01T09:00:00"));
    expect(await run("2026-11-13T23:55:00")).toBe(0); // суббота 09:55 — рано
    expect(await run("2026-11-14T00:00:00")).toBe(3);
  });

  it("дедлайн, поставленный в субботу, в тот же день субботним напоминанием не дублируется", async () => {
    await svc.setDeadline(gid, 1, { y: 2026, m: 11, d: 25 }, "18:00", 3, at("2026-11-14T08:00:00")); // суббота 11:00
    expect(await run("2026-11-14T08:05:00")).toBe(0);
    expect(await run("2026-11-21T07:00:00")).toBe(3); // а на следующей неделе — как обычно
  });

  it("смена дедлайна возвращает напоминания в строй", async () => {
    await run("2026-11-24T15:00:00"); // «за сутки» отправлено
    sent = [];
    await svc.setDeadline(gid, 1, { y: 2026, m: 12, d: 10 }, "12:00", 3, at("2026-11-24T16:00:00")); // новый дедлайн: 10.12 09:00Z
    expect(await run("2026-12-09T09:00:00")).toBe(4); // снова «за сутки»
    expect(texts(3)[0]).toContain("10.12.2026 12:00");
  });

  it("дедлайн сдвинули так, что «за сутки» уже в прошлом: задним числом не приходит", async () => {
    await svc.setDeadline(gid, 1, { y: 2026, m: 11, d: 14 }, "20:00", 3, at("2026-11-14T06:00:00")); // сегодня в 20:00, через 11 часов
    expect(await run("2026-11-14T06:05:00")).toBe(0);
    expect(await run("2026-11-14T16:00:00")).toBe(4); // за час до 20:00 (17:00Z) → 16:00Z
  });
});
