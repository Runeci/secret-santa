/** Напоминания о дедлайне. planReminders — чистое решение «что слать сейчас», runReminders — рассылка. */
import { DAY_MS as DAY, HOUR_MS as HOUR, deadlineInstant, localNow, ymdToString } from "./dates";
import type { Database, Game, ReminderMarks } from "./db";
import { isReady } from "./db";
import * as kb from "./keyboards";
import type { OutMsg, Outbox } from "./outbox";
import * as t from "./texts";

/** Субботние напоминания приходят в 10:00 по местному времени организатора. */
export const SATURDAY_HOUR = 10;
export type ReminderKind = "saturday" | "day_before" | "hour_before";

export interface ReminderPlan {
  kind: ReminderKind;
  msLeft: number; // сколько осталось до дедлайна
  organizer: boolean; // прислать организатору сводку (за сутки и за час)
  marks: ReminderMarks; // что отметить отправленным
}

type Scheduled = Pick<
  Game,
  "deadline_date" | "deadline_time" | "tz_offset" | "rem_day_before" | "rem_hour_before" | "last_saturday"
>;

/**
 * Что слать в момент nowMs (не больше одного вида за вызов; расписание вызывает раз в несколько минут):
 *  • за час до дедлайна — один раз (если он уже наступил, «за сутки» тоже считается отработанным);
 *  • за сутки до дедлайна — один раз;
 *  • по субботам в 10:00 по местному времени, пока до дедлайна больше суток (и за сутки не ожидается совсем скоро).
 * Получатели — участники с неготовым списком; организатору дополнительно сводка за сутки и за час.
 */
export function planReminders(g: Scheduled, nowMs: number): ReminderPlan | null {
  if (!g.deadline_date) return null;
  const msLeft = deadlineInstant(g.deadline_date, g.deadline_time, g.tz_offset) - nowMs;
  if (msLeft <= 0) return null; // дедлайн наступил или прошёл

  if (msLeft <= HOUR) {
    if (g.rem_hour_before) return null;
    return { kind: "hour_before", msLeft, organizer: true, marks: { hourBefore: true, dayBefore: true } };
  }
  if (msLeft <= DAY) {
    if (g.rem_day_before) return null;
    return { kind: "day_before", msLeft, organizer: true, marks: { dayBefore: true } };
  }
  // более суток: только субботнее напоминание
  const now = localNow(nowMs, g.tz_offset);
  const today = ymdToString(now);
  if (now.weekday !== 6 || now.hour < SATURDAY_HOUR || g.last_saturday === today) return null;
  if (msLeft - DAY < 2 * HOUR) return null; // «за сутки» придёт меньше чем через 2 часа — не дублируем
  return { kind: "saturday", msLeft, organizer: false, marks: { saturday: today } };
}

/** Проходит по открытым играм с дедлайном и рассылает напоминания через очередь. Возвращает число сообщений. */
export async function runReminders(db: Database, outbox: Outbox, nowMs = Date.now()): Promise<number> {
  let sent = 0;
  for (const game of await db.gamesWithDeadline()) {
    const plan = planReminders(game, nowMs);
    if (!plan) continue;
    const notReady = (await db.getReadiness(game.id)).filter((p) => !isReady(p));
    const messages: OutMsg[] = [];
    const when = { date: game.deadline_date!, time: game.deadline_time, tz: game.tz_offset };
    for (const p of notReady)
      messages.push({ chat: p.user_id, text: t.deadlineReminder(plan.kind, game.title, when, plan.msLeft), markup: kb.openGame(game.id) });
    if (plan.organizer && notReady.length) {
      t.deadlineSummaryParts(plan.kind, game.title, when, notReady).forEach((text, i, parts) =>
        messages.push({ chat: game.organizer_id, text, markup: i === parts.length - 1 ? kb.openGame(game.id) : undefined }),
      );
    }
    if (messages.length) await outbox.send(messages);
    await db.markReminded(game.id, plan.marks); // отметка после успешной отправки: при сбое повторим в следующий запуск
    sent += messages.length;
  }
  return sent;
}
