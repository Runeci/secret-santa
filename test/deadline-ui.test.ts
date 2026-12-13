import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client, Env } from "./helpers/telegram";

let env: Env;
beforeEach(() => {
  env = new Env();
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void env.errors.push(a));
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(env.errors).toEqual([]);
});

const p2 = (n: number) => String(n).padStart(2, "0");
/** DD.MM.YYYY (дата по UTC) через daysAhead суток. */
const ddmmyyyy = (daysAhead: number) => {
  const t = new Date(Date.now() + daysAhead * 86_400_000);
  return `${p2(t.getUTCDate())}.${p2(t.getUTCMonth() + 1)}.${t.getUTCFullYear()}`;
};

async function setup() {
  const org = env.user(1, "Орг"), ann = env.user(2, "Аня"), bob = env.user(3, "Боб");
  await org.say("/new");
  await org.say("Офис");
  const code = /start=(\S+)/.exec(org.inbox().at(-2)!)![1];
  for (const u of [ann, bob]) await u.say(`/start ${code}`);
  const gid = (await env.db.getGameByCode(code))!.id;
  return { org, ann, bob, code, gid };
}

async function openDeadline(org: Client) {
  await org.say("/start");
  await org.click("Управление");
  await org.click("Дедлайн");
}

/** Задаёт дедлайн через интерфейс: дата (+10 суток), время, пояс. */
async function setDeadlineViaUi(org: Client, date = ddmmyyyy(10), time = "18:30", tz = "UTC+3") {
  await org.click("Задать дедлайн");
  await org.say(date);
  await org.say(time);
  await org.click(tz);
}

describe("дедлайн: дата + время", () => {
  it("организатор задаёт дату, время и пояс; участники получают уведомление и видят дедлайн в меню", async () => {
    const { org, ann, bob, gid } = await setup();
    await openDeadline(org);
    expect(org.last()).toContain("Дедлайн не задан");
    expect(org.hasButton("Убрать дедлайн")).toBe(false);

    await org.click("Задать дедлайн");
    await org.say("послезавтра"); // не дата
    expect(org.last()).toContain("Не понял дату");
    await org.say("31.02");
    expect(org.last()).toContain("не существует");
    await org.say("01.01.2020");
    expect(org.last()).toContain("прошла");
    expect(org.hasButton("Отмена")).toBe(true); // ввод не потерян

    await org.say(ddmmyyyy(10));
    expect(org.last()).toContain("Во сколько дедлайн");
    await org.say("поздно");
    expect(org.last()).toContain("Не понял время");
    await org.say("25:00");
    expect(org.last()).toContain("не бывает");
    await org.say("18.30"); // формат с точкой тоже принимается
    expect(org.last()).toContain("18:30");
    expect(org.last()).toContain("В каком часовом поясе");
    await org.click("UTC+3");

    const g = (await env.db.getGame(gid))!;
    expect([g.deadline_time, g.tz_offset]).toEqual(["18:30", 3]);
    expect(g.deadline_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(org.last()).toMatch(/📅 Дедлайн: \d{2}\.\d{2}\.\d{4} 18:30 \(UTC\+3\) — осталось \d+ дн\./);
    for (const label of ["Изменить дату", "Изменить время", "Часовой пояс", "Убрать дедлайн"]) expect(org.hasButton(label), label).toBe(true);

    for (const u of [ann, bob]) expect(u.inbox().some((m) => /назначен дедлайн: \d{2}\.\d{2}\.\d{4} 18:30 \(UTC\+3\)/.test(m))).toBe(true);
    expect(org.inbox().some((m) => m.includes("назначен дедлайн"))).toBe(false); // себе не шлём
    await ann.say("/start");
    expect(ann.last()).toMatch(/📅 Дедлайн: \d{2}\.\d{2}\.\d{4} 18:30 \(UTC\+3\)/);
  });

  it("изменить дату: время и пояс сохраняются; все участники получают «было → стало»", async () => {
    const { org, ann, bob, gid } = await setup();
    await openDeadline(org);
    await setDeadlineViaUi(org, ddmmyyyy(10), "18:30", "UTC+3");
    const before = (await env.db.getGame(gid))!;
    await org.click("Изменить дату");
    await org.say(ddmmyyyy(20));
    const after = (await env.db.getGame(gid))!;
    expect(after.deadline_date).not.toBe(before.deadline_date);
    expect([after.deadline_time, after.tz_offset]).toEqual(["18:30", 3]);
    for (const u of [ann, bob]) {
      const note = u.inbox().find((m) => m.includes("изменён дедлайн"))!;
      expect(note, u.name).toBeTruthy();
      expect(note).toMatch(/Было: \d{2}\.\d{2}\.\d{4} 18:30 \(UTC\+3\)/);
      expect(note).toMatch(/Стало: \d{2}\.\d{2}\.\d{4} 18:30 \(UTC\+3\)/);
      expect(note.match(/Было: (\S+)/)![1]).not.toBe(note.match(/Стало: (\S+)/)![1]);
    }
    expect(org.last()).toContain("Дедлайн:"); // организатор остался на экране настроек
  });

  it("изменить время: дата и пояс сохраняются; уведомление всем", async () => {
    const { org, ann, gid } = await setup();
    await openDeadline(org);
    await setDeadlineViaUi(org, ddmmyyyy(10), "18:30", "UTC+3");
    const before = (await env.db.getGame(gid))!;
    await org.click("Изменить время");
    await org.say("9:15");
    const after = (await env.db.getGame(gid))!;
    expect([after.deadline_date, after.deadline_time, after.tz_offset]).toEqual([before.deadline_date, "09:15", 3]);
    expect(ann.inbox().find((m) => m.includes("изменён дедлайн"))).toMatch(/Было: .* 18:30 .*\nСтало: .* 09:15 /);
  });

  it("изменить часовой пояс: часы остаются теми же по новому поясу; уведомление всем", async () => {
    const { org, ann, gid } = await setup();
    await openDeadline(org);
    await setDeadlineViaUi(org, ddmmyyyy(10), "18:30", "UTC+3");
    await org.click("Часовой пояс");
    expect(org.last()).toContain("Выберите часовой пояс");
    await org.click("UTC+5");
    const g = (await env.db.getGame(gid))!;
    expect([g.deadline_time, g.tz_offset]).toEqual(["18:30", 5]);
    expect(ann.inbox().find((m) => m.includes("изменён дедлайн"))).toMatch(/\(UTC\+3\)[\s\S]*\(UTC\+5\)/);
  });

  it("если ничего не изменилось — участников не беспокоим", async () => {
    const { org, ann } = await setup();
    await openDeadline(org);
    await setDeadlineViaUi(org, ddmmyyyy(10), "18:30", "UTC+3");
    const n = ann.inbox().length;
    await org.click("Изменить время");
    await org.say("18:30"); // то же самое
    expect(ann.inbox().length).toBe(n);
  });

  it("новое значение в прошлом отклоняется, дедлайн не меняется", async () => {
    const { org, ann, gid } = await setup();
    await openDeadline(org);
    await setDeadlineViaUi(org, ddmmyyyy(10), "18:30", "UTC+3");
    const before = (await env.db.getGame(gid))!;
    await org.click("Изменить дату");
    await org.say(ddmmyyyy(-1)); // вчера: разбор пропускает, а проверка момента — нет
    expect(org.last()).toContain("уже прошло");
    expect((await env.db.getGame(gid))!.deadline_date).toBe(before.deadline_date);
    expect(ann.inbox().some((m) => m.includes("изменён дедлайн"))).toBe(false);
    // состояние сохранилось: можно сразу прислать правильную дату
    await org.say(ddmmyyyy(15));
    expect((await env.db.getGame(gid))!.deadline_date).not.toBe(before.deadline_date);
  });

  it("убрать: участники уведомлены, строка из меню исчезает", async () => {
    const { org, ann, gid } = await setup();
    await openDeadline(org);
    await setDeadlineViaUi(org);
    await org.click("Убрать дедлайн");
    expect(org.last()).toContain("Дедлайн не задан");
    expect((await env.db.getGame(gid))!.deadline_date).toBeNull();
    expect(ann.inbox().some((m) => m.includes("дедлайн отменён"))).toBe(true);
    await ann.say("/start");
    expect(ann.last()).not.toContain("Дедлайн");
  });

  it("в меню: сколько осталось (дни, часы, около часа, меньше часа) и «Дедлайн прошёл»", async () => {
    const { ann, gid } = await setup();
    const marks = { dayBefore: true, hourBefore: true, saturday: "2000-01-01" };
    const cases: [number, RegExp][] = [
      [3 * 86_400_000 + 3_600_000, /осталось 3 дн\./],
      [5.5 * 3_600_000, /осталось 5 ч$/m],
      [90 * 60_000, /осталось около часа/],
      [30 * 60_000, /осталось меньше часа/],
      [-2 * 3_600_000, /Дедлайн прошёл/],
    ];
    for (const [delta, re] of cases) {
      const t = new Date(Date.now() + delta);
      await env.db.setDeadline(gid, t.toISOString().slice(0, 10), t.toISOString().slice(11, 16), 0, marks);
      await ann.say("/start");
      expect(ann.last(), String(delta)).toMatch(re);
    }
  });

  it("участник не может ни открыть, ни менять дедлайн (подделанные кнопки)", async () => {
    const { ann, gid } = await setup();
    for (const data of [`dl:${gid}`, `dls:${gid}`, `dld:${gid}`, `dlt:${gid}`, `dlz:${gid}`, `dlx:${gid}`, `dz:${gid}:20991231:1800:3`]) {
      env.alerts.length = 0;
      await ann.rawCallback(data);
      expect(env.alerts.at(-1)?.toLowerCase(), data).toContain("организатор");
    }
    expect((await env.db.getGame(gid))!.deadline_date).toBeNull();
  });

  it("подделанные значения в кнопке выбора пояса отклоняются", async () => {
    const { org, gid } = await setup();
    await org.say("/start");
    const cases: [string, string][] = [
      [`dz:${gid}:20200101:1800:3`, "прошло"],
      [`dz:${gid}:20991231:1800:99`, "часовой пояс"],
      [`dz:${gid}:20991231:9999:3`, "Неверное время"],
    ];
    for (const [data, msg] of cases) {
      await org.rawCallback(data);
      expect(env.alerts.at(-1), data).toContain(msg);
    }
    expect((await env.db.getGame(gid))!.deadline_date).toBeNull();
  });

  it("менять дату/время/пояс, пока дедлайн не задан, нельзя", async () => {
    const { org, gid } = await setup();
    await org.say("/start");
    for (const data of [`dld:${gid}`, `dlt:${gid}`, `dlz:${gid}`]) {
      await org.rawCallback(data);
      expect(env.alerts.at(-1), data).toContain("Сначала задайте дедлайн");
    }
  });

  it("после жеребьёвки раздела «Дедлайн» нет, менять нельзя", async () => {
    const { org, gid } = await setup();
    await openDeadline(org);
    await setDeadlineViaUi(org);
    for (const p of await env.db.getPlayers(gid)) {
      await env.db.addWish(gid, p.user_id, "x");
      await env.db.setReady(gid, p.user_id, true);
    }
    await org.click("Управление");
    await org.click("Провести жеребьёвку");
    await org.click("Запустить");
    await org.click("Управление");
    expect(org.hasButton("Дедлайн")).toBe(false);
    expect(org.last()).not.toContain("📅 Дедлайн");
    await org.rawCallback(`dz:${gid}:20991231:1800:3`);
    expect(env.alerts.at(-1)).toContain("уже проведена");
  });
});
