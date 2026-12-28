// Aviso al equipo por correo cuando Betty transfiere una conversación.
//
// Usa la API REST de Resend (sin dependencias nuevas). Configuración, todo por
// variables de entorno:
//   RESEND_API_KEY        clave de Resend. Sin ella no se envía nada.
//   HANDOFF_NOTIFY_EMAIL  destinatario(s), separados por coma.
//   HANDOFF_NOTIFY_FROM   remitente; por defecto onboarding@resend.dev, que
//                         Resend solo deja enviar al correo de la propia cuenta.
//
// Regla: un aviso que falla nunca debe romper ni revertir la transferencia.
// Esta función no lanza: devuelve el resultado para que quien llama lo registre.

export interface TeamEmail {
  subject: string;
  text: string;
}

export type TeamEmailResult =
  | { sent: true }
  | { sent: false; reason: "not_configured" | "failed"; detail?: string };

const DEFAULT_FROM = "Betty <onboarding@resend.dev>";

export async function sendTeamEmail(email: TeamEmail): Promise<TeamEmailResult> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const to = (process.env.HANDOFF_NOTIFY_EMAIL ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!apiKey || to.length === 0) {
    return { sent: false, reason: "not_configured" };
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: process.env.HANDOFF_NOTIFY_FROM?.trim() || DEFAULT_FROM,
        to,
        subject: email.subject,
        text: email.text,
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { sent: false, reason: "failed", detail: `HTTP ${res.status} ${body.slice(0, 200)}` };
    }
    return { sent: true };
  } catch (err) {
    return {
      sent: false,
      reason: "failed",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
