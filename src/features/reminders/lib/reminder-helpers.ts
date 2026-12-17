/**
 * Funciones puras de los recordatorios de citas (sin Supabase ni red), para
 * poder probarlas con `node --test`.
 */

import { normalizePhone } from "@/features/inbox/services/phone";

/** Cita tal como la entrega GET /agenda/dia_sucursal/{fecha}/{idSucursal}. */
export type DsCitaDia = Record<string, unknown> & {
  id?: unknown;
  fecha?: unknown;
  inicio?: unknown;
  id_paciente?: unknown;
  estado_texto?: unknown;
};

/** Suma días a una fecha "YYYY-MM-DD" (calendario, sin husos horarios). */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Hora local (0-23) en la zona `tz`. */
export function localHour(tz: string, now = new Date()): number {
  const h = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    hourCycle: "h23",
  }).format(now);
  return Number(h);
}

/** Minutos desde medianoche en la zona de la clínica. */
export function localMinutes(tz: string, now = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

/** Holgura para que la ejecución de las HH:00 (cron cada 15 min) cuente como "HH:00". */
export const CRON_GRACE_MIN = 5;
const CRON_EVERY_MIN = 15;

/**
 * Qué toca enviar ahora:
 * - "tarde": desde send_hour hasta send_until_hour (inclusive HH:00) → citas
 *   de mañana (days_before). Quien agenda antes de esa hora recibe el
 *   recordatorio en la siguiente ejecución (≤ 15 min).
 * - "manana": a morning_hour (una sola ejecución) → citas de HOY que no
 *   recibieron recordatorio (agendadas después del cierre de la tarde).
 * - null: nada.
 */
export function reminderWindow(
  minutes: number,
  cfg: { send_hour: number; send_until_hour: number; morning_hour?: number | null },
): "tarde" | "manana" | null {
  if (minutes >= cfg.send_hour * 60 && minutes <= cfg.send_until_hour * 60 + CRON_GRACE_MIN) {
    return "tarde";
  }
  const morning = cfg.morning_hour;
  if (typeof morning === "number" && minutes >= morning * 60 && minutes < morning * 60 + CRON_EVERY_MIN) {
    return "manana";
  }
  return null;
}

/** "jueves 18 de diciembre" */
export function fechaTexto(date: string): string {
  return new Date(`${date}T12:00:00Z`)
    .toLocaleDateString("es-CL", {
      weekday: "long",
      day: "numeric",
      month: "long",
      timeZone: "UTC",
    })
    .replace(",", "");
}

/** "10:30" a partir de "10:30:00" o "10:30". */
export function horaTexto(inicio: string): string {
  return inicio.slice(0, 5);
}

/**
 * Estados que no deben recibir recordatorio. Dentalsoft entrega el estado
 * como texto ("Cancelada", "Anulada", "No asiste", "Atendida"...).
 */
const SIN_RECORDATORIO = /cancel|anulad|no ?asist|atendid|terminad|finaliz|elimin/i;

export function citaActiva(cita: DsCitaDia): boolean {
  const estado = typeof cita.estado_texto === "string" ? cita.estado_texto : "";
  if (SIN_RECORDATORIO.test(estado)) return false;
  return typeof cita.id === "number" && typeof cita.inicio === "string";
}

const PHONE_KEYS = [
  "celular",
  "paciente_celular",
  "celular_paciente",
  "telefono_celular",
  "movil",
  "telefono",
  "paciente_telefono",
  "fono",
];
const NAME_KEYS = [
  "paciente_nombre",
  "nombre_paciente",
  "nombre",
  "paciente_nombres",
  "nombres",
];
const RUT_KEYS = ["cedula", "paciente_cedula", "rut", "rut_paciente", "cedula_paciente"];

function pickString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return null;
}

export interface PatientFromCita {
  phone: string | null;
  nombre: string | null;
  cedula: string | null;
}

/**
 * Celular, nombre y RUT del paciente si vienen en la cita (sueltos o dentro de
 * `paciente`). No sabemos con certeza qué campos trae la API, así que se
 * prueban los nombres habituales; lo que falte se busca en /paciente/datos.
 */
export function patientFromCita(cita: DsCitaDia): PatientFromCita {
  const nested =
    cita.paciente && typeof cita.paciente === "object"
      ? (cita.paciente as Record<string, unknown>)
      : {};
  const pacienteTexto = typeof cita.paciente === "string" ? cita.paciente.trim() : null;
  return {
    phone: pickString(cita, PHONE_KEYS) ?? pickString(nested, PHONE_KEYS),
    nombre:
      pickString(cita, NAME_KEYS.filter((k) => k !== "nombre")) ??
      pickString(nested, NAME_KEYS) ??
      (pacienteTexto || null),
    cedula: pickString(cita, RUT_KEYS) ?? pickString(nested, RUT_KEYS),
  };
}

/** Primer nombre con mayúscula inicial: "ANA MARIA" → "Ana". */
export function primerNombre(nombre: string | null): string {
  const first = (nombre ?? "").trim().split(/\s+/)[0] ?? "";
  if (!first) return "";
  return first.charAt(0).toLocaleUpperCase("es-CL") + first.slice(1).toLocaleLowerCase("es-CL");
}

/**
 * Celular en E.164. En Chile (código 56) solo se aceptan móviles: +569 y 8
 * dígitos; un número de 8 dígitos sin el 9 inicial (formato antiguo) se
 * completa. `null` si no sirve para WhatsApp.
 */
export function celularE164(raw: string | null, defaultCc: string): string | null {
  if (!raw) return null;
  let digits = raw.replace(/\D/g, "");
  if (!digits) return null;
  if (defaultCc === "56") {
    if (digits.startsWith("56")) digits = digits.slice(2);
    if (digits.length === 8) digits = `9${digits}`;
    if (!/^9\d{8}$/.test(digits)) return null;
    return `+56${digits}`;
  }
  const e164 = normalizePhone(raw, defaultCc);
  return /^\+\d{8,15}$/.test(e164) ? e164 : null;
}

/** Celular enmascarado para registros: +56 9 **** 5678. */
export function maskPhone(phone: string | null): string | null {
  if (!phone) return null;
  return `${phone.slice(0, 4)}****${phone.slice(-4)}`;
}
