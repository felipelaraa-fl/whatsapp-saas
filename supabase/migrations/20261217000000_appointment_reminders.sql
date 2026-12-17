-- ============================================================
-- Migration: 20261217000000_appointment_reminders
-- Agente WhatsApp — recordatorios de citas de Dentalsoft por WhatsApp
--
-- Un cron (supabase/cron/schedule-appointment-reminders.sql) llama cada
-- 15 minutos a /api/cron/appointment-reminders. Para cada workspace con
-- recordatorios activos, desde `send_hour` (hora local) toma las citas de
-- dentro de `days_before` días en Dentalsoft y envía la plantilla aprobada.
--
-- appointment_reminders guarda una fila por cita y modo: así una cita nunca
-- recibe dos recordatorios, y Andrés sabe a qué cita responde el paciente.
--
-- Se crea APAGADO y en modo prueba (dry_run): en modo prueba no se envía
-- nada, solo se registra qué se habría enviado.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.reminder_settings (
  workspace_id UUID PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  dry_run BOOLEAN NOT NULL DEFAULT TRUE,
  template_name TEXT NOT NULL DEFAULT 'recordatorio_cita',
  template_language TEXT NOT NULL DEFAULT 'es',
  -- Hora local (zona de la clínica) desde la que se envían los del día.
  send_hour SMALLINT NOT NULL DEFAULT 18 CHECK (send_hour BETWEEN 0 AND 23),
  -- Hora local hasta la que se siguen enviando (citas agendadas tarde): después
  -- de esta hora no se envía nada para no escribir de noche.
  send_until_hour SMALLINT NOT NULL DEFAULT 21 CHECK (send_until_hour BETWEEN 0 AND 23),
  -- 1 = el día anterior a la cita.
  days_before SMALLINT NOT NULL DEFAULT 1 CHECK (days_before BETWEEN 1 AND 7),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_reminder_settings_updated_at ON public.reminder_settings;
CREATE TRIGGER trg_reminder_settings_updated_at
  BEFORE UPDATE ON public.reminder_settings
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

ALTER TABLE public.reminder_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ws members read reminder settings" ON public.reminder_settings;
CREATE POLICY "ws members read reminder settings" ON public.reminder_settings
  FOR SELECT USING (workspace_id IN (SELECT auth_workspace_ids()));

DROP POLICY IF EXISTS "ws admins manage reminder settings" ON public.reminder_settings;
CREATE POLICY "ws admins manage reminder settings" ON public.reminder_settings
  FOR ALL USING (
    workspace_id IN (SELECT auth_workspace_ids())
    AND auth_has_role(workspace_id, ARRAY['admin','manager']::workspace_role[])
  ) WITH CHECK (
    workspace_id IN (SELECT auth_workspace_ids())
    AND auth_has_role(workspace_id, ARRAY['admin','manager']::workspace_role[])
  );

CREATE TABLE IF NOT EXISTS public.appointment_reminders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  cita_id BIGINT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('dry_run', 'live')),
  fecha DATE NOT NULL,
  inicio TEXT NOT NULL,
  paciente_nombre TEXT,
  phone TEXT,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  -- pending: reservada por un envío en curso; sent; skipped (sin celular,
  -- contacto dado de baja...); failed (el proveedor lo rechazó); dry_run.
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'skipped', 'failed', 'dry_run')),
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_appointment_reminders_cita UNIQUE (workspace_id, cita_id, mode)
);

CREATE INDEX IF NOT EXISTS idx_appointment_reminders_conversation
  ON public.appointment_reminders(conversation_id, fecha DESC);
CREATE INDEX IF NOT EXISTS idx_appointment_reminders_fecha
  ON public.appointment_reminders(workspace_id, fecha DESC);

DROP TRIGGER IF EXISTS trg_appointment_reminders_updated_at ON public.appointment_reminders;
CREATE TRIGGER trg_appointment_reminders_updated_at
  BEFORE UPDATE ON public.appointment_reminders
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

ALTER TABLE public.appointment_reminders ENABLE ROW LEVEL SECURITY;

-- Solo lectura para el equipo; escribe el servidor con la service role.
DROP POLICY IF EXISTS "ws members read appointment reminders" ON public.appointment_reminders;
CREATE POLICY "ws members read appointment reminders" ON public.appointment_reminders
  FOR SELECT USING (workspace_id IN (SELECT auth_workspace_ids()));

-- ============================================================
-- End of migration: 20261217000000_appointment_reminders
-- ============================================================

-- La tool de confirmar/cancelar acepta ahora responder a un recordatorio sin
-- RUT (el catálogo es informativo; el agente usa el esquema del código).
UPDATE public.tools
   SET description = 'Confirma o cancela una cita en Dentalsoft (por el recordatorio de este chat, o por RUT + fecha)',
       schema = '{"type":"object","properties":{"accion":{"type":"string","enum":["confirmar","cancelar"]},"rut":{"type":"string"},"fecha":{"type":"string"},"inicio":{"type":"string"}},"required":["accion"]}'
 WHERE key = 'dentalsoft_gestionar_cita';
