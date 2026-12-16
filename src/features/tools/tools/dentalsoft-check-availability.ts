import { z } from "zod";
import type { Tool, ToolResult } from "../core/tool";
import {
  DATE_RE,
  TIME_RE,
  NOT_CONNECTED,
  dsRequest,
  failMessage,
  debugOf,
  findEspecialidad,
  getDentalsoftEnv,
  getSucursalId,
  minutesToBlocks,
  todayIn,
} from "../lib/dentalsoft";

const schema = z.object({
  fecha_desde: z
    .string()
    .describe(
      "Fecha desde la que buscar horas, formato YYYY-MM-DD (hora de Chile). Usa hoy si el paciente no indica día.",
    ),
  hora_desde: z
    .string()
    .optional()
    .describe(
      "Hora mínima ese primer día, formato HH:MM 24 h (ej: 15:00 si prefiere la tarde). Opcional.",
    ),
  especialidad: z
    .string()
    .optional()
    .describe(
      "Especialidad pedida, ej: 'Ortodoncia', 'Odontología general', 'Endodoncia'. Omite para cualquier profesional.",
    ),
  duracion_minutos: z
    .number()
    .int()
    .min(5)
    .max(240)
    .optional()
    .describe("Duración de la atención en minutos (por defecto 30)."),
  cantidad: z
    .number()
    .int()
    .min(1)
    .max(15)
    .optional()
    .describe("Cuántas horas libres traer (por defecto 8)."),
});

type Args = z.infer<typeof schema>;

/** Minutos entre horas de la agenda de la clínica. */
const GRILLA_MIN = 30;

function enGrilla(hhmm: string): boolean {
  const [h, m] = hhmm.split(":").map(Number);
  return Number.isInteger(h) && Number.isInteger(m) && (h * 60 + m) % GRILLA_MIN === 0;
}

interface DsSlot {
  fecha: string;
  inicio: string;
  fin: string;
  id_profesional: number;
  nombre_profesional?: string | null;
  apellido_paterno_profesional?: string | null;
  id_sala: number;
  nombre_sala?: string;
  id_especialidad?: number | null;
  nombre_especialidad?: string | null;
}

async function run(args: Args): Promise<ToolResult> {
  const env = await getDentalsoftEnv();
  if (!env) return { ok: false, output: null, error: NOT_CONNECTED, debug: "sin credenciales (env o Vault)" };

  if (!DATE_RE.test(args.fecha_desde)) {
    return { ok: false, output: null, error: "fecha_desde debe ser YYYY-MM-DD" };
  }
  if (args.hora_desde && !TIME_RE.test(args.hora_desde)) {
    return { ok: false, output: null, error: "hora_desde debe ser HH:MM (24 h)" };
  }

  // La API responde 400 a fechas pasadas: se parte desde hoy.
  const today = todayIn(env.timezone);
  const fecha = args.fecha_desde < today ? today : args.fecha_desde;
  const hora = args.fecha_desde < today ? undefined : args.hora_desde;
  const minutos = args.duracion_minutos ?? 30;

  try {
    const [idSucursal, bloques] = await Promise.all([
      getSucursalId(env),
      minutesToBlocks(env, minutos),
    ]);

    let especialidad: { id: number; nombre: string } | null = null;
    if (args.especialidad) {
      especialidad = await findEspecialidad(env, args.especialidad);
      if (!especialidad) {
        return {
          ok: false,
          output: null,
          error: `No existe la especialidad "${args.especialidad}" en la agenda. Ofrece las especialidades de la clínica o pasa la conversación a una persona.`,
        };
      }
    }

    const slots = await dsRequest<DsSlot[]>(
      env,
      "GET",
      `/agenda/disponibilidad/fecha/${fecha}/${idSucursal}/${bloques}`,
      {
        query: {
          id_especialidad: especialidad?.id,
          // La API entrega inicios cada bloque (5 min); se piden más y se filtran a la grilla.
          cantidad: Math.min((args.cantidad ?? 8) * Math.max(1, Math.round(GRILLA_MIN / 5)), 60),
          hora,
        },
      },
    );

    const raw = Array.isArray(slots) ? slots : [];
    // La agenda de la clínica va cada 30 minutos (:00 y :30): solo se ofrecen
    // esas horas, sin repetir el mismo inicio.
    const seen = new Set<string>();
    const list = raw
      .filter((s) => enGrilla(s.inicio))
      .filter((s) => {
        const k = `${s.fecha} ${s.inicio.slice(0, 5)} ${s.id_profesional}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, args.cantidad ?? 8);
    // Registro para revisar contra la agenda (solo horas y profesional, sin pacientes).
    const debug = `bloques=${bloques} sucursal=${idSucursal} esp=${especialidad?.id ?? "-"} api=${raw.length} ofrecidas=${list.length} -> ${list
      .map((s) => `${s.fecha} ${s.inicio}-${s.fin} p${s.id_profesional} s${s.id_sala} e${s.id_especialidad ?? "-"}`)
      .join("; ")}`.slice(0, 1500);
    return {
      ok: true,
      output: {
        zona_horaria: env.timezone,
        desde: hora ? `${fecha} ${hora}` : fecha,
        especialidad: especialidad?.nombre ?? "cualquiera",
        duracion_minutos: minutos,
        horas_libres: list.map((s) => ({
          fecha: s.fecha,
          inicio: s.inicio,
          fin: s.fin,
          profesional: [s.nombre_profesional, s.apellido_paterno_profesional]
            .filter(Boolean)
            .join(" "),
          especialidad: s.nombre_especialidad ?? null,
          id_profesional: s.id_profesional,
          id_sala: s.id_sala,
        })),
        nota:
          list.length === 0
            ? "No hay horas libres desde esa fecha con esos filtros. Prueba otra fecha o especialidad; no inventes horas."
            : "Ofrece solo estas horas. Para agendar usa dentalsoft_agendar con la fecha, inicio, id_profesional e id_sala exactos de la opción elegida.",
      },
      debug,
    };
  } catch (err) {
    return { ok: false, output: null, error: failMessage("consultar horas", err), debug: debugOf(err) };
  }
}

export const dentalsoftCheckAvailabilityTool: Tool<Args> = {
  name: "dentalsoft_disponibilidad",
  description:
    "Consulta las próximas horas libres reales en la agenda de Dentalsoft de la clínica. Úsala SIEMPRE antes de ofrecer o agendar una hora; nunca ofrezcas horas que no vengan de aquí.",
  sensitivity: "read",
  timeoutMs: 30_000,
  schema,
  enabledFor: () => true,
  run,
};
