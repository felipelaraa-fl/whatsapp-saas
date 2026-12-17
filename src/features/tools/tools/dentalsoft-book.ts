import { createClient as createSbClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Tool, ToolContext, ToolResult } from "../core/tool";
import {
  DATE_RE,
  TIME_RE,
  NOT_CONNECTED,
  dsRequest,
  failMessage,
  debugOf,
  findPacienteByRut,
  getDentalsoftEnv,
  getSucursalId,
  minutesToBlocks,
  parseRut,
  todayIn,
  ULTIMA_HORA,
  type DentalsoftEnv,
} from "../lib/dentalsoft";
import { citaActiva, type DsCitaDia } from "@/features/reminders/lib/reminder-helpers";

const schema = z.object({
  fecha: z.string().describe("Fecha de la hora elegida, YYYY-MM-DD, tal cual la entregó dentalsoft_disponibilidad."),
  inicio: z.string().describe("Hora de inicio HH:MM, tal cual la entregó dentalsoft_disponibilidad."),
  id_profesional: z.number().int().describe("id_profesional de la hora elegida."),
  id_sala: z.number().int().describe("id_sala de la hora elegida."),
  duracion_minutos: z
    .number()
    .int()
    .min(5)
    .max(240)
    .optional()
    .describe("La misma duración usada al consultar disponibilidad (por defecto 30)."),
  rut: z.string().describe("RUT del paciente con dígito verificador, ej: 12.345.678-5."),
  nombre: z.string().min(1).describe("Nombre(s) del paciente."),
  apellido_paterno: z.string().min(1).describe("Apellido paterno del paciente."),
  apellido_materno: z.string().optional().describe("Apellido materno, si lo dio."),
  email: z
    .string()
    .optional()
    .describe("Email del paciente. Obligatorio solo si es paciente nuevo en la clínica."),
  motivo: z
    .string()
    .max(200)
    .optional()
    .describe("Motivo breve, ej: 'Evaluación general' o 'Evaluación de ortodoncia'. Sin datos clínicos."),
});

type Args = z.infer<typeof schema>;

async function contactPhone(ctx: ToolContext): Promise<string | null> {
  if (!ctx.contactId) return null;
  try {
    const supabase = createSbClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    );
    const { data } = await supabase
      .from("contacts")
      .select("phone")
      .eq("id", ctx.contactId)
      .eq("workspace_id", ctx.workspaceId)
      .maybeSingle();
    const phone = (data as { phone?: string | null } | null)?.phone;
    return phone ? phone : null;
  } catch {
    return null;
  }
}

async function run(args: Args, ctx: ToolContext): Promise<ToolResult> {
  const env = await getDentalsoftEnv();
  if (!env) return { ok: false, output: null, error: NOT_CONNECTED, debug: "sin credenciales (env o Vault)" };

  if (!DATE_RE.test(args.fecha) || !TIME_RE.test(args.inicio)) {
    return { ok: false, output: null, error: "fecha debe ser YYYY-MM-DD e inicio HH:MM" };
  }
  if (args.fecha < todayIn(env.timezone)) {
    return { ok: false, output: null, error: "Esa fecha ya pasó. Consulta disponibilidad de nuevo." };
  }
  if (args.inicio > ULTIMA_HORA) {
    return {
      ok: false,
      output: null,
      error: `La última hora que se agenda es a las ${ULTIMA_HORA} (la clínica cierra a las 18:00). Ofrece una hora hasta las ${ULTIMA_HORA}.`,
    };
  }
  const rut = parseRut(args.rut);
  if (!rut) {
    return {
      ok: false,
      output: null,
      error: "El RUT no es válido (el dígito verificador no cuadra). Pídele al paciente que lo revise.",
    };
  }

  try {
    let paciente = await findPacienteByRut(env, rut);
    let nuevo = false;

    if (!paciente) {
      const email = args.email?.trim();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return {
          ok: false,
          output: null,
          error: "Es paciente nuevo: falta su email para crear la ficha. Pídeselo y vuelve a llamar a esta herramienta.",
        };
      }
      const celular = await contactPhone(ctx);
      if (!celular) {
        return { ok: false, output: null, error: "Falta el teléfono del contacto para crear la ficha" };
      }
      const created = await dsRequest<{ mensaje?: string; paciente?: number }>(
        env,
        "POST",
        "/paciente/nuevo",
        {
          body: {
            cedula: rut.dashed,
            tipo_cedula_texto: "RUT",
            nombre: args.nombre.trim(),
            apellido_paterno: args.apellido_paterno.trim(),
            ...(args.apellido_materno?.trim()
              ? { apellido_materno: args.apellido_materno.trim() }
              : {}),
            email,
            celular,
          },
        },
      );
      if (typeof created?.paciente !== "number") {
        return { ok: false, output: null, error: failMessage("crear la ficha", null) };
      }
      paciente = { id: created.paciente, cedula: rut.dashed, nombre: args.nombre };
      nuevo = true;
    }

    const [idSucursal, bloques] = await Promise.all([
      getSucursalId(env),
      minutesToBlocks(env, args.duracion_minutos ?? 30),
    ]);

    // Nunca dos horas el mismo día para el mismo paciente: si el modelo vuelve
    // a agendar (p. ej. tras un "ok, nos vemos"), no se duplica la reserva.
    if (!nuevo) {
      const existente = await citaDelDia(env, args.fecha, idSucursal, paciente.id);
      if (existente) {
        return {
          ok: false,
          output: { fecha: args.fecha, inicio: existente },
          error: `El paciente YA tiene una hora agendada ese día a las ${existente}. No agendes otra ni ofrezcas más horas: confírmale la que tiene. Si pide cambiarla, primero cancela esa con dentalsoft_gestionar_cita y después agenda la nueva.`,
        };
      }
    }

    const observacion = [
      "Agendada por WhatsApp (asistente virtual)",
      args.motivo?.trim() ? `Motivo: ${args.motivo.trim()}` : null,
    ]
      .filter(Boolean)
      .join(". ");

    const cita = await dsRequest<{ mensaje?: string; id_cita?: number }>(
      env,
      "POST",
      "/agenda/cita",
      {
        body: {
          sucursal: idSucursal,
          profesional: args.id_profesional,
          sala: args.id_sala,
          paciente: paciente.id,
          fecha: args.fecha,
          inicio: args.inicio,
          bloques,
          observacion,
          ...(env.tipoAtencion ? { tipo_atencion: env.tipoAtencion } : {}),
        },
      },
    );

    return {
      ok: true,
      output: {
        id_cita: cita?.id_cita ?? null,
        fecha: args.fecha,
        inicio: args.inicio,
        paciente_nuevo: nuevo,
        mensaje: cita?.mensaje ?? "Cita creada",
        nota: "La hora quedó agendada en Dentalsoft. Confírmasela al paciente con fecha y hora, y envía el mensaje de los 15 minutos de tolerancia.",
      },
    };
  } catch (err) {
    return { ok: false, output: null, error: failMessage("agendar", err), debug: debugOf(err) };
  }
}

/** Hora (HH:MM) de la cita activa del paciente ese día, o null. Si la consulta falla, no bloquea. */
async function citaDelDia(
  env: DentalsoftEnv,
  fecha: string,
  idSucursal: number,
  idPaciente: number,
): Promise<string | null> {
  try {
    const citas = await dsRequest<DsCitaDia[]>(env, "GET", `/agenda/dia_sucursal/${fecha}/${idSucursal}`);
    const mia = (Array.isArray(citas) ? citas : []).find(
      (c) => (c as { id_paciente?: number }).id_paciente === idPaciente && citaActiva(c),
    );
    return mia ? String(mia.inicio).slice(0, 5) : null;
  } catch {
    return null;
  }
}

export const dentalsoftBookTool: Tool<Args> = {
  name: "dentalsoft_agendar",
  description:
    "Agenda una hora en Dentalsoft para el paciente (busca su ficha por RUT o la crea si es nuevo). Úsala solo cuando el paciente eligió una de las horas que entregó dentalsoft_disponibilidad y ya tienes su RUT, nombre y apellido.",
  sensitivity: "write",
  timeoutMs: 30_000,
  schema,
  enabledFor: () => true,
  run,
};
