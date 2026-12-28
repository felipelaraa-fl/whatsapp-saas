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
  horaMinimaHoy,
  ULTIMA_HORA,
  ULTIMA_HORA_PEDIDA,
  fueraDeHorarioAtencion,
  salaExcluida,
} from "../lib/dentalsoft";
import { addDays } from "@/features/reminders/lib/reminder-helpers";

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
  hora_pedida: z
    .string()
    .optional()
    .describe(
      "Solo si el PACIENTE pidió una hora específica después de las 17:00 (ej: 17:30), formato HH:MM. Permite devolver esa hora si está libre; nunca la uses para ofrecer horas por tu cuenta.",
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

/** Siguiente hora de la grilla, estrictamente después de hhmm ("HH:MM"), o null si pasa medianoche. */
function siguienteEnGrilla(hhmm: string): string | null {
  const [h, m] = hhmm.split(":").map(Number);
  const t = (Math.floor((h * 60 + m) / GRILLA_MIN) + 1) * GRILLA_MIN;
  if (!Number.isFinite(t) || t >= 24 * 60) return null;
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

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
  if (args.hora_pedida && !TIME_RE.test(args.hora_pedida)) {
    return { ok: false, output: null, error: "hora_pedida debe ser HH:MM (24 h)" };
  }
  // Una hora después de las 17:00 solo se devuelve si el paciente la pidió.
  const horaPedida =
    args.hora_pedida && args.hora_pedida > ULTIMA_HORA && args.hora_pedida <= ULTIMA_HORA_PEDIDA
      ? args.hora_pedida
      : null;

  // La API responde 400 a fechas pasadas: se parte desde hoy.
  const today = todayIn(env.timezone);
  let fecha = args.fecha_desde < today ? today : args.fecha_desde;
  let hora = args.fecha_desde < today ? undefined : args.hora_desde;
  // Hoy solo se ofrecen horas con al menos 1 h 30 de anticipación
  // (si escriben a las 9:00, desde las 10:30).
  const minimaHoy = fecha === today ? horaMinimaHoy(env.timezone) : null;
  if (fecha === today) {
    if (!minimaHoy) {
      fecha = addDays(today, 1);
      hora = undefined;
    } else if (!hora || hora < minimaHoy) {
      hora = minimaHoy;
    }
  }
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

    // La API entrega inicios cada bloque (5 min) y la agenda de la clínica va
    // cada 30 (:00 y :30). Se pide de a pocas horas (como antes, que la API
    // acepta), se dejan las de la grilla y, si faltan, se vuelve a pedir desde
    // la siguiente hora de la grilla. Máximo 6 consultas.
    const objetivo = args.cantidad ?? 8;
    const seen = new Set<string>();
    const list: DsSlot[] = [];
    let raw = 0;
    let qFecha = fecha;
    let qHora = hora;
    for (let i = 0; i < 6 && list.length < objetivo; i++) {
      const page = await dsRequest<DsSlot[]>(
        env,
        "GET",
        `/agenda/disponibilidad/fecha/${qFecha}/${idSucursal}/${bloques}`,
        { query: { id_especialidad: especialidad?.id, cantidad: 15, hora: qHora } },
      );
      const rows = Array.isArray(page) ? page : [];
      raw += rows.length;
      for (const s of rows) {
        if (salaExcluida(s.nombre_sala)) continue; // agenda antigua de Dentalink
        if (!enGrilla(s.inicio)) continue;
        if (fueraDeHorarioAtencion(s.inicio.slice(0, 5), minutos)) continue; // almuerzo / antes de abrir
        if (minimaHoy && s.fecha === today && s.inicio.slice(0, 5) < minimaHoy) continue;
        if (s.inicio.slice(0, 5) > ULTIMA_HORA && s.inicio.slice(0, 5) !== horaPedida) continue;
        const k = `${s.fecha} ${s.inicio.slice(0, 5)} ${s.id_profesional}`;
        if (seen.has(k)) continue;
        seen.add(k);
        list.push(s);
      }
      if (rows.length < 15) break; // no hay más
      const last = rows[rows.length - 1];
      const siguiente = siguienteEnGrilla(last.inicio);
      if (!siguiente) break;
      qFecha = last.fecha;
      qHora = siguiente;
    }
    list.sort((x, y) => `${x.fecha} ${x.inicio}`.localeCompare(`${y.fecha} ${y.inicio}`));
    list.splice(objetivo);
    // Registro para revisar contra la agenda (solo horas y profesional, sin pacientes).
    const debug = `bloques=${bloques} sucursal=${idSucursal} esp=${especialidad?.id ?? "-"} api=${raw} ofrecidas=${list.length} -> ${list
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
