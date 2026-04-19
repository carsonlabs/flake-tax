/**
 * Pretty terminal output with colors and formatting.
 */

import type { FlakeSummary, FragilityReport, Severity } from "./calculator.js";
import type { Smell } from "./scanner.js";

const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
  bgRed: "\x1b[41m",
  bgYellow: "\x1b[43m",
};

const SMELL_LABELS: Record<Smell, string> = {
  "no-timeout": "no timeout",
  "no-retry": "no retry",
  "no-try-catch": "no try/catch",
  "no-fallback": "no fallback",
  "no-circuit-breaker": "no circuit breaker",
};

function severityColor(sev: Severity): string {
  if (sev === "critical") return c.red;
  if (sev === "risky") return c.yellow;
  return c.green;
}

function scoreColor(score: number): string {
  if (score >= 70) return c.red;
  if (score >= 40) return c.yellow;
  return c.green;
}

function scoreBar(score: number, width = 20): string {
  const filled = Math.round((score / 100) * width);
  const empty = width - filled;
  const color = scoreColor(score);
  return `${color}${"█".repeat(filled)}${c.dim}${"░".repeat(empty)}${c.reset}`;
}

function truncate(str: string, max: number): string {
  if (str.length <= max) return str;
  return str.slice(0, max - 3) + "...";
}

export function printBanner(): void {
  console.log(`
${c.bold}${c.cyan}  ╔═══════════════════════════════════════╗
  ║          ${c.white}🪢 flake-tax${c.cyan}                   ║
  ║  ${c.dim}How many failures are you shipping${c.cyan}    ║
  ║  ${c.dim}to production every month?${c.cyan}             ║
  ╚═══════════════════════════════════════╝${c.reset}
`);
}

export function printScanning(dir: string): void {
  console.log(`${c.dim}Scanning${c.reset} ${c.bold}${dir}${c.reset} ${c.dim}for fragile API calls...${c.reset}\n`);
}

export function printNoCalls(): void {
  console.log(`${c.yellow}  No API calls found in this directory.${c.reset}`);
  console.log(`${c.dim}  flake-tax looks for fetch(), axios, requests, and httpx calls${c.reset}`);
  console.log(`${c.dim}  in .ts, .tsx, .js, .jsx, .mjs, .mts, and .py files.${c.reset}\n`);
}

function printProtectionRow(label: string, has: boolean): string {
  return has
    ? `${c.green}✓${c.reset} ${c.dim}${label}${c.reset}`
    : `${c.red}✗${c.reset} ${c.red}${label}${c.reset}`;
}

export function printReport(report: FragilityReport): void {
  const urlStr = truncate(report.url, 55);
  const bar = scoreBar(report.score);

  const sevBadge = report.severity === "critical"
    ? `${c.bgRed}${c.white}${c.bold} CRITICAL ${c.reset}`
    : report.severity === "risky"
    ? `${c.bgYellow}${c.bold} RISKY    ${c.reset}`
    : `${c.green}${c.bold} OKAY     ${c.reset}`;

  console.log(`  ${sevBadge} ${c.bold}${report.method}${c.reset} ${urlStr}`);
  console.log(`  ${c.dim}${report.file}:${report.line}${c.reset}`);
  console.log(
    `  ${bar} ${scoreColor(report.score)}${c.bold}${report.score}/100 fragility${c.reset}  ${c.dim}│${c.reset}  ${c.red}${report.projectedFailsPerMonth}${c.reset} ${c.dim}user-visible fails/month${c.reset}`,
  );

  const protections = [
    printProtectionRow("timeout", report.protections.timeout),
    printProtectionRow("retry", report.protections.retry),
    printProtectionRow("try/catch", report.protections.tryCatch),
    printProtectionRow("fallback", report.protections.fallback),
    printProtectionRow("circuit breaker", report.protections.circuitBreaker),
  ];
  console.log(`  ${protections.join("  ")}`);
  console.log();
}

export function printSummary(summary: FlakeSummary): void {
  const uptimePct = (summary.assumedUptime * 100).toFixed(1);

  console.log(`${c.bold}${"═".repeat(65)}${c.reset}`);
  console.log(`${c.bold}  FLAKE TAX REPORT${c.reset}`);
  console.log(`${c.bold}${"═".repeat(65)}${c.reset}\n`);

  console.log(`  ${c.dim}API calls scanned:${c.reset}  ${c.bold}${summary.totalCalls}${c.reset}`);
  console.log(`  ${c.dim}Avg fragility:${c.reset}      ${scoreColor(summary.avgScore)}${c.bold}${summary.avgScore}/100${c.reset}`);
  console.log(
    `  ${c.dim}Severity:${c.reset}           ${c.red}${c.bold}${summary.critical}${c.reset}${c.red} critical${c.reset}  ${c.yellow}${c.bold}${summary.risky}${c.reset}${c.yellow} risky${c.reset}  ${c.green}${c.bold}${summary.okay}${c.reset}${c.green} okay${c.reset}`,
  );
  console.log();

  console.log(`${c.bold}  Per-Call Breakdown${c.reset}`);
  console.log(`  ${c.dim}${"─".repeat(60)}${c.reset}`);

  for (const report of summary.reports) {
    printReport(report);
  }

  console.log(`${c.bold}  Projected Failures${c.reset} ${c.dim}(at ${uptimePct}% API uptime, ${summary.callsPerDay} calls/day per endpoint)${c.reset}`);
  console.log(`  ${c.dim}${"─".repeat(60)}${c.reset}`);
  console.log(
    `  ${c.red}${c.bold}${summary.totalFailsPerMonth.toLocaleString()}${c.reset} ${c.red}user-visible failures per month${c.reset}`,
  );
  console.log(
    `  ${c.dim}= ${Math.round(summary.totalFailsPerMonth / 30).toLocaleString()}/day, ${Math.round(summary.totalFailsPerMonth / 30 / 24).toLocaleString()}/hour${c.reset}`,
  );
  console.log();

  if (summary.topSmell) {
    console.log(
      `  ${c.bgRed}${c.white}${c.bold} MOST COMMON ${c.reset} ${c.bold}${SMELL_LABELS[summary.topSmell.smell]}${c.reset} ${c.dim}(${summary.topSmell.count}/${summary.totalCalls} calls)${c.reset}`,
    );
    console.log();
  }

  if (summary.reports.length > 0 && summary.reports[0].severity === "critical") {
    const worst = summary.reports[0];
    console.log(`  ${c.bgRed}${c.white}${c.bold} WORST OFFENDER ${c.reset} ${c.bold}${worst.method} ${truncate(worst.url, 40)}${c.reset}`);
    console.log(
      `  ${c.red}${worst.score}/100 — projected ${worst.projectedFailsPerMonth} user-visible failures/month${c.reset}`,
    );
    console.log();
  }

  console.log(`  ${c.dim}${"─".repeat(60)}${c.reset}`);
  console.log(`  ${c.cyan}${c.bold}Fix it:${c.reset} ${c.cyan}selfheal.dev${c.reset}`);
  console.log(`  ${c.dim}SelfHeal wraps your API calls with retries, timeouts, circuit${c.reset}`);
  console.log(`  ${c.dim}breakers, and fallbacks — via a single proxy endpoint.${c.reset}`);
  console.log(`  ${c.dim}x402 pay-per-heal: only charged when it saves a request.${c.reset}`);
  console.log();
}
