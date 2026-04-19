/**
 * Codebase scanner — finds API calls (fetch, axios, requests, httpx) in source
 * files and inspects the surrounding code for reliability smells.
 */

import { readFileSync } from "fs";
import { glob } from "glob";
import { resolve } from "path";

export type Smell =
  | "no-timeout"
  | "no-retry"
  | "no-try-catch"
  | "no-fallback"
  | "no-circuit-breaker";

export interface DiscoveredCall {
  /** The URL or URL pattern found */
  url: string;
  /** HTTP method */
  method: string;
  /** File where the call was found */
  file: string;
  /** Line number of the call */
  line: number;
  /** The raw line that matched */
  snippet: string;
  /** Reliability smells detected */
  smells: Smell[];
  /** Which protections were found (for display) */
  protections: {
    timeout: boolean;
    retry: boolean;
    tryCatch: boolean;
    fallback: boolean;
    circuitBreaker: boolean;
  };
}

// Patterns to match API calls across JS/TS/Python
const URL_PATTERNS: RegExp[] = [
  /fetch\(\s*["'`](https?:\/\/[^"'`\s]+)["'`]/g,
  /axios\.(get|post|put|patch|delete|request)\(\s*["'`](https?:\/\/[^"'`\s]+)["'`]/g,
  /axios\(\s*\{\s*[^}]*url:\s*["'`](https?:\/\/[^"'`\s]+)["'`]/g,
  /requests\.(get|post|put|patch|delete)\(\s*["'`](https?:\/\/[^"'`\s]+)["'`]/g,
  /httpx\.(get|post|put|patch|delete)\(\s*["'`](https?:\/\/[^"'`\s]+)["'`]/g,
  /(?:urllib\.request\.urlopen|urlopen)\(\s*["'`](https?:\/\/[^"'`\s]+)["'`]/g,
];

// File-level signals (check imports / overall patterns once per file)
const RETRY_LIBRARY_IMPORTS: RegExp[] = [
  /from\s+["']p-retry["']/,
  /require\(["']p-retry["']\)/,
  /from\s+["']async-retry["']/,
  /require\(["']async-retry["']\)/,
  /import\s+axiosRetry/,
  /axios-retry/,
  /from\s+["']got["']/,  // got has retries by default
  /from\s+["']ky["']/,   // ky has retries by default
  /from\s+tenacity\s+import/,
  /import\s+tenacity/,
  /from\s+retrying\s+import/,
  /backoff\.(on_exception|on_predicate)/,
];

const CIRCUIT_BREAKER_IMPORTS: RegExp[] = [
  /from\s+["']opossum["']/,
  /require\(["']opossum["']/,
  /from\s+["']cockatiel["']/,
  /from\s+pybreaker/,
  /import\s+pybreaker/,
  /from\s+circuitbreaker/,
];

const IGNORE_DIRS = [
  "**/node_modules/**",
  "**/.git/**",
  "**/dist/**",
  "**/build/**",
  "**/__pycache__/**",
  "**/.venv/**",
  "**/venv/**",
  "**/.next/**",
  "**/coverage/**",
  "**/*.min.js",
  "**/*.map",
];

function extractMethod(line: string): string {
  const lower = line.toLowerCase();
  if (lower.includes(".post(") || /method:\s*["']post["']/i.test(line)) return "POST";
  if (lower.includes(".put(") || /method:\s*["']put["']/i.test(line)) return "PUT";
  if (lower.includes(".patch(") || /method:\s*["']patch["']/i.test(line)) return "PATCH";
  if (lower.includes(".delete(") || /method:\s*["']delete["']/i.test(line)) return "DELETE";
  return "GET";
}

function cleanUrl(url: string): string {
  return url.replace(/['"`,;\s)}\]]+$/, "");
}

function isTemplateUrl(url: string): boolean {
  return url.includes("${") || url.includes("<%");
}

/** Pull a tight window of lines around the call. */
function getWindow(lines: string[], lineIdx: number, before: number, after: number): string {
  const start = Math.max(0, lineIdx - before);
  const end = Math.min(lines.length, lineIdx + after + 1);
  return lines.slice(start, end).join("\n");
}

/**
 * Walk forward from the call line, collecting lines until we hit a boundary
 * that means we've left the enclosing function: blank line, a closing brace
 * at column 0, or a new `function`/`def`/`async` keyword at lower indent.
 */
function getScopedAfter(lines: string[], lineIdx: number, maxLines: number): string {
  const callIndent = lines[lineIdx].match(/^(\s*)/)?.[1].length ?? 0;
  const out: string[] = [];
  for (let i = lineIdx; i < Math.min(lines.length, lineIdx + maxLines); i++) {
    const line = lines[i];
    if (i > lineIdx) {
      // Stop at function/def boundary at same or lower indent than the call
      if (/^(async\s+)?function\s/.test(line) || /^def\s/.test(line)) break;
      const indent = line.match(/^(\s*)/)?.[1].length ?? 0;
      // Closing brace at the start of a dedented line = end of enclosing block
      if (line.trim() === "}" && indent < callIndent) break;
    }
    out.push(line);
  }
  return out.join("\n");
}

/**
 * Walk backward from the call, collecting lines until we hit the start of
 * the enclosing function (function/def/async keyword at lower indent).
 */
function getScopedBefore(lines: string[], lineIdx: number, maxLines: number): string {
  const callIndent = lines[lineIdx].match(/^(\s*)/)?.[1].length ?? 0;
  const out: string[] = [];
  for (let i = lineIdx; i >= Math.max(0, lineIdx - maxLines); i--) {
    const line = lines[i];
    out.unshift(line);
    if (i < lineIdx) {
      const indent = line.match(/^(\s*)/)?.[1].length ?? 0;
      if (
        (/^(async\s+)?function\s/.test(line) ||
          /^\s*(async\s+)?function\s/.test(line) ||
          /^def\s/.test(line) ||
          /^\s*def\s/.test(line)) &&
        indent < callIndent
      ) {
        break;
      }
    }
  }
  return out.join("\n");
}

/**
 * Check whether the call site is inside a try block. Scans backwards from
 * the call line, counting unbalanced braces. A `try {` that hasn't been
 * closed before the call means we're inside it.
 */
function isInsideTryBlock(lines: string[], lineIdx: number): boolean {
  let depth = 0;
  for (let i = lineIdx; i >= Math.max(0, lineIdx - 30); i--) {
    const line = lines[i];
    // Count closing braces (we moved past them) minus opens on the way up
    for (const ch of line) {
      if (ch === "}") depth++;
      else if (ch === "{") depth--;
    }
    // A `try {` where the brace isn't closed before the call site
    if (/\btry\s*\{/.test(line) && depth < 0) return true;
    // Python try: at lower indent
    if (/^\s*try\s*:/.test(line)) {
      const tryIndent = line.match(/^(\s*)/)?.[1].length ?? 0;
      const callIndent = lines[lineIdx].match(/^(\s*)/)?.[1].length ?? 0;
      if (tryIndent < callIndent) return true;
    }
  }
  return false;
}

function hasTimeout(callLine: string, tight: string): boolean {
  // Check the call line itself first (most common: inline option)
  if (/signal:\s*/.test(callLine)) return true;
  if (/\btimeout\s*[:=]\s*\d/.test(callLine)) return true;
  // Then a tight window — AbortController declared nearby for this call
  if (/AbortSignal\.timeout\s*\(/.test(tight)) return true;
  if (/new\s+AbortController[\s\S]{0,400}signal:/.test(tight)) return true;
  if (/\btimeout\s*=\s*\d/.test(tight)) return true;   // Python requests
  return false;
}

function hasRetry(callLine: string, tight: string, fileContent: string): boolean {
  // Clear inline signals
  if (/\b(pRetry|p_retry|retry|async_retry|asyncRetry)\s*\(/.test(tight)) return true;
  if (/@retry\b/.test(tight)) return true;
  if (/@backoff\.on_exception/.test(tight)) return true;
  // Retry loop directly wrapping this call
  if (/for\s*\(\s*(?:let|const|var)\s+\w+\s*=\s*0[^)]*(?:retries|attempts|MAX_RETRIES)/i.test(tight)) return true;
  if (/while\s*\([^)]*(?:retries|attempts)[^)]*\)/i.test(tight)) return true;
  // Axios with axios-retry attached (looser — file-level is fine here since it patches the client)
  if (/axios-retry/.test(fileContent) && /axios\./.test(callLine)) return true;
  // Clients that retry by default — got, ky
  if (/(from\s+["']got["']|require\(["']got["']\))/.test(fileContent) && /\bgot\(/.test(callLine)) return true;
  if (/(from\s+["']ky["']|require\(["']ky["']\))/.test(fileContent) && /\bky(\.|\()/.test(callLine)) return true;
  return false;
}

function hasTryCatch(lines: string[], lineIdx: number, after: string): boolean {
  if (isInsideTryBlock(lines, lineIdx)) return true;
  // Promise .catch chained directly
  if (/\.catch\(/.test(after)) return true;
  return false;
}

function hasFallback(after: string): boolean {
  // catch/except block returning a default value
  if (/catch\s*\([^)]*\)\s*\{\s*[\s\S]{0,100}?return\s+(?:null|undefined|\[|\{|""|''|``|0|false|true|\w+)/.test(after)) return true;
  // Promise .catch with a default value
  if (/\.catch\(\s*(?:\([^)]*\)|\w+)\s*=>\s*(?:\(?\s*\{|\[|null|undefined|0|false|true|["'`])/.test(after)) return true;
  // ?? or || default on the awaited expression
  if (/await\s+(?:fetch|axios|\w+)[^;]*\s*(?:\?\?|\|\|)\s*[\w\[\{"'`]/.test(after)) return true;
  // Python except returning a default
  if (/except[^:]*:\s*\n\s*return\s+(?:None|\[|\{|""|''|0|False|True|\w+)/.test(after)) return true;
  return false;
}

function hasCircuitBreaker(tight: string, fileContent: string): boolean {
  for (const re of CIRCUIT_BREAKER_IMPORTS) {
    if (re.test(fileContent)) return true;
  }
  return /\b(circuitBreaker|CircuitBreaker|opossum|pybreaker)\b/.test(tight);
}

export async function scanCodebase(dir: string): Promise<DiscoveredCall[]> {
  const absDir = resolve(dir);

  const files = await glob("**/*.{ts,tsx,js,jsx,mjs,mts,py}", {
    cwd: absDir,
    absolute: true,
    ignore: IGNORE_DIRS,
  });

  const calls: DiscoveredCall[] = [];

  for (const file of files) {
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }

    const lines = content.split("\n");

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      for (const pattern of URL_PATTERNS) {
        const regex = new RegExp(pattern.source, pattern.flags);
        let match;
        while ((match = regex.exec(line)) !== null) {
          const rawUrl = match[match.length - 1];
          if (!rawUrl) continue;
          const url = cleanUrl(rawUrl);

          if (isTemplateUrl(url)) continue;
          if (url.includes("localhost") || url.includes("127.0.0.1")) continue;
          if (url.includes("example.com") || url.includes("example.org")) continue;

          // Windows scoped to the enclosing function (stop at def/function boundary).
          const scopedAfter = getScopedAfter(lines, i, 30);
          const scopedBefore = getScopedBefore(lines, i, 20);
          const scopedFull = scopedBefore + "\n" + scopedAfter;

          const protections = {
            timeout: hasTimeout(line, scopedFull),
            retry: hasRetry(line, scopedBefore, content),
            tryCatch: hasTryCatch(lines, i, scopedAfter),
            fallback: hasFallback(scopedAfter),
            circuitBreaker: hasCircuitBreaker(scopedFull, content),
          };

          const smells: Smell[] = [];
          if (!protections.timeout) smells.push("no-timeout");
          if (!protections.retry) smells.push("no-retry");
          if (!protections.tryCatch) smells.push("no-try-catch");
          if (!protections.fallback) smells.push("no-fallback");
          if (!protections.circuitBreaker) smells.push("no-circuit-breaker");

          calls.push({
            url,
            method: extractMethod(line),
            file: file.replace(absDir, ".").replace(/\\/g, "/"),
            line: i + 1,
            snippet: line.trim(),
            smells,
            protections,
          });
        }
      }
    }
  }

  return calls;
}
