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
 * Inside the blocks the agent is not silenced for good: a patient the team
 * has not answered after `team_wait_minutes` (default 60) gets the agent's
 * reply anyway (see `evaluateSchedule`). 0 turns that off.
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
  /**
   * Minutes inside the blocks a patient may wait for the team before the agent
   * answers anyway. Default 60; 0 disables it.
   */
  team_wait_minutes?: number;
}

export const DEFAULT_RETURN_AFTER_MINUTES = 30;
export const DEFAULT_TEAM_WAIT_MINUTES = 60;

/** Minutes a patient waits for the team in office hours (0 = never answer). */
export function teamWaitMinutes(schedule: Pick<AiSchedule, "team_wait_minutes">): number {
  const m = schedule.team_wait_minutes;
  return typeof m === "number" && Number.isFinite(m) && m >= 0
    ? m
    : DEFAULT_TEAM_WAIT_MINUTES;
}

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
  return minutesLeftInBlock(schedule, timezone, now) !== null;
}

/**
 * Minutes until the team block that contains `now` ends, or null when `now`
 * is not inside a block (holiday, disabled schedule, outside the hours).
 */
export function minutesLeftInBlock(
  schedule: AiSchedule,
  timezone: string,
  now: Date = new Date(),
): number | null {
  if (!schedule.enabled || !Array.isArray(schedule.blocks)) return null;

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
    return null;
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
      return to - nowMinutes;
    }
  }

  return null;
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

export interface ScheduleVerdict {
  abstain: boolean;
  /**
   * When abstaining in office hours: the moment the chat should be looked at
   * again (the patient's wait for the team runs out, or the block ends).
   */
  retryAt?: Date;
}

/**
 * The moment the team's wait runs out for a patient who has been waiting
 * since `waitingSince`, capped at the end of the current block (after it the
 * agent answers anyway).
 */
export function waitDeadline(
  waitingSince: string,
  minutes: number,
  minutesLeft: number,
  now: Date = new Date(),
): Date {
  const byWait = Date.parse(waitingSince) + minutes * 60_000;
  const byBlock = now.getTime() + minutesLeft * 60_000;
  return new Date(Math.min(byWait, byBlock));
}

/**
 * Since when the patient has been waiting for an answer: the oldest inbound
 * message after the last reply (from the team or the agent), or null when
 * nothing is waiting. Internal notes and the WhatsApp Business away message do
 * not count as a reply; a reaction is not a question.
 */
export async function waitingSince(
  workspaceId: string,
  conversationId: string,
): Promise<string | null> {
  const supabase = svc();
  const { data: outs, error: outError } = await supabase
    .from("messages")
    .select("created_at, meta")
    .eq("workspace_id", workspaceId)
    .eq("conversation_id", conversationId)
    .eq("direction", "out")
    .order("created_at", { ascending: false })
    .limit(10);
  if (outError) throw new Error(`[schedule-guard] last reply: ${outError.message}`);
  const lastReply = ((outs ?? []) as Array<{
    created_at?: string;
    meta?: { internal?: unknown; auto_reply?: unknown } | null;
  }>).find((r) => r.meta?.internal !== true && r.meta?.auto_reply !== true);

  let q = supabase
    .from("messages")
    .select("created_at, meta")
    .eq("workspace_id", workspaceId)
    .eq("conversation_id", conversationId)
    .eq("direction", "in")
    .order("created_at", { ascending: true })
    .limit(10);
  if (lastReply?.created_at) q = q.gt("created_at", lastReply.created_at);
  const { data: ins, error: inError } = await q;
  if (inError) throw new Error(`[schedule-guard] waiting message: ${inError.message}`);
  const first = ((ins ?? []) as Array<{
    created_at?: string;
    meta?: { no_reply?: unknown } | null;
  }>).find((r) => r.meta?.no_reply !== true);
  return first?.created_at ?? null;
}

/**
 * Should the AI abstain because a human is on duty right now? In office hours
 * it abstains only while the patient has waited less than `team_wait_minutes`
 * for the team; after that the agent answers (and, until then, `retryAt` says
 * when to look again).
 */
export async function evaluateSchedule(
  workspaceId: string,
  contactId?: string,
  conversationId?: string,
  now: Date = new Date(),
): Promise<ScheduleVerdict> {
  const { schedule, timezone } = await loadAiSchedule(workspaceId);
  if (!schedule) return { abstain: false };
  const minutesLeft = minutesLeftInBlock(schedule, timezone, now);
  if (minutesLeft === null) return { abstain: false };
  if (contactId && (schedule.bypass_phones?.length ?? 0) > 0) {
    const { data } = await svc()
      .from("contacts")
      .select("phone")
      .eq("id", contactId)
      .eq("workspace_id", workspaceId)
      .maybeSingle();
    if (isBypassPhone(schedule, (data as { phone?: string } | null)?.phone)) {
      return { abstain: false };
    }
  }

  const minutes = teamWaitMinutes(schedule);
  if (minutes > 0 && conversationId) {
    const since = await waitingSince(workspaceId, conversationId);
    if (since) {
      const deadline = waitDeadline(since, minutes, minutesLeft, now);
      if (deadline.getTime() <= now.getTime()) return { abstain: false };
      return { abstain: true, retryAt: deadline };
    }
  }
  return { abstain: true };
}

/** Quick check: should the AI abstain because a human is on duty right now? */
export async function shouldAbstainForSchedule(
  workspaceId: string,
  contactId?: string,
  conversationId?: string,
): Promise<boolean> {
  return (await evaluateSchedule(workspaceId, contactId, conversationId)).abstain;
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
