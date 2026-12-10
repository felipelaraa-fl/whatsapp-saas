-- ============================================================
-- Migration: 20261210000000_seed_dentalsoft_tools
-- Agente WhatsApp — herramientas de agenda de Dentalsoft
--
-- Las tools están implementadas y registradas en código
-- (src/features/tools/tools/dentalsoft-*.ts). Se insertan en el catálogo
-- public.tools para poder activarlas por workspace desde Settings.
-- Credenciales: variables de entorno DENTALSOFT_* (ver .env.local.example).
-- Idempotente vía ON CONFLICT.
-- ============================================================

INSERT INTO public.tools (key, name, description, schema, sensitivity) VALUES
  ('dentalsoft_disponibilidad', 'Dentalsoft: consultar horas',
   'Consulta las próximas horas libres reales de la agenda de Dentalsoft',
   '{"type":"object","properties":{"fecha_desde":{"type":"string"},"hora_desde":{"type":"string"},"especialidad":{"type":"string"},"duracion_minutos":{"type":"integer"},"cantidad":{"type":"integer"}},"required":["fecha_desde"]}',
   'read'),
  ('dentalsoft_agendar', 'Dentalsoft: agendar hora',
   'Busca o crea la ficha del paciente por RUT y agenda la hora en Dentalsoft',
   '{"type":"object","properties":{"fecha":{"type":"string"},"inicio":{"type":"string"},"id_profesional":{"type":"integer"},"id_sala":{"type":"integer"},"duracion_minutos":{"type":"integer"},"rut":{"type":"string"},"nombre":{"type":"string"},"apellido_paterno":{"type":"string"},"apellido_materno":{"type":"string"},"email":{"type":"string"},"motivo":{"type":"string"}},"required":["fecha","inicio","id_profesional","id_sala","rut","nombre","apellido_paterno"]}',
   'write'),
  ('dentalsoft_gestionar_cita', 'Dentalsoft: confirmar o cancelar cita',
   'Confirma o cancela una cita del paciente (RUT + fecha) en Dentalsoft',
   '{"type":"object","properties":{"accion":{"type":"string","enum":["confirmar","cancelar"]},"rut":{"type":"string"},"fecha":{"type":"string"},"inicio":{"type":"string"}},"required":["accion","rut","fecha"]}',
   'write')
ON CONFLICT (key) DO UPDATE
  SET name = EXCLUDED.name,
      description = EXCLUDED.description,
      schema = EXCLUDED.schema,
      sensitivity = EXCLUDED.sensitivity;

-- ============================================================
-- End of migration: 20261210000000_seed_dentalsoft_tools
-- ============================================================
