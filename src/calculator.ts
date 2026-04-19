/**
 * Fragility calculator — turns reliability smells into a concrete
 * "how many failures will hit your users this month" number.
 */

import type { DiscoveredCall, Smell } from "./scanner.js";

export type Severity = "critical" | "risky" | "okay";

export interface FragilityReport {
  url: string;
  method: string;
  file: string;
  line: number;
  snippet: string;
  /** 0 = fully protected, 100 = completely naked */
  score: number;
  severity: Severity;
  smells: Smell[];
  protections: DiscoveredCall["protections"];
  /** User-visible failures per month at given call volume + uptime */
  projectedFailsPerMonth: number;
}

export interface FlakeSummary {
  reports: FragilityReport[];
  totalCalls: number;
  critical: number;
  risky: number;
  okay: number;
  avgScore: number;
  /** Total user-visible failures per month, summed across all calls */
  totalFailsPerMonth: number;
  /** Assumed upstream API uptime (e.g. 0.995) */
  assumedUptime: number;
  /** Assumed calls per day (per endpoint) */
  callsPerDay: number;
  /** Which smell is most common */
  topSmell: { smell: Smell; count: number } | null;
}

/**
 * Each protection a call is missing adds to fragility. Weights sum to 100
 * so a call with zero protection scores exactly 100.
 */
const SMELL_WEIGHTS: Record<Smell, number> = {
  "no-try-catch": 30,       // missing this means errors crash the process
  "no-retry": 25,           // retries absorb most transient failures
  "no-timeout": 20,         // hung requests are user-visible degradation
  "no-fallback": 15,        // graceful degradation vs broken UX
  "no-circuit-breaker": 10, // last defense against cascading failure
};

export function scoreCall(call: DiscoveredCall): number {
  let score = 0;
  for (const smell of call.smells) {
    score += SMELL_WEIGHTS[smell];
  }
  return score;
}

function severityFor(score: number): Severity {
  if (score >= 70) return "critical";
  if (score >= 40) return "risky";
  return "okay";
}

/**
 * Projected user-visible failures per month for a single call site.
 *
 * Model:
 *   base_fails = callsPerDay * 30 * (1 - uptime)
 *   user_fails = base_fails * (fragility / 100)
 *
 * With zero protection, every upstream blip reaches the user. With full
 * protection, retries + fallbacks absorb virtually all of them. Uptime of
 * 0.995 (industry average for 3rd-party APIs) means 3.6 hrs of outage/month.
 */
export function projectFails(score: number, callsPerDay: number, uptime: number): number {
  const monthlyCalls = callsPerDay * 30;
  const baseFails = monthlyCalls * (1 - uptime);
  return Math.round(baseFails * (score / 100));
}

export function analyze(
  calls: DiscoveredCall[],
  callsPerDay: number,
  uptime: number,
): FragilityReport[] {
  return calls.map((call) => {
    const score = scoreCall(call);
    return {
      url: call.url,
      method: call.method,
      file: call.file,
      line: call.line,
      snippet: call.snippet,
      score,
      severity: severityFor(score),
      smells: call.smells,
      protections: call.protections,
      projectedFailsPerMonth: projectFails(score, callsPerDay, uptime),
    };
  });
}

export function buildSummary(
  reports: FragilityReport[],
  callsPerDay: number,
  uptime: number,
): FlakeSummary {
  const critical = reports.filter((r) => r.severity === "critical").length;
  const risky = reports.filter((r) => r.severity === "risky").length;
  const okay = reports.filter((r) => r.severity === "okay").length;

  const avgScore = reports.length > 0
    ? Math.round(reports.reduce((sum, r) => sum + r.score, 0) / reports.length)
    : 0;

  const totalFails = reports.reduce((sum, r) => sum + r.projectedFailsPerMonth, 0);

  // Most common smell
  const smellCounts = new Map<Smell, number>();
  for (const r of reports) {
    for (const s of r.smells) {
      smellCounts.set(s, (smellCounts.get(s) ?? 0) + 1);
    }
  }
  let topSmell: { smell: Smell; count: number } | null = null;
  for (const [smell, count] of smellCounts.entries()) {
    if (!topSmell || count > topSmell.count) topSmell = { smell, count };
  }

  return {
    reports: reports.sort((a, b) => b.score - a.score),
    totalCalls: reports.length,
    critical,
    risky,
    okay,
    avgScore,
    totalFailsPerMonth: totalFails,
    assumedUptime: uptime,
    callsPerDay,
    topSmell,
  };
}
