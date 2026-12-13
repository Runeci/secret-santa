-- Дедлайн = дата + время. Для уже заданных дедлайнов время по умолчанию 23:59 (раньше был «конец дня»).
ALTER TABLE games ADD COLUMN deadline_time TEXT NOT NULL DEFAULT '23:59';
-- Какие напоминания по текущему дедлайну уже отправлены (сбрасываются при смене дедлайна).
ALTER TABLE games ADD COLUMN rem_day_before INTEGER NOT NULL DEFAULT 0;
ALTER TABLE games ADD COLUMN rem_hour_before INTEGER NOT NULL DEFAULT 0;
ALTER TABLE games ADD COLUMN last_saturday TEXT;
