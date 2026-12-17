-- ============================================================
-- Post-deploy cron: recordatorios de citas de Dentalsoft (pg_cron + pg_net)
--
-- Igual que schedule-buffer-flush.sql: reemplaza __APP_URL__ y __CRON_SECRET__
-- con los mismos valores que usa el job 'buffer-flush' (puedes copiarlos de
--   select command from cron.job where jobname = 'buffer-flush';
-- ) y pégalo en Supabase → SQL Editor. Es idempotente.
-- ============================================================

select cron.schedule(
  'appointment-reminders',
  '*/15 * * * *',          -- cada 15 minutos; envía entre send_hour y send_until_hour (18 a 21 por defecto)
  $job$
    select net.http_get(
      url     := '__APP_URL__/api/cron/appointment-reminders',
      headers := jsonb_build_object('Authorization', 'Bearer __CRON_SECRET__'),
      timeout_milliseconds := 60000
    );
  $job$
);

-- Activar para el workspace (empieza en MODO PRUEBA: no envía nada):
--   insert into reminder_settings (workspace_id, enabled)
--   select id, true from workspaces where name ilike '%cruces%'
--   on conflict (workspace_id) do update set enabled = true;
--
-- Ver lo que se habría enviado:
--   select fecha, inicio, paciente_nombre, phone, status, reason
--   from appointment_reminders order by created_at desc limit 50;
--
-- Pasar a envío real (con la plantilla 'recordatorio_cita' ya aprobada):
--   update reminder_settings set dry_run = false;
--
-- Quitar el job:
--   select cron.unschedule('appointment-reminders');
