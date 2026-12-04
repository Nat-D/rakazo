#!/usr/bin/env node
// Crawls the module graph of a running Rakazo web dev server (Vite) on loopback and fails when any
// module the browser would load does not transform. It catches the 3 Dec 2026 incident, where a
// long-running dev server answered `Failed to resolve import "@rakazo/logging/best-effort"` after
// the checkout changed under it. Read-only: it only sends GET requests to the loopback address it
// is given, follows no redirects, and never prints module bodies.
//
// Usage: node scripts/self-host/smoke-dev.mjs [--root <checkout>] [--base http://127.0.0.1:5173]
// Exit codes: 0 passed, 1 a check failed, 2 bad arguments or refused (non-loopback base, no root).
// See scripts/self-host/README.md and docs/plans/self-host-vm-update.md (section 9, check 7).

import { appendFileSync, closeSync, existsSync, openSync, realpathSync, statSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// Checkout-relative files that are always fetched, whether or not the crawl reaches them. The
// first is the file whose import broke on 3 Dec 2026. The script also runs against older commits
// (a rollback runs the newer copy of this script against the older tree), so a canary that is not
// in --root is skipped, not failed; the crawl fails only when none of them is there. Keep at least
// one canary that every commit a rollback may reach still has: markdown.web.tsx predates the fork.
export const CANARIES = [
  "packages/chat-ui/src/markdown-math.web.tsx",
  "packages/chat-ui/src/markdown.web.tsx",
];

// Text Vite puts in an error response, or in a module it could not transform.
export const ERROR_MARKERS = [
  "Failed to resolve import",
  "Pre-transform error",
  "does the file exist?",
];
const MARKER = new RegExp(
  ERROR_MARKERS.map((m) => m.replace(/[?.*+^$()[\]{}|\\]/g, "\\$&")).join("|"),
  "i",
);

const OUTDATED = /Outdated (Optimize Dep|Request)/;
const OUTDATED_RETRIES = 3;
const OUTDATED_RETRY_MS = 2000;
const CRAWL_RESTARTS = 1;
const MAX_FAILURE_LINES = 50;
const EXCERPT = 200;

const USAGE = `Usage: node scripts/self-host/smoke-dev.mjs [options]

  --root <dir>             checkout the dev server runs from (default: $RAKAZO_UPDATE_ROOT, else
                           the checkout this script is in); used for the /@fs canary URLs
  --base <url>             dev server origin, loopback only (default: http://127.0.0.1:5173)
  --timeout <s>            overall deadline (default: 300)
  --request-timeout <s>    per-request timeout (default: 60)
  --max-modules <n>        guard against a runaway crawl (default: 5000)
  --concurrency <n>        parallel requests (default: 8)
  --request-log <file>     append "<status> <url>" per request (mode 0600)
  -h, --help`;

class UsageError extends Error {}

export function parseOptions(argv, env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: "string" },
      base: { type: "string", default: "http://127.0.0.1:5173" },
      timeout: { type: "string", default: "300" },
      "request-timeout": { type: "string", default: "60" },
      "max-modules": { type: "string", default: "5000" },
      concurrency: { type: "string", default: "8" },
      "request-log": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) return { help: true };

  const number = (name, { integer }) => {
    const value = Number(values[name]);
    if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
      throw new UsageError(`--${name} must be a positive ${integer ? "integer" : "number"}`);
    }
    return value;
  };

  let base;
  try {
    base = new URL(values.base);
  } catch {
    throw new UsageError("--base is not a URL");
  }
  if (base.protocol !== "http:") throw new UsageError("--base must be an http:// URL");
  if (!isLoopback(base.hostname)) {
    throw new UsageError("--base must be a loopback IP address (127.0.0.0/8 or [::1])");
  }
  if (base.pathname !== "/" || base.search || base.hash || base.username || base.password) {
    throw new UsageError("--base must be an origin only, like http://127.0.0.1:5173");
  }

  const rootInput =
    values.root ??
    env.RAKAZO_UPDATE_ROOT ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  let root;
  try {
    root = realpathSync(rootInput);
  } catch {
    throw new UsageError("--root does not exist");
  }
  if (!statSync(root).isDirectory()) throw new UsageError("--root is not a directory");

  return {
    help: false,
    base: base.origin,
    root,
    timeoutMs: number("timeout", { integer: false }) * 1000,
    requestTimeoutMs: number("request-timeout", { integer: false }) * 1000,
    maxModules: number("max-modules", { integer: true }),
    concurrency: number("concurrency", { integer: true }),
    requestLog: values["request-log"],
  };
}

export function isLoopback(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) === 4) return host.split(".")[0] === "127";
  if (isIP(host) === 6) return host === "::1" || host === "0:0:0:0:0:0:0:1";
  return false;
}

// `/@fs` URLs are absolute file paths with forward slashes, as Vite writes them.
export function canaryUrls(root) {
  const posixRoot = root.split(path.sep).join("/");
  return CANARIES.map((relative) => ({
    file: path.join(root, ...relative.split("/")),
    url: `/@fs${posixRoot.startsWith("/") ? "" : "/"}${posixRoot}/${relative}`,
  }));
}

// Script tags with type="module": their src, and the imports of inline ones.
export function moduleScripts(html) {
  const found = [];
  for (const [, attrs, inline] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (!/\btype\s*=\s*["']?module["'\s>]?/i.test(`${attrs}>`)) continue;
    const src = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i);
    if (src) found.push(src[1] ?? src[2] ?? src[3]);
    else found.push(...importSpecifiers(inline));
  }
  return found;
}

// Specifiers of static imports, re-exports and string-literal dynamic imports in Vite's transformed
// output. Only path-like specifiers are kept: by the time Vite serves a module, every import it
// resolved is an absolute path, so anything else is prose or code that happens to look similar.
// Comments that start a line are dropped first: pre-bundled dependencies carry JSDoc examples
// such as `* import { State } from './state.js'`, which are not imports.
// Relative imports only appear between pre-bundled chunks, which always name a file extension;
// `import('./MyComponent')` inside React's warning text does not.
const RELATIVE_WITH_EXTENSION = /^\.\.?\/[^?#]*\.[A-Za-z0-9]+([?#].*)?$/;

export function importSpecifiers(source) {
  const code = source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "").replace(/^[ \t]*\/\/.*$/gm, "");
  const found = new Set();
  const patterns = [
    /\bfrom\s*(["'])([^"'\s]+)\1/g,
    /\bimport\s*(["'])([^"'\s]+)\1/g,
    /\bimport\s*\(\s*(["'])([^"'\s]+)\1\s*[,)]/g,
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) {
      const specifier = match[2];
      if (/^(\/(?!\/)|https?:\/\/)/.test(specifier) || RELATIVE_WITH_EXTENSION.test(specifier)) {
        found.add(specifier);
      }
    }
  }
  return [...found];
}

// The same-origin path a specifier names, or null when the browser would not ask this server.
export function sameOriginPath(specifier, fromUrl, base) {
  let url;
  try {
    url = new URL(specifier, fromUrl);
  } catch {
    return null;
  }
  if (url.origin !== base) return null;
  return url.pathname + url.search;
}

// The first EXCERPT characters of the error, on one line. Vite's error page carries the message
// as JSON (`const error = {"message":…}`); otherwise start at the first marker found.
export function errorExcerpt(body, fallback) {
  let text = "";
  const json = body.match(/"message"\s*:\s*("(?:[^"\\]|\\.)*")/);
  if (json) {
    try {
      text = JSON.parse(json[1]);
    } catch {
      text = "";
    }
  }
  if (!text) {
    const at = body.search(MARKER);
    text = at >= 0 ? body.slice(at, at + EXCERPT * 2) : fallback;
  }
  // Escape sequences and control characters are dropped so a response cannot drive the terminal.
  const line = text
    .replace(/\p{Cc}\[[0-9;]*[A-Za-z]/gu, "")
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return line.slice(0, EXCERPT);
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

export async function smoke(options, io = { out: console.log }) {
  const started = Date.now();
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(), options.timeoutMs);
  const logFd = options.requestLog ? openSync(options.requestLog, "a", 0o600) : null;
  const log = (status, url) => {
    if (logFd !== null) appendFileSync(logFd, `${status} ${url}\n`);
  };

  // One GET with the per-request timeout and the overall deadline. Never follows a redirect.
  async function get(pathname, accept) {
    const url = options.base + pathname;
    const signal = AbortSignal.any([
      deadline.signal,
      AbortSignal.timeout(options.requestTimeoutMs),
    ]);
    try {
      const response = await fetch(url, { headers: { accept }, redirect: "manual", signal });
      const body = await response.text();
      log(response.status, url);
      return {
        status: response.status,
        statusText: response.statusText,
        body,
        type: response.headers.get("content-type") ?? "",
      };
    } catch (error) {
      log("ERR", url);
      if (deadline.signal.aborted) return { status: 0, error: "deadline" };
      const reason =
        error?.name === "TimeoutError" || error?.cause?.name === "TimeoutError"
          ? `timed out after ${options.requestTimeoutMs / 1000} s`
          : `request failed: ${error?.cause?.code ?? error?.message ?? error}`;
      return { status: 0, error: reason };
    }
  }

  // Fetches one module, retrying Vite's 504 "Outdated Optimize Dep" a few times.
  async function fetchModule(pathname, accept) {
    for (let attempt = 0; ; attempt += 1) {
      const result = await get(pathname, accept);
      const outdated =
        result.status === 504 && (OUTDATED.test(result.statusText) || OUTDATED.test(result.body));
      if (!outdated) return result;
      if (attempt >= OUTDATED_RETRIES) return { ...result, outdated: true };
      await sleep(options.outdatedRetryMs ?? OUTDATED_RETRY_MS, deadline.signal);
      if (deadline.signal.aborted) return { status: 0, error: "deadline" };
    }
  }

  function check(result) {
    if (result.error) return result.error;
    if (result.outdated)
      return `${result.status} ${result.statusText || "Outdated Optimize Dep"} after ${OUTDATED_RETRIES} retries`;
    const marked = MARKER.test(result.body);
    if (result.status < 200 || result.status > 299 || marked) {
      return `${result.status} ${errorExcerpt(result.body, result.statusText || "error")}`;
    }
    return null;
  }

  async function crawlOnce() {
    const failures = [];
    const seen = new Set();
    const queue = [];
    let guardTripped = false;
    let outdated = false;

    const root = await fetchModule("/", "text/html,*/*");
    const rootProblem = check(root);
    if (rootProblem)
      return { failures: [{ url: "/", problem: rootProblem }], seen, outdated: !!root.outdated };
    if (!/<script\b[^>]*\btype\s*=\s*["']?module/i.test(root.body)) {
      return {
        failures: [{ url: "/", problem: 'no <script type="module"> in the page' }],
        seen,
        outdated,
      };
    }

    const enqueue = (pathname) => {
      if (seen.has(pathname) || guardTripped) return;
      if (seen.size >= options.maxModules) {
        guardTripped = true;
        return;
      }
      seen.add(pathname);
      queue.push(pathname);
    };
    for (const specifier of moduleScripts(root.body)) {
      const pathname = sameOriginPath(specifier, `${options.base}/`, options.base);
      if (pathname) enqueue(pathname);
    }
    const skipped = [];
    const canaries = canaryUrls(options.root);
    for (const canary of canaries) {
      if (existsSync(canary.file)) enqueue(canary.url);
      else skipped.push(canary.url);
    }
    if (skipped.length === canaries.length) {
      failures.push({
        url: "",
        problem: `none of the ${canaries.length} canary files is in --root ${options.root} (update CANARIES in smoke-dev.mjs?)`,
      });
    }

    // A fixed pool of workers drains the queue; a worker that finds the queue empty waits until
    // no request is in flight, since an in-flight module may still add more.
    let active = 0;
    const waiting = [];
    const wakeAll = () => {
      for (const resolve of waiting.splice(0)) resolve();
    };
    const stopped = () => deadline.signal.aborted || guardTripped || outdated;
    async function worker() {
      for (;;) {
        if (stopped()) return;
        const pathname = queue.shift();
        if (pathname === undefined) {
          if (active === 0) return;
          await new Promise((resolve) => waiting.push(resolve));
          continue;
        }
        active += 1;
        const result = await fetchModule(pathname, "*/*");
        active -= 1;
        if (result.outdated) outdated = true;
        const problem = check(result);
        if (problem && problem !== "deadline") failures.push({ url: pathname, problem });
        if (!problem && /javascript/i.test(result.type)) {
          for (const specifier of importSpecifiers(result.body)) {
            const next = sameOriginPath(specifier, options.base + pathname, options.base);
            if (next) enqueue(next);
          }
        }
        wakeAll();
      }
    }
    await Promise.all(Array.from({ length: options.concurrency }, () => worker()));
    return { failures, seen, guardTripped, outdated, skipped };
  }

  let result;
  let restarts = 0;
  try {
    for (;;) {
      result = await crawlOnce();
      if (!result.outdated || restarts >= CRAWL_RESTARTS || deadline.signal.aborted) break;
      restarts += 1;
      io.out(
        "smoke-dev: Vite re-optimised its dependencies during the crawl; starting again from /",
      );
    }
  } finally {
    clearTimeout(deadlineTimer);
    if (logFd !== null) closeSync(logFd);
  }

  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const { failures, seen } = result;
  const problems = [];
  if (deadline.signal.aborted) {
    problems.push(`deadline of ${options.timeoutMs / 1000} s reached after ${seen.size} modules`);
  }
  if (result.guardTripped) {
    problems.push(
      `stopped at the guard of ${options.maxModules} modules; the graph is larger or the crawl is looping (--max-modules)`,
    );
  }
  for (const url of result.skipped ?? []) {
    io.out(`SKIP ${options.base}${url} canary skipped: not in this commit`);
  }
  for (const { url, problem } of failures.slice(0, MAX_FAILURE_LINES)) {
    io.out(`FAIL ${options.base}${url} ${problem}`);
  }
  if (failures.length > MAX_FAILURE_LINES) {
    io.out(`FAIL ... and ${failures.length - MAX_FAILURE_LINES} more failing URLs`);
  }
  for (const problem of problems) io.out(`FAIL ${problem}`);

  const ok = failures.length === 0 && problems.length === 0;
  io.out(
    ok
      ? `smoke-dev: ok, ${seen.size} modules from ${options.base} in ${seconds} s`
      : `smoke-dev: FAILED, ${failures.length} failing URLs, ${seen.size} modules from ${options.base} in ${seconds} s`,
  );
  return ok;
}

async function main() {
  let options;
  try {
    options = parseOptions(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof UsageError) && error?.code?.startsWith?.("ERR_PARSE_ARGS") !== true)
      throw error;
    console.error(`smoke-dev: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  return (await smoke(options)) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main();
}
