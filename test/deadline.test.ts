import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { daysWord, deadlineInstant, formatDeadline, localNow, parseDateInput, parseTimeInput, timeLeftText, tzLabel, weekday } from "../src/dates";
import { InvalidInput } from "../src/links";
import { SATURDAY_HOUR, planReminders } from "../src/reminders";

const at = (iso: string) => Date.parse(iso + "Z"); // момент в UTC
const NOW = at("2026-11-13T12:00:00"); // пятница

describe("parseDateInput", () => {
  it.each([
    ["20.12", { y: 2026, m: 12, d: 20 }],
    ["20.12.2026", { y: 2026, m: 12, d: 20 }],
    ["  20.12.2026  ", { y: 2026, m: 12, d: 20 }],
    ["20/12/26", { y: 2026, m: 12, d: 20 }],
    ["20 12", { y: 2026, m: 12, d: 20 }],
    ["2026-12-20", { y: 2026, m: 12, d: 20 }],
    ["5.1", { y: 2027, m: 1, d: 5 }], // без года и уже прошло в этом году — следующий год
    ["13.11", { y: 2026, m: 11, d: 13 }], // сегодня
    ["12.11.2026", { y: 2026, m: 11, d: 12 }], // вчера: допускается (точная проверка — после выбора пояса)
  ])("принимает %j", (input, expected) => expect(parseDateInput(input, NOW)).toEqual(expected));

  it.each([
    ["", /дату/], ["abc", /дату/], ["20.13", /не существует/], ["31.02", /не существует/], ["0.5", /не существует/],
    ["29.02.2027", /не существует/], ["32.01.2027", /не существует/], ["11.11.2026", /прошла/], ["01.01.2020", /прошла/],
    ["01.01.2030", /далеко/], ["20.12.2026.1", /дату/], ["завтра", /дату/],
  ])("отклоняет %j", (input, re) => expect(() => parseDateInput(input, NOW)).toThrow(re));

  it("високосный день принимается, обычный год — нет", () => {
    const jan2028 = at("2028-01-10T12:00:00");
    expect(parseDateInput("29.02.2028", jan2028)).toEqual({ y: 2028, m: 2, d: 29 });
    expect(parseDateInput("29.02", jan2028)).toEqual({ y: 2028, m: 2, d: 29 });
    expect(() => parseDateInput("29.02.2027", at("2027-01-10T12:00:00"))).toThrow(/не существует/);
  });

  it("ошибка — InvalidInput", () => expect(() => parseDateInput("x", NOW)).toThrow(InvalidInput));
});

describe("localNow / вспомогательные", () => {
  it("часовые пояса и смена суток", () => {
    expect(localNow(at("2026-11-13T22:30:00"), 3)).toMatchObject({ y: 2026, m: 11, d: 14, hour: 1 });
    expect(localNow(at("2026-11-13T02:00:00"), -5)).toMatchObject({ d: 12, hour: 21 });
    expect(localNow(at("2026-12-31T23:00:00"), 2)).toMatchObject({ y: 2027, m: 1, d: 1, hour: 1 });
  });
  it("день недели", () => {
    expect(weekday({ y: 2026, m: 11, d: 14 })).toBe(6); // суббота
    expect(weekday({ y: 2026, m: 11, d: 15 })).toBe(0);
  });
  it.each([[1, "1 день"], [2, "2 дня"], [5, "5 дней"], [11, "11 дней"], [21, "21 день"], [22, "22 дня"], [112, "112 дней"]])(
    "daysWord(%i)", (n, w) => expect(daysWord(n)).toBe(w));
  it("tzLabel", () => {
    expect(tzLabel(3)).toBe("UTC+3");
    expect(tzLabel(0)).toBe("UTC+0");
    expect(tzLabel(-5)).toBe("UTC−5");
  });
});

describe("parseTimeInput", () => {
  it.each([
    ["18:00", "18:00"], ["18.00", "18:00"], ["18 00", "18:00"], ["1800", "18:00"], ["9:30", "09:30"], ["930", "09:30"],
    ["9", "09:00"], ["09:05", "09:05"], ["0:00", "00:00"], ["23:59", "23:59"], ["  7:15  ", "07:15"],
  ])("принимает %j", (input, expected) => expect(parseTimeInput(input)).toBe(expected));
  it.each(["", "abc", "24:00", "18:60", "25", "12:5", "1:2:3", "18:00:00", "-1:00", "18,30"])("отклоняет %j", (input) =>
    expect(() => parseTimeInput(input)).toThrow(InvalidInput));
});

describe("момент дедлайна и подписи", () => {
  it("deadlineInstant: местное время минус часовой пояс", () => {
    expect(deadlineInstant("2026-11-25", "18:00", 3)).toBe(Date.UTC(2026, 10, 25, 15, 0));
    expect(deadlineInstant("2026-11-25", "00:30", 3)).toBe(Date.UTC(2026, 10, 24, 21, 30)); // прошлые сутки по UTC
    expect(deadlineInstant("2026-11-25", "23:59", 0)).toBe(Date.UTC(2026, 10, 25, 23, 59));
  });
  it("formatDeadline", () => expect(formatDeadline("2026-11-05", "09:05", 3)).toBe("05.11.2026 09:05 (UTC+3)"));
  const H = 3_600_000;
  it.each([
    [49 * H, "2 дн."], [48 * H, "2 дн."], [47 * H, "47 ч"], [26 * H, "26 ч"], [3 * H, "3 ч"], [2 * H, "2 ч"],
    [119 * 60_000, "около часа"], [61 * 60_000, "около часа"], [59 * 60_000, "меньше часа"], [1, "меньше часа"],
  ])("timeLeftText(%i)", (ms, text) => expect(timeLeftText(ms)).toBe(text));
});

describe("planReminders: суббота в 10:00, за сутки и за час", () => {
  // дедлайн 25.11.2026 18:00 по UTC+3 = 15:00 UTC; суббота — 14.11 и 21.11
  const g = (over: Record<string, unknown> = {}) => ({
    deadline_date: "2026-11-25", deadline_time: "18:00", tz_offset: 3,
    rem_day_before: 0, rem_hour_before: 0, last_saturday: null as string | null, ...over,
  });
  const SAT_10 = at("2026-11-14T07:00:00"); // суббота 10:00 по UTC+3

  it("нет дедлайна — ничего", () => expect(planReminders(g({ deadline_date: null }), SAT_10)).toBeNull());

  describe("по субботам в 10:00, пока до дедлайна больше суток", () => {
    it("суббота 10:00 — напоминание участникам, без сводки организатору", () => {
      const p = planReminders(g(), SAT_10)!;
      expect(p).toMatchObject({ kind: "saturday", organizer: false, marks: { saturday: "2026-11-14" } });
      expect(p.msLeft).toBe(at("2026-11-25T15:00:00") - SAT_10);
      expect(SATURDAY_HOUR).toBe(10);
    });
    it("до 10:00 рано; позже в тот же день (после сбоя) — ещё можно", () => {
      expect(planReminders(g(), at("2026-11-14T06:59:00"))).toBeNull();
      expect(planReminders(g(), at("2026-11-14T15:00:00"))).toMatchObject({ kind: "saturday" });
    });
    it("в обычные дни недели — ничего", () => {
      for (const d of ["10", "11", "12", "13", "15", "16", "17", "18"])
        expect(planReminders(g(), at(`2026-11-${d}T09:00:00`)), d).toBeNull();
    });
    it("в этот день уже отправляли — не повторяем; в следующую субботу — снова", () => {
      expect(planReminders(g({ last_saturday: "2026-11-14" }), SAT_10)).toBeNull();
      expect(planReminders(g({ last_saturday: "2026-11-07" }), SAT_10)).not.toBeNull();
      expect(planReminders(g({ last_saturday: "2026-11-14" }), at("2026-11-21T07:00:00"))).toMatchObject({ kind: "saturday" });
    });
    it("если «за сутки» наступит меньше чем через 2 часа — субботнее не дублирует его", () => {
      // дедлайн воскресенье 11:00 (08:00Z): в субботу 10:00 (07:00Z) до него 25 часов
      expect(planReminders(g({ deadline_date: "2026-11-15", deadline_time: "11:00" }), SAT_10)).toBeNull();
      // а при 30 часах до дедлайна субботнее приходит
      expect(planReminders(g({ deadline_date: "2026-11-15", deadline_time: "16:00" }), SAT_10)).toMatchObject({ kind: "saturday" });
    });
    it("граница суток по часовому поясу: суббота у организатора ≠ суббота по UTC", () => {
      expect(planReminders(g(), at("2026-11-13T21:30:00"))).toBeNull(); // UTC+3: суббота 00:30 — рано
      expect(planReminders(g({ tz_offset: -5 }), at("2026-11-14T03:00:00"))).toBeNull(); // там ещё пятница 22:00
      expect(planReminders(g({ tz_offset: -5 }), at("2026-11-14T15:00:00"))).toMatchObject({ kind: "saturday", marks: { saturday: "2026-11-14" } });
      expect(planReminders(g({ tz_offset: 10 }), at("2026-11-13T23:00:00"))).toBeNull(); // суббота 09:00 — рано
      expect(planReminders(g({ tz_offset: 10 }), at("2026-11-14T00:00:00"))).toMatchObject({ kind: "saturday" }); // суббота 10:00
    });
  });

  describe("за сутки до дедлайна", () => {
    const D = at("2026-11-25T15:00:00");
    it("ровно за сутки — напоминание и сводка организатору", () => {
      expect(planReminders(g(), D - 24 * 3_600_000)).toMatchObject({ kind: "day_before", organizer: true, marks: { dayBefore: true } });
    });
    it("за сутки и минуту — рано (если не суббота)", () => {
      expect(planReminders(g(), D - 24 * 3_600_000 - 60_000)).toBeNull(); // вторник 24.11 14:59Z
    });
    it("в любой день недели; повторно не шлём", () => {
      expect(planReminders(g(), D - 12 * 3_600_000)).toMatchObject({ kind: "day_before" });
      expect(planReminders(g({ rem_day_before: 1 }), D - 12 * 3_600_000)).toBeNull();
    });
  });

  describe("за час до дедлайна", () => {
    const D = at("2026-11-25T15:00:00");
    it("ровно за час — напоминание и сводка; в разметке отмечено и «за сутки»", () => {
      expect(planReminders(g({ rem_day_before: 1 }), D - 3_600_000)).toMatchObject({
        kind: "hour_before", organizer: true, marks: { hourBefore: true, dayBefore: true },
      });
    });
    it("за 61 минуту ещё «за сутки» (если не отправляли), за 59 — уже «за час»", () => {
      expect(planReminders(g(), D - 61 * 60_000)).toMatchObject({ kind: "day_before" });
      expect(planReminders(g({ rem_day_before: 1 }), D - 61 * 60_000)).toBeNull();
      expect(planReminders(g({ rem_day_before: 1 }), D - 59 * 60_000)).toMatchObject({ kind: "hour_before" });
    });
    it("не повторяется", () => expect(planReminders(g({ rem_hour_before: 1, rem_day_before: 1 }), D - 30 * 60_000)).toBeNull());
    it("опоздавшее расписание: за 30 минут, ничего не отправлено — шлём только «за час», не оба", () => {
      expect(planReminders(g(), D - 30 * 60_000)).toMatchObject({ kind: "hour_before", marks: { hourBefore: true, dayBefore: true } });
    });
  });

  it("в момент дедлайна и после — тишина", () => {
    const D = at("2026-11-25T15:00:00");
    for (const dt of [0, 1, 60_000, 3_600_000, 5 * 24 * 3_600_000]) expect(planReminders(g(), D + dt), String(dt)).toBeNull();
  });
  it("переход через год и високосный день", () => {
    // дедлайн 01.01.2027 00:30 по UTC+3 = 31.12.2026 21:30Z; за сутки — 30.12 21:30Z
    expect(planReminders(g({ deadline_date: "2027-01-01", deadline_time: "00:30" }), at("2026-12-30T21:30:00"))).toMatchObject({ kind: "day_before" });
    // 01.03.2028 09:00 UTC+0; за сутки — 29.02.2028 09:00Z (високосный день)
    expect(planReminders(g({ deadline_date: "2028-03-01", deadline_time: "09:00", tz_offset: 0 }), at("2028-02-29T09:00:00"))).toMatchObject({ kind: "day_before" });
  });
});

describe("расписание cron достаточно частое для «за час до дедлайна»", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const crons = [...toml.matchAll(/crons\s*=\s*\[([^\]]*)\]/g)].flatMap((m) => [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]));
  it("один запуск каждые N минут, N ≤ 5, круглые сутки", () => {
    expect(crons.length).toBe(1);
    const [min, hour, dom, mon, dow] = crons[0].split(" ");
    const step = /^\*\/(\d+)$/.exec(min);
    expect(step, `минутное поле «${min}» должно быть вида */N`).not.toBeNull();
    expect(+step![1]).toBeLessThanOrEqual(5);
    expect([hour, dom, mon, dow]).toEqual(["*", "*", "*", "*"]);
  });
});
