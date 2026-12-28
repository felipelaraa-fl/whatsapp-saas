/**
 * Resumen SIN datos personales de las citas de un día de Dentalsoft: qué campos
 * trae la API, qué estados usa y cuántas citas tienen celular, RUT y nombre.
 * Sirve para comprobar, solo con lectura, si se puede armar la lista de
 * pacientes por última visita (control de 6 meses). No guarda valores.
 */

import { patientFromCita, type DsCitaDia } from "./reminder-helpers";

export interface CitasSummary {
  citas: number;
  /** Nombre del campo → tipo(s) de valor que trae (string, number, object...). */
  campos: Record<string, string[]>;
  /** Campos dentro de `paciente`, si la cita lo trae como objeto. */
  camposPaciente: Record<string, string[]>;
  /** Texto de estado → cuántas citas. */
  estados: Record<string, number>;
  conCelular: number;
  conRut: number;
  conNombre: number;
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function addTypes(into: Record<string, Set<string>>, obj: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(obj)) {
    (into[k] ??= new Set()).add(typeOf(v));
  }
}

function finish(sets: Record<string, Set<string>>): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(sets)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, [...v].sort()]),
  );
}

export function summarizeCitas(citas: DsCitaDia[]): CitasSummary {
  const campos: Record<string, Set<string>> = {};
  const camposPaciente: Record<string, Set<string>> = {};
  const estados: Record<string, number> = {};
  let conCelular = 0;
  let conRut = 0;
  let conNombre = 0;
  for (const cita of citas) {
    addTypes(campos, cita);
    if (cita.paciente && typeof cita.paciente === "object" && !Array.isArray(cita.paciente)) {
      addTypes(camposPaciente, cita.paciente as Record<string, unknown>);
    }
    const estado =
      typeof cita.estado_texto === "string" && cita.estado_texto.trim()
        ? cita.estado_texto.trim()
        : "(sin estado)";
    estados[estado] = (estados[estado] ?? 0) + 1;
    const p = patientFromCita(cita);
    if (p.phone) conCelular++;
    if (p.cedula) conRut++;
    if (p.nombre) conNombre++;
  }
  return {
    citas: citas.length,
    campos: finish(campos),
    camposPaciente: finish(camposPaciente),
    estados,
    conCelular,
    conRut,
    conNombre,
  };
}
