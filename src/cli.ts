#!/usr/bin/env node

/**
 * flake-tax — Scan your codebase for fragile API calls and find out
 * how many failures you're shipping to production.
 *
 * Usage:
 *   npx flake-tax ./src
 *   npx flake-tax .                       # scan current directory
 *   npx flake-tax ./src --calls 5000      # 5000 calls/day per endpoint
 *   npx flake-tax ./src --uptime 0.99     # assume 99% upstream uptime
 *   npx flake-tax ./src --json            # output as JSON
 */

import { resolve } from "path";
import { scanCodebase } from "./scanner.js";
import { analyze, buildSummary } from "./calculator.js";
import { printBanner, printScanning, printSummary, printNoCalls } from "./output.js";

interface Args {
  dir: string;
  callsPerDay: number;
  uptime: number;
  json: boolean;
  help: boolean;
}

function parseArgs(args: string[]): Args {
  let dir = ".";
  let callsPerDay = 1000;
  let uptime = 0.995;
  let json = false;
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if ((arg === "--calls" || arg === "-c") && args[i + 1]) {
      callsPerDay = parseInt(args[++i], 10);
    } else if ((arg === "--uptime" || arg === "-u") && args[i + 1]) {
      uptime = parseFloat(args[++i]);
    } else if (!arg.startsWith("-")) {
      dir = arg;
    }
  }

  return { dir: resolve(dir), callsPerDay, uptime, json, help };
}

function printHelp(): void {
  console.log(`
  Usage: flake-tax [directory] [options]

  Scan your codebase for fragile API calls and find out how many
  failures are reaching your users every month.

  Options:
    --calls, -c <n>     Estimated calls per day per endpoint (default: 1000)
    --uptime, -u <f>    Assumed upstream API uptime (default: 0.995)
                        0.999 = gold tier, 0.995 = average, 0.99 = flaky
    --json              Output as JSON instead of pretty terminal output
    --help, -h          Show this help

  Examples:
    npx flake-tax ./src
    npx flake-tax . --calls 5000
    npx flake-tax ./api --uptime 0.99
    npx flake-tax . --json > report.json
`);
}

async function main(): Promise<void> {
  const { dir, callsPerDay, uptime, json, help } = parseArgs(process.argv.slice(2));

  if (help) {
    printHelp();
    process.exit(0);
  }

  if (uptime <= 0 || uptime > 1) {
    console.error("Error: --uptime must be between 0 and 1 (e.g. 0.995)");
    process.exit(1);
  }

  if (!json) printBanner();
  if (!json) printScanning(dir);

  const calls = await scanCodebase(dir);

  if (calls.length === 0) {
    if (json) {
      console.log(JSON.stringify({ error: "No API calls found", calls: 0 }));
    } else {
      printNoCalls();
    }
    process.exit(0);
  }

  const reports = analyze(calls, callsPerDay, uptime);
  const summary = buildSummary(reports, callsPerDay, uptime);

  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    printSummary(summary);
  }
}

main().catch((err) => {
  console.error("Error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
