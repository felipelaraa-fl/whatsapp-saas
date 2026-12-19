/**
 * Schedule guard — checks whether the AI agent should stay quiet because
 * a human is available (within configured business hours).
 *
 * The workspace stores `ai_schedule` in business_info.structured:
 *   {
 *     enabled: true,
 *     blocks: [
 *       { days: [1,2,3,4,5], from: "10:00", to: "13:30" },
 *       { days: [1,2,3,4,5], from: "15:00", to: "18:00" }
 *     ]
 *   }
 *
 * `days` uses JS getDay() convention: 0=Sun, 1=Mon … 6=Sat.
 * `from`/`to` are "HH:MM" in the workspace's timezone.
 *
 * When `enabled` is true and the current time falls inside any block,
 * the agent abstains so the human can respond instead.
 *
 * `holidays` ("YYYY-MM-DD", workspace timezone) are days with no human on
 * duty: the agent answers all day.
 *
 * Outside the blocks, a conversation a person took over (`human_active`)
 * goes back to the agent once nobody from the team has written in it for
 * `return_after_minutes` (default 30). Without that, one reply from the team
 * during office hours would silence the agent in that chat for good.
 */

import { createClient as createSbClient } from "@supabase/supabase-js";

function svc() {
  return createSbClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
}

export interface ScheduleBlock {
  days: number[];
  from: string; // "HH:MM"
  to: string;   // "HH:MM"
}

export interface AiSchedule {
  enabled: boolean;
  blocks: ScheduleBlock[];
  /**
   * Phones (any format) the agent answers even inside the blocks: lets a
   * tester talk to the agent while it stays silent for everyone else.
   */
  bypass_phones?: string[];
  /** Days ("YYYY-MM-DD") with no human on duty. */
  holidays?: string[];
  /** Minutes of team silence before an after-hours chat returns to the agent. */
  return_after_minutes?: number;
}

export const DEFAULT_RETURN_AFTER_MINUTES = 30;

/** Last 8 digits: enough to match a Chilean mobile in any format. */
function phoneKey(phone: string): string {
  return phone.replace(/\D/g, "").slice(-8);
}

/** True when `phone` is on the schedule's bypass list. */
export function isBypassPhone(
  schedule: Pick<AiSchedule, "bypass_phones">,
  phone: string | null | undefined,
): boolean {
  const list = Array.isArray(schedule.bypass_phones) ? schedule.bypass_phones : [];
  if (!phone || list.length === 0) return false;
  const key = phoneKey(phone);
  if (key.length < 8) return false;
  return list.some((p) => typeof p === "string" && phoneKey(p) === key);
}

/** Parse "HH:MM" into total minutes since midnight. */
function parseHHMM(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/**
 * Returns true when the current time (in the given timezone) falls
 * inside one of the schedule blocks — meaning a human is on duty
 * and the AI should NOT respond.
 */
export function isWithinHumanHours(
  schedule: AiSchedule,
  timezone: string,
  now: Date = new Date(),
): boolean {
  if (!schedule.enabled || !Array.isArray(schedule.blocks)) return false;

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
    weekday: "short",
  });

  const parts = formatter.formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const hourStr = part("hour") || "0";
  const minuteStr = part("minute") || "0";
  const weekdayStr = part("weekday");

  const today = `${part("year")}-${part("month")}-${part("day")}`;
  if (Array.isArray(schedule.holidays) && schedule.holidays.includes(today)) {
    return false;
  }

  // Intl may render midnight as "24" with hour12:false.
  const nowMinutes = (parseInt(hourStr, 10) % 24) * 60 + parseInt(minuteStr, 10);

  // Map short weekday to JS getDay() number
  const dayMap: Record<string, number> = {
    Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
  };
  const currentDay = dayMap[weekdayStr] ?? now.getDay();

  for (const block of schedule.blocks) {
    if (!block.days.includes(currentDay)) continue;
    const from = parseHHMM(block.from);
    const to = parseHHMM(block.to);
    if (nowMinutes >= from && nowMinutes < to) {
      return true;
    }
  }

  return false;
}

/**
 * Loads the workspace's AI schedule config from business_info.
 * Returns null when no schedule is configured.
 */
export async function loadAiSchedule(
  workspaceId: string,
): Promise<{ schedule: AiSchedule | null; timezone: string }> {
  const supabase = svc();

  const { data, error } = await supabase
    .from("business_info")
    .select("structured")
    .eq("workspace_id", workspaceId)
    .maybeSingle();

  if (error || !data?.structured) {
    return { schedule: null, timezone: "America/Santiago" };
  }

  const s = data.structured as Record<string, unknown>;
  const timezone = (s.timezone as string) || "America/Santiago";
  const aiSchedule = s.ai_schedule as AiSchedule | undefined;

  if (!aiSchedule?.enabled) {
    return { schedule: null, timezone };
  }

  return { schedule: aiSchedule, timezone };
}

/**
 * Quick check: should the AI abstain because a human is on duty right now?
 */
export async function shouldAbstainForSchedule(
  workspaceId: string,
  contactId?: string,
): Promise<boolean> {
  const { schedule, timezone } = await loadAiSchedule(workspaceId);
  if (!schedule) return false;
  if (!isWithinHumanHours(schedule, timezone)) return false;
  if (contactId && (schedule.bypass_phones?.length ?? 0) > 0) {
    const { data } = await svc()
      .from("contacts")
      .select("phone")
      .eq("id", contactId)
      .eq("workspace_id", workspaceId)
      .maybeSingle();
    if (isBypassPhone(schedule, (data as { phone?: string } | null)?.phone)) {
      return false;
    }
  }
  return true;
}

/**
 * True when `lastHumanAt` (the team's last message in the chat, or null if
 * there is none) is at least `minutes` before `now`.
 */
export function teamIsIdle(
  lastHumanAt: string | null,
  minutes: number,
  now: Date = new Date(),
): boolean {
  if (!lastHumanAt) return true;
  const t = Date.parse(lastHumanAt);
  if (Number.isNaN(t)) return true;
  return now.getTime() - t >= minutes * 60_000;
}

/**
 * Should a `human_active` conversation go back to the agent now? Only when a
 * schedule is on, we are outside its blocks, and the team has been silent in
 * the chat for `return_after_minutes`. A team message is one sent from the
 * inbox (sender_user_id) or from the WhatsApp Business app (origin
 * business_app), except the app's own away message.
 */
export async function shouldReturnToAgentAfterHours(
  workspaceId: string,
  conversationId: string,
): Promise<boolean> {
  const { schedule, timezone } = await loadAiSchedule(workspaceId);
  if (!schedule) return false;
  if (isWithinHumanHours(schedule, timezone)) return false;

  const minutes =
    typeof schedule.return_after_minutes === "number" &&
    schedule.return_after_minutes >= 0
      ? schedule.return_after_minutes
      : DEFAULT_RETURN_AFTER_MINUTES;

  const { data, error } = await svc()
    .from("messages")
    .select("created_at, meta")
    .eq("workspace_id", workspaceId)
    .eq("conversation_id", conversationId)
    .eq("direction", "out")
    .or("sender_user_id.not.is.null,meta->>origin.eq.business_app")
    .order("created_at", { ascending: false })
    .limit(10);

  if (error) throw new Error(`[schedule-guard] last team message: ${error.message}`);
  // Filtered here, not in the query: a SQL "<> true" would also drop the
  // rows where auto_reply is missing, which are the ones that count.
  const rows = (data ?? []) as Array<{
    created_at?: string;
    meta?: { auto_reply?: unknown } | null;
  }>;
  const last = rows.find((r) => r.meta?.auto_reply !== true);
  return teamIsIdle(last?.created_at ?? null, minutes);
}
