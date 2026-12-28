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
  celularCandidatos,
  DentalsoftError,
  findPacienteByRut,
  getDentalsoftEnv,
  getSucursalId,
  minutesToBlocks,
  parseRut,
  todayIn,
  ULTIMA_HORA_PEDIDA,
  fueraDeHorarioAtencion,
  nombreDeSala,
  salaExcluida,
  type DentalsoftEnv,
} from "../lib/dentalsoft";
import { citaActiva, type DsCitaDia } from "@/features/reminders/lib/reminder-helpers";
import { latestReminderForConversation } from "@/features/reminders/services/appointment-reminders";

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
  rut: z
    .string()
    .optional()
    .describe(
      "RUT del paciente con dígito verificador, ej: 12.345.678-5. OMÍTELO solo para REAGENDAR la cita del recordatorio de este chat: la herramienta usa la ficha de esa cita, agenda la nueva hora y cancela la anterior.",
    ),
  nombre: z.string().optional().describe("Nombre(s) del paciente. Obligatorio si es paciente nuevo."),
  apellido_paterno: z.string().optional().describe("Apellido paterno. Obligatorio si es paciente nuevo."),
  apellido_materno: z.string().optional().describe("Apellido materno, si lo dio."),
  email: z
    .string()
    .optional()
    .describe("Email del paciente. Obligatorio solo si es paciente nuevo en la clínica."),
  celular: z
    .string()
    .optional()
    .describe(
      "OPCIONAL. Solo si el paciente pidió usar OTRO número distinto al de este chat. En cualquier formato (+56 9 1234 5678, 912345678...): la herramienta lo normaliza sola. NUNCA le pidas al paciente el celular ni que lo reformatee: por defecto se usa el número de este WhatsApp.",
    ),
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
  // Hasta las 17:00 se ofrece; las 17:30 solo si el paciente la pidió (la
  // disponibilidad ya la entregó con hora_pedida). Después, nunca.
  if (args.inicio > ULTIMA_HORA_PEDIDA) {
    return {
      ok: false,
      output: null,
      error: `La última hora que se agenda es a las ${ULTIMA_HORA_PEDIDA} (la clínica cierra a las 18:00). Ofrece la hora libre más cercana.`,
    };
  }
  // Almuerzo (13:30–15:00) o antes de las 10:00: la agenda puede mostrarlo libre.
  if (fueraDeHorarioAtencion(args.inicio, args.duracion_minutos ?? 30)) {
    return {
      ok: false,
      output: null,
      error:
        "Esa hora cae fuera del horario de atención (10:00–13:30 y 15:00–18:00; almuerzo 13:30–15:00). Consulta disponibilidad de nuevo y ofrece otra hora.",
    };
  }
  // Sin RUT: reagendar la cita del recordatorio de este chat.
  let reagenda: { cita_id: number; fecha: string; inicio: string } | null = null;
  let paciente: { id: number; cedula?: string; nombre?: string } | null = null;
  const rut = args.rut ? parseRut(args.rut) : null;
  if (!args.rut) {
    try {
      reagenda = await latestReminderForConversation(ctx.workspaceId, ctx.conversationId, todayIn(env.timezone));
      if (reagenda) {
        const anterior = await dsRequest<{ id_paciente?: number }>(env, "GET", `/agenda/cita/${reagenda.cita_id}`);
        if (typeof anterior?.id_paciente === "number") paciente = { id: anterior.id_paciente };
      }
    } catch (err) {
      return { ok: false, output: null, error: "No pude revisar la cita del recordatorio. Pídele el RUT al paciente.", debug: debugOf(err) };
    }
    if (!paciente) {
      return {
        ok: false,
        output: null,
        error: "Este chat no tiene una cita de recordatorio para reagendar: pídele el RUT al paciente (y nombre y apellido si es nuevo).",
      };
    }
  } else if (!rut) {
    return {
      ok: false,
      output: null,
      error: "El RUT no es válido (el dígito verificador no cuadra). Pídele al paciente que lo revise.",
    };
  }

  // Solo se agenda en el Box: la sala antigua de Dentalink no se usa.
  if (salaExcluida(await nombreDeSala(env, args.id_sala))) {
    return {
      ok: false,
      output: null,
      error: "Esa hora es de una agenda que no se usa para agendar. Consulta disponibilidad de nuevo y ofrece otra hora.",
    };
  }
  try {
    let nuevo = false;
    if (!paciente && rut) paciente = await findPacienteByRut(env, rut);

    if (!paciente && rut) {
      if (!args.nombre?.trim() || !args.apellido_paterno?.trim()) {
        return { ok: false, output: null, error: "Es paciente nuevo: faltan su nombre y apellido paterno. Pídeselos." };
      }
      const email = args.email?.trim();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return {
          ok: false,
          output: null,
          error: "Es paciente nuevo: falta su email para crear la ficha. Pídeselo y vuelve a llamar a esta herramienta.",
        };
      }
      const candidatos = celularCandidatos(args.celular?.trim() || (await contactPhone(ctx)) || "");
      if (candidatos.length === 0) {
        return {
          ok: false,
          output: null,
          error: "No tengo el celular del paciente para crear la ficha (este chat no lo trae). Pídeselo UNA sola vez, en el formato que él quiera: se normaliza solo.",
        };
      }
      // Dentalsoft rechaza con 400 el formato que no le gusta: se prueban las
      // variantes en orden, sin molestar al paciente.
      let created: { mensaje?: string; paciente?: number } | undefined;
      let ultimoError: unknown = null;
      for (const celular of candidatos) {
        try {
          created = await dsRequest<{ mensaje?: string; paciente?: number }>(env, "POST", "/paciente/nuevo", {
            body: {
              cedula: rut.dashed,
              tipo_cedula_texto: "RUT",
              nombre: args.nombre!.trim(),
              apellido_paterno: args.apellido_paterno!.trim(),
              ...(args.apellido_materno?.trim() ? { apellido_materno: args.apellido_materno.trim() } : {}),
              email,
              celular,
            },
          });
          ultimoError = null;
          break;
        } catch (err) {
          ultimoError = err;
          if (!(err instanceof DentalsoftError) || err.status !== 400) throw err;
        }
      }
      if (ultimoError) throw ultimoError;
      if (typeof created?.paciente !== "number") {
        return { ok: false, output: null, error: failMessage("crear la ficha", null) };
      }
      paciente = { id: created.paciente, cedula: rut.dashed, nombre: args.nombre };
      nuevo = true;
    }

    if (!paciente) {
      return { ok: false, output: null, error: "No encontré la ficha del paciente. Pídele su RUT." };
    }

    const [idSucursal, bloques] = await Promise.all([
      getSucursalId(env),
      minutesToBlocks(env, args.duracion_minutos ?? 30),
    ]);

    // Nunca dos horas el mismo día para el mismo paciente: si el modelo vuelve
    // a agendar (p. ej. tras un "ok, nos vemos"), no se duplica la reserva.
    if (!nuevo) {
      const existente = await citaDelDia(env, args.fecha, idSucursal, paciente.id, reagenda?.cita_id);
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

    // Reagendar: la cita del recordatorio se cancela una vez creada la nueva.
    let anteriorCancelada: boolean | null = null;
    if (reagenda) {
      try {
        await dsRequest(env, "PUT", "/agenda/cita/cambia_estado", {
          body: { id: reagenda.cita_id, estado: "cancelar" },
        });
        anteriorCancelada = true;
      } catch {
        anteriorCancelada = false;
      }
    }

    return {
      ok: true,
      output: {
        id_cita: cita?.id_cita ?? null,
        fecha: args.fecha,
        inicio: args.inicio,
        paciente_nuevo: nuevo,
        mensaje: cita?.mensaje ?? "Cita creada",
        ...(reagenda
          ? { cita_anterior: { fecha: reagenda.fecha, inicio: reagenda.inicio, cancelada: anteriorCancelada } }
          : {}),
        nota: reagenda
          ? anteriorCancelada
            ? `Hora reagendada: la nueva quedó en Dentalsoft y la anterior (${reagenda.fecha} ${reagenda.inicio}) quedó cancelada. No llames a dentalsoft_gestionar_cita. Confírmale la nueva hora y el margen de 15 minutos.`
            : `La nueva hora quedó agendada, pero no pude cancelar la anterior (${reagenda.fecha} ${reagenda.inicio}): cancélala con dentalsoft_gestionar_cita accion "cancelar" sin rut. Luego confírmale la nueva hora.`
          : "La hora quedó agendada en Dentalsoft. Confírmasela al paciente con fecha y hora, y envía el mensaje de los 15 minutos de tolerancia.",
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
  excluirCitaId?: number,
): Promise<string | null> {
  try {
    const citas = await dsRequest<DsCitaDia[]>(env, "GET", `/agenda/dia_sucursal/${fecha}/${idSucursal}`);
    const mia = (Array.isArray(citas) ? citas : []).find(
      (c) =>
        (c as { id_paciente?: number }).id_paciente === idPaciente &&
        c.id !== excluirCitaId &&
        citaActiva(c),
    );
    return mia ? String(mia.inicio).slice(0, 5) : null;
  } catch {
    return null;
  }
}

export const dentalsoftBookTool: Tool<Args> = {
  name: "dentalsoft_agendar",
  description:
    "Agenda una hora en Dentalsoft para el paciente (busca su ficha por RUT o la crea si es nuevo). Úsala solo cuando el paciente eligió una de las horas que entregó dentalsoft_disponibilidad. Necesita el RUT (y nombre y apellido si es nuevo), SALVO al reagendar la cita del recordatorio de este chat: ahí llámala SIN rut y ella misma cancela la hora anterior.",
  sensitivity: "write",
  timeoutMs: 30_000,
  schema,
  enabledFor: () => true,
  run,
};
