-- ============================================================
-- Migration: 20261217000001_reminder_test_phones
-- Recordatorios: envío real acotado a números de prueba.
-- Si test_phones tiene números, con dry_run = false SOLO ellos reciben el
-- recordatorio; las demás citas quedan registradas como prueba (dry_run).
-- Vaciar la lista para enviar a todos.
-- ============================================================

ALTER TABLE public.reminder_settings
  ADD COLUMN IF NOT EXISTS test_phones TEXT[] NOT NULL DEFAULT '{}'::text[];
