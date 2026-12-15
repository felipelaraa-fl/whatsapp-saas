-- ============================================================
-- Migration: 20261215000000_dentalsoft_credentials_vault
-- Agente WhatsApp — credenciales de Dentalsoft en Supabase Vault
--
-- Alternativa a las variables de entorno DENTALSOFT_* de Vercel: las claves
-- se guardan cifradas en Vault y el servidor las lee con la service role.
-- Guardarlas (en el SQL Editor de Supabase, nunca por chat):
--   select public.set_dentalsoft_credentials('<client_id>', '<client_secret>', '<rut_sin_dv>');
-- Volver a llamarla las reemplaza (p. ej. al regenerar el secret).
-- ============================================================

CREATE EXTENSION IF NOT EXISTS supabase_vault WITH SCHEMA vault;

CREATE OR REPLACE FUNCTION public.set_dentalsoft_credentials(
  p_client_id text,
  p_client_secret text,
  p_rut_clinica text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_names text[] := ARRAY['dentalsoft_client_id', 'dentalsoft_client_secret', 'dentalsoft_rut_clinica'];
  v_values text[] := ARRAY[trim(p_client_id), trim(p_client_secret), trim(p_rut_clinica)];
  v_id uuid;
BEGIN
  IF coalesce(v_values[1], '') = '' OR coalesce(v_values[2], '') = '' OR coalesce(v_values[3], '') = '' THEN
    RAISE EXCEPTION 'Faltan datos: client_id, client_secret y rut_clinica son obligatorios';
  END IF;
  IF v_values[3] !~ '^[0-9]{6,9}$' THEN
    RAISE EXCEPTION 'rut_clinica va sin puntos, guion ni digito verificador';
  END IF;
  FOR i IN 1..3 LOOP
    SELECT id INTO v_id FROM vault.secrets WHERE name = v_names[i];
    IF v_id IS NULL THEN
      PERFORM vault.create_secret(v_values[i], v_names[i], 'Dentalsoft API (agente WhatsApp)');
    ELSE
      PERFORM vault.update_secret(v_id, v_values[i]);
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_dentalsoft_credentials()
RETURNS TABLE (client_id text, client_secret text, rut_clinica text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'dentalsoft_client_id'),
    (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'dentalsoft_client_secret'),
    (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'dentalsoft_rut_clinica');
$$;

-- Solo el servidor (service role) puede leerlas o escribirlas por la API.
REVOKE ALL ON FUNCTION public.set_dentalsoft_credentials(text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_dentalsoft_credentials() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_dentalsoft_credentials() TO service_role;

-- ============================================================
-- End of migration: 20261215000000_dentalsoft_credentials_vault
-- ============================================================
