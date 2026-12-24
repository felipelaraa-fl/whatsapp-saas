import assert from "node:assert/strict";
import { test } from "node:test";
import { isBypassPhone } from "./schedule-guard";

test("isBypassPhone matches the same mobile in different formats", () => {
  assert.equal(isBypassPhone({ bypass_phones: ["+56 9 1234 5678"] }, "56912345678"), true);
  assert.equal(isBypassPhone({ bypass_phones: ["912345678"] }, "+56912345678"), true);
});

test("isBypassPhone rejects other numbers, empty lists and missing phones", () => {
  assert.equal(isBypassPhone({ bypass_phones: ["+56912345678"] }, "+56987654321"), false);
  assert.equal(isBypassPhone({ bypass_phones: [] }, "+56912345678"), false);
  assert.equal(isBypassPhone({}, "+56912345678"), false);
  assert.equal(isBypassPhone({ bypass_phones: ["+56912345678"] }, null), false);
  assert.equal(isBypassPhone({ bypass_phones: ["123"] }, "123"), false);
});

// ── isWithinHumanHours / teamIsIdle ───────────────────────────────────────

import { isWithinHumanHours, teamIsIdle } from "./schedule-guard";

const OFFICE = {
  enabled: true,
  blocks: [
    { days: [1, 2, 3, 4, 5], from: "10:00", to: "13:30" },
    { days: [1, 2, 3, 4, 5], from: "15:00", to: "18:00" },
  ],
  holidays: ["2026-12-25"],
};
const TZ = "America/Santiago"; // UTC-3 in December

test("isWithinHumanHours: weekday office hours are the team's", () => {
  // Mon 21-dic 11:00 Santiago
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-21T14:00:00Z")), true);
  // Mon 21-dic 17:59 Santiago
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-21T20:59:00Z")), true);
});

test("isWithinHumanHours: nights, lunch and weekends are the agent's", () => {
  // Mon 21-dic 18:00 Santiago
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-21T21:00:00Z")), false);
  // Mon 21-dic 14:00 Santiago (lunch)
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-21T17:00:00Z")), false);
  // Mon 21-dic 00:30 Santiago
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-21T03:30:00Z")), false);
  // Sat 19-dic 11:00 Santiago
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-19T14:00:00Z")), false);
});

test("isWithinHumanHours: a holiday is the agent's all day", () => {
  // Fri 25-dic 11:00 Santiago
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-25T14:00:00Z")), false);
  // Thu 24-dic 11:00 Santiago is a normal day
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-24T14:00:00Z")), true);
});

test("isWithinHumanHours: a disabled schedule never blocks the agent", () => {
  assert.equal(
    isWithinHumanHours({ ...OFFICE, enabled: false }, TZ, new Date("2026-12-21T14:00:00Z")),
    false,
  );
});

test("teamIsIdle: no team message, or an old one, hands the chat back", () => {
  const now = new Date("2026-12-21T22:00:00Z");
  assert.equal(teamIsIdle(null, 30, now), true);
  assert.equal(teamIsIdle("2026-12-21T21:30:00Z", 30, now), true);
  assert.equal(teamIsIdle("2026-12-21T21:45:00Z", 30, now), false);
  assert.equal(teamIsIdle("not a date", 30, now), true);
});

// ── team wait (patient unanswered in office hours) ────────────────────────

import {
  minutesLeftInBlock,
  teamWaitMinutes,
  waitDeadline,
} from "./schedule-guard";

test("minutesLeftInBlock: minutes to the end of the block, null outside", () => {
  // Thu 24-dic 17:48 Santiago → 12 min to 18:00
  assert.equal(minutesLeftInBlock(OFFICE, TZ, new Date("2026-12-24T20:48:00Z")), 12);
  // Thu 24-dic 18:00 Santiago
  assert.equal(minutesLeftInBlock(OFFICE, TZ, new Date("2026-12-24T21:00:00Z")), null);
  // Fri 25-dic is a holiday
  assert.equal(minutesLeftInBlock(OFFICE, TZ, new Date("2026-12-25T14:00:00Z")), null);
});

test("teamWaitMinutes: 60 by default, 0 turns it off", () => {
  assert.equal(teamWaitMinutes({}), 60);
  assert.equal(teamWaitMinutes({ team_wait_minutes: 45 }), 45);
  assert.equal(teamWaitMinutes({ team_wait_minutes: 0 }), 0);
  assert.equal(teamWaitMinutes({ team_wait_minutes: -5 }), 60);
});

test("waitDeadline: the wait runs out one hour after the message, or at block end", () => {
  const now = new Date("2026-12-24T14:10:00Z"); // 11:10 Santiago, block ends 13:30
  assert.equal(
    waitDeadline("2026-12-24T14:00:00Z", 60, 140, now).toISOString(),
    "2026-12-24T15:00:00.000Z",
  );
  // Block ends first (17:48 message, 12 min left): answer at 18:00
  const late = new Date("2026-12-24T20:50:00Z");
  assert.equal(
    waitDeadline("2026-12-24T20:48:00Z", 60, 10, late).toISOString(),
    "2026-12-24T21:00:00.000Z",
  );
});
