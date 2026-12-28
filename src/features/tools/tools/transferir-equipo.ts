import { z } from "zod";
import { createClient as createSbClient } from "@supabase/supabase-js";
import type { Tool, ToolContext, ToolResult } from "../core/tool";
import { applyTransition } from "@/features/inbox/services/decision-engine";
import { sendTeamEmail } from "@/features/inbox/services/team-notifier";

// Betty no puede agendar especialidades ni podología: las coordina el equipo.
// Esta herramienta es la forma real de "transferir al equipo":
//   1. deja una nota interna (el paciente no la ve) con nombre, motivo y días,
//   2. pasa el chat a "Handoff pendiente" (la IA deja de contestar ahí),
//   3. avisa al equipo por correo.
// Un fallo del correo no revierte la transferencia: queda en `events`.

const schema = z.object({
  nombre: z.string().trim().min(1).max(120).describe("Nombre completo del paciente."),
  motivo: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .describe("Especialidad o motivo (por ejemplo: podología, uña encarnada; ortodoncia; implantes)."),
  dias_horario: z
    .string()
    .trim()
    .max(300)
    .optional()
    .describe("Qué días u horarios le acomodan al paciente, en sus palabras."),
});

type Args = z.infer<typeof schema>;

function svc() {
  return createSbClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
}

async function logEvent(
  ctx: ToolContext,
  type: string,
  level: "info" | "warn",
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await svc().from("events").insert({
      workspace_id: ctx.workspaceId,
      conversation_id: ctx.conversationId,
      type,
      level,
      payload,
    });
  } catch (err) {
    console.error("[transferir_al_equipo] no se pudo registrar el evento:", err);
  }
}

async function run(args: Args, ctx: ToolContext): Promise<ToolResult> {
  const supabase = svc();

  const { data: contact } = await supabase
    .from("contacts")
    .select("name, phone")
    .eq("id", ctx.contactId)
    .eq("workspace_id", ctx.workspaceId)
    .maybeSingle();
  const telefono = (contact?.phone as string | null | undefined) ?? null;

  const lines = [
    "Transferido a una persona por Betty.",
    `Nombre: ${args.nombre}`,
    `Motivo: ${args.motivo}`,
    `Días y horarios que le acomodan: ${args.dias_horario || "no indicó"}`,
  ];
  if (telefono) lines.push(`Teléfono (WhatsApp): ${telefono}`);
  const note = lines.join("\n");

  // La nota va primero: aunque el cambio de estado falle, el equipo ve los datos.
  const { error: noteError } = await supabase.from("messages").insert({
    workspace_id: ctx.workspaceId,
    conversation_id: ctx.conversationId,
    direction: "out",
    type: "system",
    body: note,
    status: "sent",
    meta: { internal: true, reason: "agent_transfer" },
  });
  if (noteError) {
    console.error("[transferir_al_equipo] nota interna falló:", noteError.message);
  }

  // "agent_tool": la respuesta de Betty ya le avisa al paciente, así que el
  // acuse automático ("En un momento te atiende un asesor") no se manda.
  let estado: "handoff_pending" | "sin_cambio" = "handoff_pending";
  try {
    await applyTransition(ctx.conversationId, "handoff_pending", {
      trigger: "agent_tool",
      workspaceId: ctx.workspaceId,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith("Invalid transition:") || (err instanceof Error && err.name === "TransitionError")) {
      // Ya estaba en manos del equipo: la nota y el aviso igual sirven.
      estado = "sin_cambio";
    } else {
      return {
        ok: false,
        output: null,
        error: "No pude transferir la conversación. Avísale al paciente que el equipo lo contactará.",
        debug: message,
      };
    }
  }

  const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim();
  const email = await sendTeamEmail({
    subject: `Betty transfirió un chat: ${args.nombre} (${args.motivo})`,
    text: [
      note,
      "",
      appUrl
        ? `Abre la bandeja (pestaña Handoff): ${appUrl.replace(/\/$/, "")}/inbox`
        : "Revisa la bandeja de la plataforma, pestaña Handoff.",
    ].join("\n"),
  });

  if (email.sent) {
    await logEvent(ctx, "handoff_team_email_sent", "info", { estado });
  } else {
    await logEvent(
      ctx,
      email.reason === "not_configured" ? "handoff_team_email_skipped" : "handoff_team_email_failed",
      email.reason === "not_configured" ? "info" : "warn",
      { estado, detalle: email.reason === "failed" ? email.detail : undefined },
    );
  }

  return {
    ok: true,
    output: {
      estado,
      nota:
        "Transferido. Dile al paciente, en tus palabras, que el equipo coordinará y se comunicará con él para acordar la hora. No prometas día ni hora.",
    },
  };
}

export const transferirEquipoTool: Tool<Args> = {
  name: "transferir_al_equipo",
  description:
    "Transfiere la conversación al equipo de la clínica. Úsala cuando el paciente quiere una especialidad o podología y ya tienes su nombre completo, el motivo y los días u horarios que le acomodan (no la llames sin esos datos), o cuando el paciente necesita a una persona. Deja una nota para el equipo y lo avisa por correo. Después de usarla, despídete explicando que el equipo lo contactará.",
  sensitivity: "write",
  timeoutMs: 20_000,
  schema,
  enabledFor: () => true,
  run,
};
