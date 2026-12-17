/**
 * Recordatorios de citas de Dentalsoft por WhatsApp.
 *
 * Lo llama /api/cron/appointment-reminders cada 15 minutos (Dentalsoft no
 * avisa cuando se agenda, así que se revisa la agenda). Por cada workspace con
 * reminder_settings.enabled:
 *   - de `send_hour` a `send_until_hour` (hora local, HH:00 inclusive): citas
 *     de dentro de `days_before` días. Quien agenda en ese rango recibe el
 *     recordatorio a los ≤ 15 min.
 *   - a `morning_hour` (una ejecución): citas de HOY sin recordatorio, es
 *     decir, las agendadas después del cierre de la tarde.
 * Envía a cada paciente la plantilla aprobada `template_name` con:
 *   {{1}} primer nombre · {{2}} fecha ("jueves 18 de diciembre") · {{3}} hora
 *
 * appointment_reminders tiene una fila por cita y modo, que se reserva ANTES
 * de enviar: una cita nunca recibe dos recordatorios, aunque dos ejecuciones
 * se crucen. En modo prueba (dry_run) no se envía nada: solo queda la fila con
 * lo que se habría enviado, para revisarlo antes de encenderlo.
 *
 * Por WhatsApp solo viajan nombre, fecha y hora. Ningún dato clínico.
 */

import { createClient as createSbClient } from "@supabase/supabase-js";
import { dispatchTemplate } from "@/features/inbox/services/dispatch";
import { DEFAULT_COUNTRY_CODE } from "@/features/inbox/services/phone";
import {
  fillTemplateVariables,
  listTemplates,
} from "@/features/inbox/services/templates";
import {
  DentalsoftError,
  debugOf,
  dsRequest,
  getDentalsoftEnv,
  getSucursalId,
  todayIn,
  type DentalsoftEnv,
} from "@/features/tools/lib/dentalsoft";
import {
  addDays,
  celularE164,
  citaActiva,
  fechaTexto,
  horaTexto,
  localMinutes,
  reminderWindow,
  maskPhone,
  patientFromCita,
  primerNombre,
  type DsCitaDia,
} from "../lib/reminder-helpers";

function svc() {
  return createSbClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
}
type Db = ReturnType<typeof svc>;

interface ReminderSettings {
  workspace_id: string;
  enabled: boolean;
  dry_run: boolean;
  template_name: string;
  template_language: string;
  send_hour: number;
  send_until_hour: number;
  days_before: number;
  /** Hora de la pasada de la mañana (citas de hoy sin recordatorio). Por defecto 9; null la apaga. */
  morning_hour?: number | null;
  /**
   * Modo de prueba con envío real acotado: si tiene números (E.164), en modo
   * real solo ellos reciben el recordatorio; el resto queda registrado como
   * prueba (dry_run), sin enviarse.
   */
  test_phones: string[] | null;
}

export interface WorkspaceRunResult {
  workspaceId: string;
  fecha?: string;
  skipped?: string;
  citas?: number;
  sent: number;
  dryRun: number;
  omitted: number;
  failed: number;
  error?: string;
}

/** Corta antes del límite de la función para no dejar filas 'pending'. */
const TIME_BUDGET_MS = 240_000;

export async function runAppointmentReminders(
  now = new Date(),
): Promise<WorkspaceRunResult[]> {
  const supabase = svc();
  const { data, error } = await supabase
    .from("reminder_settings")
    .select("*")
    .eq("enabled", true);
  if (error) throw new Error(`[reminders] settings: ${error.message}`);
  const rows = (data ?? []) as ReminderSettings[];
  if (rows.length === 0) return [];

  const env = await getDentalsoftEnv();
  const results: WorkspaceRunResult[] = [];
  const startedAt = Date.now();
  for (const settings of rows) {
    const base = { workspaceId: settings.workspace_id, sent: 0, dryRun: 0, omitted: 0, failed: 0 };
    if (!env) {
      results.push({ ...base, skipped: "dentalsoft_no_conectado" });
      continue;
    }
    try {
      results.push(await runWorkspace(supabase, env, settings, now, startedAt));
    } catch (err) {
      const debug = debugOf(err);
      await logEvent(supabase, settings.workspace_id, "error", { stage: "run", debug });
      results.push({ ...base, error: debug });
    }
  }
  return results;
}

async function runWorkspace(
  supabase: Db,
  env: DentalsoftEnv,
  settings: ReminderSettings,
  now: Date,
  startedAt: number,
): Promise<WorkspaceRunResult> {
  const result: WorkspaceRunResult = {
    workspaceId: settings.workspace_id,
    sent: 0,
    dryRun: 0,
    omitted: 0,
    failed: 0,
  };
  const minutes = localMinutes(env.timezone, now);
  const morningHour = settings.morning_hour === undefined ? 9 : settings.morning_hour;
  const ventana = reminderWindow(minutes, { ...settings, morning_hour: morningHour });
  if (!ventana) {
    result.skipped = "fuera_de_horario";
    return result;
  }
  const today = todayIn(env.timezone, now);
  const fecha = ventana === "tarde" ? addDays(today, settings.days_before) : today;
  result.fecha = fecha;
  const mode = settings.dry_run ? "dry_run" : "live";

  // La plantilla debe estar aprobada: sin ella no hay nada que enviar.
  let templateBody = "";
  if (!settings.dry_run) {
    const approved = await listTemplates(settings.workspace_id, "approved");
    const tpl = approved.find(
      (t) => t.name === settings.template_name && t.language === settings.template_language,
    );
    if (!tpl) {
      result.skipped = "plantilla_no_aprobada";
      await logEvent(supabase, settings.workspace_id, "warn", {
        stage: "template",
        template: settings.template_name,
        nota: "La plantilla no está aprobada en este workspace: no se envió ningún recordatorio.",
      });
      return result;
    }
    templateBody = tpl.body_template;
  }

  const idSucursal = await getSucursalId(env);
  const raw = await dsRequest<DsCitaDia[]>(
    env,
    "GET",
    `/agenda/dia_sucursal/${fecha}/${idSucursal}`,
  );
  // En la pasada de la mañana solo citas que todavía no empiezan.
  const minInicio =
    ventana === "manana"
      ? `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`
      : null;
  const citas = (Array.isArray(raw) ? raw : [])
    .filter(citaActiva)
    .filter((c) => !minInicio || String(c.inicio).slice(0, 5) > minInicio);
  result.citas = citas.length;
  if (citas.length === 0) return result;

  // Citas que ya tienen fila (enviada, omitida o en curso) en este modo. Con
  // números de prueba, una cita ya registrada como prueba tampoco se repite.
  const restricted = mode === "live" && testPhones(settings).length > 0;
  const { data: done } = await supabase
    .from("appointment_reminders")
    .select("cita_id")
    .eq("workspace_id", settings.workspace_id)
    .in("mode", restricted ? ["live", "dry_run"] : [mode])
    .in("cita_id", citas.map((c) => c.id as number));
  const doneIds = new Set((done ?? []).map((r) => Number(r.cita_id)));

  const defaultCc = await workspaceCountryCode(supabase, settings.workspace_id);

  for (const cita of citas) {
    if (doneIds.has(cita.id as number)) continue;
    if (Date.now() - startedAt > TIME_BUDGET_MS) break;
    const outcome = await remindOne(supabase, env, settings, mode, cita, fecha, defaultCc, templateBody);
    if (outcome === "sent") result.sent++;
    else if (outcome === "dry_run") result.dryRun++;
    else if (outcome === "skipped") result.omitted++;
    else if (outcome === "failed") result.failed++;
  }
  return result;
}

type Outcome = "sent" | "dry_run" | "skipped" | "failed" | "taken";

async function remindOne(
  supabase: Db,
  env: DentalsoftEnv,
  settings: ReminderSettings,
  mode: "dry_run" | "live",
  cita: DsCitaDia,
  fecha: string,
  defaultCc: string,
  templateBody: string,
): Promise<Outcome> {
  const citaId = cita.id as number;
  const inicio = horaTexto(cita.inicio as string);

  // 1. Reservar la cita: si otra ejecución ya la tomó, no se toca.
  const { data: claimed, error: claimErr } = await supabase
    .from("appointment_reminders")
    .insert({
      workspace_id: settings.workspace_id,
      cita_id: citaId,
      mode,
      fecha,
      inicio,
      status: "pending",
    })
    .select("id")
    .maybeSingle();
  if (claimErr || !claimed) return "taken";
  const rowId = claimed.id as string;
  const finish = (patch: Record<string, unknown>) =>
    supabase.from("appointment_reminders").update(patch).eq("id", rowId);

  // 2. Datos del paciente: de la cita o, si faltan, de su ficha.
  let { phone: rawPhone, nombre, cedula } = patientFromCita(cita);
  if ((!rawPhone || !nombre) && cedula) {
    try {
      const p = await dsRequest<Record<string, unknown> | null>(env, "GET", "/paciente/datos", {
        query: { cedula, tipo_cedula_texto: "RUT" },
      });
      if (p) {
        const fromFicha = patientFromCita({ paciente: p });
        rawPhone = rawPhone ?? fromFicha.phone;
        nombre = nombre ?? (typeof p.nombre === "string" ? p.nombre : null);
      }
    } catch (err) {
      if (!(err instanceof DentalsoftError && (err.status === 400 || err.status === 404))) {
        await finish({ status: "failed", reason: `ficha: ${debugOf(err)}` });
        return "failed";
      }
    }
  }
  const phone = celularE164(rawPhone, defaultCc);
  if (!phone) {
    // Sin celular útil. Se registran solo los NOMBRES de los campos que trae
    // la cita (no sus valores), para ajustar el código si la API los nombra
    // distinto.
    await finish({
      status: "skipped",
      paciente_nombre: nombre,
      reason: rawPhone
        ? "celular_invalido"
        : `sin_celular (campos de la cita: ${Object.keys(cita).join(", ")})`,
    });
    return "skipped";
  }

  const variables = [primerNombre(nombre) || "paciente", fechaTexto(fecha), inicio];

  // Envío real acotado a los números de prueba: los demás quedan como prueba.
  const allowed = testPhones(settings);
  if (mode === "live" && allowed.length > 0 && !allowed.includes(phone)) {
    await supabase.from("appointment_reminders").delete().eq("id", rowId);
    await supabase.from("appointment_reminders").insert({
      workspace_id: settings.workspace_id,
      cita_id: citaId,
      mode: "dry_run",
      fecha,
      inicio,
      status: "dry_run",
      paciente_nombre: nombre,
      phone: maskPhone(phone),
      reason: `no está en test_phones; se enviaría: ${variables.join(" | ")}`,
    });
    return "dry_run";
  }

  if (mode === "dry_run") {
    await finish({
      status: "dry_run",
      paciente_nombre: nombre,
      phone: maskPhone(phone),
      reason: `se enviaría: ${variables.join(" | ")}`,
    });
    return "dry_run";
  }

  // 3. Contacto y conversación (sin tocar la ventana de 24 h).
  const contact = await ensureContact(supabase, settings.workspace_id, phone, nombre);
  if (!contact) {
    await finish({ status: "failed", phone, paciente_nombre: nombre, reason: "no se pudo crear el contacto" });
    return "failed";
  }
  if (!contact.optIn) {
    await finish({ status: "skipped", phone, paciente_nombre: nombre, contact_id: contact.id, reason: "contacto dado de baja (opt_in = false)" });
    return "skipped";
  }
  const conversationId = await ensureConversation(supabase, settings.workspace_id, contact.id);
  if (!conversationId) {
    await finish({ status: "failed", phone, paciente_nombre: nombre, contact_id: contact.id, reason: "no se pudo crear la conversación" });
    return "failed";
  }

  // 4. Enviar la plantilla.
  const sent = await dispatchTemplate({
    workspaceId: settings.workspace_id,
    conversationId,
    templateName: settings.template_name,
    templateLanguage: settings.template_language,
    components: [
      {
        type: "body",
        parameters: variables.map((text) => ({ type: "text" as const, text })),
      },
    ],
    bodyText: templateBody ? fillTemplateVariables(templateBody, variables) : undefined,
  });
  await finish({
    status: sent.ok ? "sent" : "failed",
    phone,
    paciente_nombre: nombre,
    contact_id: contact.id,
    conversation_id: conversationId,
    reason: sent.ok ? null : (sent.errorCode ?? sent.error ?? "error"),
  });
  return sent.ok ? "sent" : "failed";
}

function testPhones(settings: ReminderSettings): string[] {
  return (settings.test_phones ?? [])
    .map((p) => celularE164(p, "56") ?? p.trim())
    .filter(Boolean);
}

async function ensureContact(
  supabase: Db,
  workspaceId: string,
  phone: string,
  nombre: string | null,
): Promise<{ id: string; optIn: boolean } | null> {
  const { data: existing } = await supabase
    .from("contacts")
    .select("id, opt_in")
    .eq("workspace_id", workspaceId)
    .eq("phone", phone)
    .maybeSingle();
  if (existing) return { id: existing.id as string, optIn: existing.opt_in !== false };

  // Paciente de la clínica que dejó su celular en la ficha: recibe mensajes
  // de servicio (recordatorios) sobre sus propias citas.
  const { data, error } = await supabase
    .from("contacts")
    .insert({
      workspace_id: workspaceId,
      phone,
      name: nombre,
      source: "dentalsoft_recordatorio",
      opt_in: true,
      opt_in_at: new Date().toISOString(),
    })
    .select("id")
    .single();
  if (error || !data) {
    // Carrera con un mensaje entrante del mismo número: leerlo de nuevo.
    const { data: again } = await supabase
      .from("contacts")
      .select("id, opt_in")
      .eq("workspace_id", workspaceId)
      .eq("phone", phone)
      .maybeSingle();
    return again ? { id: again.id as string, optIn: again.opt_in !== false } : null;
  }
  return { id: data.id as string, optIn: true };
}

async function ensureConversation(
  supabase: Db,
  workspaceId: string,
  contactId: string,
): Promise<string | null> {
  const { data: existing } = await supabase
    .from("conversations")
    .select("id")
    .eq("workspace_id", workspaceId)
    .eq("contact_id", contactId)
    .eq("channel", "whatsapp")
    .maybeSingle();
  if (existing) return existing.id as string;
  const { data, error } = await supabase
    .from("conversations")
    .insert({ workspace_id: workspaceId, contact_id: contactId, channel: "whatsapp" })
    .select("id")
    .single();
  if (error || !data) {
    const { data: again } = await supabase
      .from("conversations")
      .select("id")
      .eq("workspace_id", workspaceId)
      .eq("contact_id", contactId)
      .eq("channel", "whatsapp")
      .maybeSingle();
    return (again?.id as string | undefined) ?? null;
  }
  return data.id as string;
}

async function workspaceCountryCode(supabase: Db, workspaceId: string): Promise<string> {
  const { data } = await supabase
    .from("business_info")
    .select("structured")
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  const cc = (data?.structured as { default_country_code?: string } | null)?.default_country_code;
  return cc ?? DEFAULT_COUNTRY_CODE;
}

async function logEvent(
  supabase: Db,
  workspaceId: string,
  level: "info" | "warn" | "error",
  payload: Record<string, unknown>,
): Promise<void> {
  await supabase.from("events").insert({
    type: "appointment_reminders",
    level,
    workspace_id: workspaceId,
    payload,
  });
}

/**
 * La cita más próxima (hoy o después) por la que se le envió recordatorio a
 * esta conversación. Andrés la usa para confirmar o cancelar sin pedir el RUT
 * cuando el paciente responde al recordatorio.
 */
export async function latestReminderForConversation(
  workspaceId: string,
  conversationId: string,
  today: string,
): Promise<{ cita_id: number; fecha: string; inicio: string } | null> {
  const { data } = await svc()
    .from("appointment_reminders")
    .select("cita_id, fecha, inicio")
    .eq("workspace_id", workspaceId)
    .eq("conversation_id", conversationId)
    .eq("mode", "live")
    .eq("status", "sent")
    .gte("fecha", today)
    .order("fecha", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (!data) return null;
  return { cita_id: Number(data.cita_id), fecha: String(data.fecha), inicio: String(data.inicio) };
}
