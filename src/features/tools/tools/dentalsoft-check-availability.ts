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

    const cantidad = args.cantidad ?? 8;
    const buscar = async (filtro: { id_especialidad?: number; id_profesional?: number }) => {
      const r = await dsRequest<DsSlot[]>(
        env,
        "GET",
        `/agenda/disponibilidad/fecha/${fecha}/${idSucursal}/${bloques}`,
        { query: { ...filtro, cantidad, hora } },
      );
      return Array.isArray(r) ? r : [];
    };

    let slots = await buscar({ id_especialidad: especialidad?.id });
    let debug: string | undefined;

    // En Dentalsoft la especialidad de una hora libre sale de la agenda del
    // profesional; si su agenda no la tiene asignada, el filtro por
    // especialidad no trae nada. Entonces se buscan los profesionales que
    // tienen esa especialidad y se consulta por cada uno.
    if (especialidad && slots.length === 0) {
      const { ids, raw } = await profesionalesConEspecialidad(env, especialidad);
      for (const id of ids.slice(0, 4)) slots.push(...(await buscar({ id_profesional: id })));
      slots.sort((a, b) => `${a.fecha} ${a.inicio}`.localeCompare(`${b.fecha} ${b.inicio}`));
      slots = slots.slice(0, cantidad);
      debug = `especialidad ${especialidad.id} "${especialidad.nombre}" sin horas con filtro; profesionales encontrados: [${ids.join(",")}]; horas por profesional: ${slots.length}`;
      if (ids.length === 0) debug += `; listado: ${raw}`;
    }

    const list = slots;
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
            ? "No hay horas libres desde esa fecha con esos filtros. No inventes horas: ofrece tomar sus datos y pasar la conversación a una persona del equipo para que le busque hora."
            : "Ofrece solo estas horas. Para agendar usa dentalsoft_agendar con la fecha, inicio, id_profesional e id_sala exactos de la opción elegida.",
      },
      debug,
    };
  } catch (err) {
    return { ok: false, output: null, error: failMessage("consultar horas", err), debug: debugOf(err) };
  }
}

/**
 * Profesionales que tienen la especialidad, según
 * GET /profesional/listado/especialidades. La forma exacta de la respuesta no
 * está en la documentación: se aceptan filas planas (id_profesional +
 * id_especialidad / nombre_especialidad) o un profesional con una lista
 * `especialidades`.
 */
async function profesionalesConEspecialidad(
  env: NonNullable<Awaited<ReturnType<typeof getDentalsoftEnv>>>,
  esp: { id: number; nombre: string },
): Promise<{ ids: number[]; raw: string }> {
  const data = await dsRequest<unknown>(env, "GET", "/profesional/listado/especialidades");
  const raw = JSON.stringify(data ?? null).slice(0, 400);
  const norm = (v: unknown) =>
    String(v ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  const matches = (e: Record<string, unknown> | null | undefined) =>
    !!e &&
    (Number(e.id_especialidad ?? e.id) === esp.id ||
      (norm(e.nombre_especialidad ?? e.especialidad ?? e.nombre) !== "" &&
        norm(e.nombre_especialidad ?? e.especialidad ?? e.nombre) === norm(esp.nombre)));
  const ids = new Set<number>();
  const rows = Array.isArray(data) ? data : [];
  for (const r of rows as Record<string, unknown>[]) {
    const id = Number(r.id_profesional ?? r.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    const nested = r.especialidades;
    if (Array.isArray(nested)) {
      if ((nested as Record<string, unknown>[]).some((e) => matches(e))) ids.add(id);
    } else if (
      Number(r.id_especialidad) === esp.id ||
      norm(r.nombre_especialidad ?? r.especialidad) === norm(esp.nombre)
    ) {
      ids.add(id);
    }
  }
  return { ids: [...ids], raw };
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
