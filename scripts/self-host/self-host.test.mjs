// Tests for the self-host scripts (docs/plans/self-host-vm-update.md, section 11). T2 covers
// smoke-dev.mjs against a Node HTTP fixture that answers like Vite's dev server.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseEnvFile, probe, refusals, splitWords } from "./env-probe.mjs";
import { CANARIES, parseOptions, smoke } from "./smoke-dev.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "smoke-dev.mjs");
const SENTINEL = "module-body-sentinel-7f3a";

let root;
before(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "smoke-dev-root-")));
  for (const canary of CANARIES) {
    const file = path.join(root, ...canary.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "export {};\n");
  }
});
after(() => rmSync(root, { recursive: true, force: true }));

const canaryPath = (index = 0, at = root) => `/@fs${at}/${CANARIES[index]}`;

/** A --root holding only the canaries whose index is listed. */
function rootWith(indexes) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "smoke-dev-older-")));
  for (const index of indexes) {
    const file = path.join(dir, ...CANARIES[index].split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "export {};\n");
  }
  return dir;
}

const page = (entry = "/src/main.tsx") => `<!doctype html><html><head>
<script type="module">import { injectIntoGlobalHook } from "/@react-refresh";</script>
<script type="module" src="/@vite/client"></script><script src="/theme.js"></script></head>
<body><div id="root"></div><script type="module" src="${entry}"></script></body></html>`;

const js = (body) => ({ status: 200, type: "text/javascript", body });

// A clean graph using every import form Vite's output contains. Each canary present in `at` is
// served; the first is also imported by main.tsx.
function cleanGraph(at = root) {
  return {
    "/": { status: 200, type: "text/html", body: page() },
    "/@react-refresh": js("export const injectIntoGlobalHook = () => {};"),
    "/@vite/client": js('import "/@vite/env";'),
    "/@vite/env": js("export {};"),
    "/src/main.tsx": js(
      [
        'import { createHotContext as __vite__createHotContext } from "/@vite/client";',
        'import "/src/styles.css";',
        'import React from "/node_modules/.vite/deps/react.js?v=abc";',
        existsSync(path.join(at, ...CANARIES[0].split("/")))
          ? `import { math } from "${canaryPath(0, at)}";`
          : "",
        'export * from "/src/reexported.ts";',
        `const s = "${SENTINEL}";`,
        "/**",
        " * import { State } from './state.js'",
        " */",
        "// import x from '/src/commented-out.ts'",
        "console.error(\"Your code should look like: const C = lazy(() => import('./MyComponent'))\");",
      ].join("\n"),
    ),
    "/src/styles.css": js("const __vite__css = 'body{}';"),
    "/node_modules/.vite/deps/react.js?v=abc": js('import "./chunk-ABC.js";\nexport default {};'),
    "/node_modules/.vite/deps/chunk-ABC.js": js("export {};"),
    "/src/reexported.ts": js("export const x = 1;"),
    ...Object.fromEntries(
      CANARIES.map((relative, index) => [canaryPath(index, at), relative])
        .filter(([, relative]) => existsSync(path.join(at, ...relative.split("/"))))
        .map(([url]) => [url, js("export const math = 1;")]),
    ),
  };
}

// Serves `routes` (path+query → response, or a function of the request) on loopback.
async function fixture(routes) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    const route = typeof routes === "function" ? routes(req.url) : routes[req.url];
    if (route?.hang) return;
    if (!route) {
      res.writeHead(404, "Not Found").end();
      return;
    }
    res.writeHead(route.status, route.statusText ?? "", {
      "content-type": route.type ?? "text/plain",
    });
    res.end(route.body ?? "");
  });
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    hits,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function run(routes, args = [], extra = {}) {
  const server = await fixture(routes);
  const lines = [];
  try {
    const options = {
      ...parseOptions(["--base", server.base, "--root", root, ...args], {}),
      ...extra,
    };
    const ok = await smoke(options, { out: (line) => lines.push(line) });
    return { ok, lines, output: lines.join("\n"), hits: server.hits, base: server.base };
  } finally {
    await server.close();
  }
}

describe("T2: smoke-dev.mjs", () => {
  test("a clean graph passes, fetching every import form and the /@fs canary under --root", async () => {
    const { ok, output, hits } = await run(cleanGraph());
    assert.equal(ok, true, output);
    assert.match(output, new RegExp(`^smoke-dev: ok, ${8 + CANARIES.length} modules`, "m"));
    assert.ok(!output.includes("SKIP"), output);
    assert.deepEqual(
      [...hits].sort(),
      Object.keys(cleanGraph()).sort(),
      "comments and prose are not followed",
    );
    assert.ok(hits.includes(`/@fs${root}/packages/chat-ui/src/markdown-math.web.tsx`));
    assert.ok(!hits.some((url) => url.includes("/home/ubuntu/rakazo")));
    assert.ok(!hits.includes("/theme.js"), "classic scripts are not modules");
    assert.ok(!output.includes(SENTINEL), "module bodies are never printed");
  });

  test("a 500 'Failed to resolve import' fails and names the URL with a short excerpt", async () => {
    const graph = cleanGraph();
    const message = `Failed to resolve import "@rakazo/logging/best-effort" from "packages/chat-ui/src/markdown-math.web.tsx". Does the file exist?${" padding".repeat(40)}`;
    graph[canaryPath()] = {
      status: 500,
      type: "text/html",
      body: `<!DOCTYPE html><script type="module">const error = ${JSON.stringify({ message, stack: SENTINEL })}</script>`,
    };
    const { ok, lines, output, base } = await run(graph);
    assert.equal(ok, false);
    const failure = lines.find((line) => line.startsWith("FAIL "));
    assert.ok(
      failure.startsWith(
        `FAIL ${base}${canaryPath()} 500 Failed to resolve import "@rakazo/logging/best-effort"`,
      ),
      failure,
    );
    assert.ok(failure.length <= `FAIL ${base}${canaryPath()} 500 `.length + 200);
    assert.ok(!output.includes(SENTINEL));
  });

  test("a canary that is not in --root (an older commit) is skipped, and the crawl passes", async () => {
    const older = rootWith([1]);
    try {
      const { ok, output, hits, base } = await run(cleanGraph(older), [], { root: older });
      assert.equal(ok, true, output);
      assert.ok(
        output.includes(`SKIP ${base}${canaryPath(0, older)} canary skipped: not in this commit`),
        output,
      );
      assert.ok(!/^FAIL /m.test(output), output);
      assert.ok(hits.includes(canaryPath(1, older)), "the canary that is there is still fetched");
      assert.ok(!hits.includes(canaryPath(0, older)));
    } finally {
      rmSync(older, { recursive: true, force: true });
    }
  });

  test("a --root with none of the canaries fails", async () => {
    const empty = rootWith([]);
    try {
      const { ok, output } = await run(cleanGraph(empty), [], { root: empty });
      assert.equal(ok, false, output);
      assert.match(output, /^FAIL .*none of the \d+ canary files is in --root/m);
      assert.match(output, /^smoke-dev: FAILED, 1 failing URLs/m);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("with a canary skipped, a broken workspace subpath import still fails", async () => {
    const older = rootWith([1]);
    try {
      const graph = cleanGraph(older);
      graph["/src/main.tsx"] = js('import "/src/chat.tsx";');
      graph["/src/chat.tsx"] = {
        status: 500,
        type: "text/html",
        body: 'Failed to resolve import "@rakazo/logging-missing/best-effort" from "src/chat.tsx". Does the file exist?',
      };
      const { ok, output, base } = await run(graph, [], { root: older });
      assert.equal(ok, false, output);
      assert.match(output, /^SKIP .* canary skipped: not in this commit$/m);
      assert.ok(
        output.includes(
          `FAIL ${base}/src/chat.tsx 500 Failed to resolve import "@rakazo/logging-missing/best-effort"`,
        ),
        output,
      );
    } finally {
      rmSync(older, { recursive: true, force: true });
    }
  });

  test("a 200 module whose body carries a Vite error marker fails", async () => {
    const graph = cleanGraph();
    graph["/src/reexported.ts"] = js('throw new Error("[vite] Pre-transform error: something");');
    const { ok, output } = await run(graph);
    assert.equal(ok, false);
    assert.match(output, /FAIL \S+\/src\/reexported\.ts 200 Pre-transform error/);
  });

  test("a 504 Outdated Optimize Dep that clears on retry passes", async () => {
    const graph = cleanGraph();
    let outdated = 2;
    const { ok, output, hits } = await run(
      (url) => {
        if (url === "/node_modules/.vite/deps/chunk-ABC.js" && outdated-- > 0) {
          return { status: 504, statusText: "Outdated Optimize Dep" };
        }
        return graph[url];
      },
      [],
      { outdatedRetryMs: 1 },
    );
    assert.equal(ok, true, output);
    assert.equal(hits.filter((url) => url === "/node_modules/.vite/deps/chunk-ABC.js").length, 3);
  });

  test("a 504 that never clears restarts the crawl from / once, then fails", async () => {
    const graph = cleanGraph();
    graph["/node_modules/.vite/deps/chunk-ABC.js"] = {
      status: 504,
      statusText: "Outdated Optimize Dep",
    };
    const { ok, output, hits } = await run(graph, [], { outdatedRetryMs: 1 });
    assert.equal(ok, false);
    assert.equal(hits.filter((url) => url === "/").length, 2);
    assert.equal(hits.filter((url) => url === "/node_modules/.vite/deps/chunk-ABC.js").length, 8);
    assert.match(output, /starting again from \//);
    assert.match(output, /FAIL \S+chunk-ABC\.js 504 Outdated Optimize Dep after 3 retries/);
  });

  test('a dynamic import("/src/x.tsx") target is crawled', async () => {
    const graph = cleanGraph();
    graph["/src/reexported.ts"] = js('export const load = () => import("/src/x.tsx");');
    graph["/src/x.tsx"] = {
      status: 500,
      type: "text/html",
      body: '{"message":"broken lazy route"}',
    };
    const { ok, output } = await run(graph);
    assert.equal(ok, false);
    assert.match(output, /FAIL \S+\/src\/x\.tsx 500 broken lazy route/);
  });

  test("the 5000-module guard stops a runaway crawl and fails", async () => {
    const fanOut = Array.from({ length: 6000 }, (_, i) => `import "/m/${i}.js";`).join("\n");
    const { ok, output, hits } = await run((url) => {
      if (url === "/") return { status: 200, type: "text/html", body: page("/src/main.js") };
      if (url === "/src/main.js") return js(fanOut);
      if (url.startsWith("/m/") || url.startsWith("/@")) return js("export {};");
      return undefined;
    });
    assert.equal(ok, false);
    assert.match(output, /stopped at the guard of 5000 modules/);
    assert.ok(hits.length <= 5001, `fetched ${hits.length}`);
  });

  test("a module that never answers fails after the per-request timeout", async () => {
    const graph = cleanGraph();
    graph["/src/reexported.ts"] = { hang: true };
    const { ok, output } = await run(graph, ["--request-timeout", "0.2"]);
    assert.equal(ok, false);
    assert.match(output, /FAIL \S+\/src\/reexported\.ts timed out after 0\.2 s/);
  });

  test("the overall deadline ends the crawl", async () => {
    const graph = cleanGraph();
    graph["/src/reexported.ts"] = { hang: true };
    const { ok, output } = await run(graph, ["--timeout", "0.3", "--request-timeout", "30"]);
    assert.equal(ok, false);
    assert.match(output, /FAIL deadline of 0\.3 s reached/);
  });

  test("the CLI exits 0 on a pass, 1 on a failure, and 2 for a non-loopback base", async () => {
    const exec = promisify(execFile);
    const cli = (args) =>
      exec(process.execPath, [SCRIPT, "--root", root, ...args]).then(
        (r) => ({ code: 0, ...r }),
        (e) => e,
      );
    const good = await fixture(cleanGraph());
    try {
      const result = await cli([
        "--base",
        good.base,
        "--request-log",
        path.join(root, "requests.log"),
      ]);
      assert.equal(result.code, 0, result.stdout);
      assert.match(
        readFileSync(path.join(root, "requests.log"), "utf8"),
        new RegExp(`^200 ${good.base}/$`, "m"),
      );
    } finally {
      await good.close();
    }
    const bad = await fixture({ "/": { status: 500, body: "Internal server error" } });
    try {
      assert.equal((await cli(["--base", bad.base])).code, 1);
    } finally {
      await bad.close();
    }
    for (const base of [
      "http://10.0.0.1:5173",
      "http://localhost:5173",
      "https://127.0.0.1:5173",
    ]) {
      const refused = await cli(["--base", base]);
      assert.equal(refused.code, 2, base);
      assert.match(refused.stderr, /--base must be/);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// T1: update-vm.sh and rollback-vm.sh against a temp repo, a bare remote and the shims in
// test-shims/ (systemctl, the container CLI, journalctl, ss, curl, tailscale, pnpm, git). The
// systemctl shim emulates dev.mjs's migrate, so held-back migrations behave as on the VM.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHIMS = path.join(HERE, "test-shims");
const ENTRY_FILES = ["update-vm.sh", "rollback-vm.sh", "lib.sh", "smoke-dev.mjs", "env-probe.mjs"];
const SECRETS = [
  "sentinel-user-7f3a",
  "sentinel-pass-7f3a",
  "sentineldb7f3a",
  "sentinel-env-7f3a",
  "sentinel-unit-7f3a",
  "sentinel-envfile-7f3a",
  "sentinel-manager-7f3a",
];
const UNIT_CGROUP = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/rakazo.service\n";
const which = (name) =>
  process.env.PATH.split(":")
    .map((dir) => path.join(dir, name))
    .find((file) => existsSync(file));
const REAL_GIT = which("git");
const REAL_CURL = which("curl");
const migration = (name, deferred = false) => ({
  [`packages/db/prisma/migrations/${name}/migration.sql`]: `${deferred ? "-- deferred\n" : ""}SELECT 1;\n`,
});

function sh(cwd, ...args) {
  return execFileSync(REAL_GIT, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  }).trim();
}

const DEFAULT_ENV = [
  "DATABASE_URL=postgres://sentinel-user-7f3a:sentinel-pass-7f3a@127.0.0.1:54320/sentineldb7f3a",
  "RAKAZO_DEV_TAILNET=1",
  "BETTER_AUTH_SECRET=sentinel-env-7f3a",
];

/** A VM in a temp directory: checkout, bare remote, home, fake /proc, shim state, web fixture. */
async function makeWorld({
  env = DEFAULT_ENV,
  otherWorker = false,
  worker = true,
  wrappers = false,
  files: oldFiles = {},
} = {}) {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "self-host-t1-")));
  const w = {
    base,
    root: path.join(base, "rakazo"),
    remote: path.join(base, "remote.git"),
    home: path.join(base, "home"),
    shim: path.join(base, "shim"),
    proc: path.join(base, "proc"),
  };
  w.state = path.join(w.home, ".local/state/rakazo-update");
  w.backups = path.join(w.home, "backups/rakazo");
  w.knob = (name, value = "") => writeFileSync(path.join(w.shim, "knobs", name), String(value));
  w.unknob = (name) => rmSync(path.join(w.shim, "knobs", name), { force: true });
  w.git = (...args) => sh(w.root, ...args);
  w.head = () => w.git("rev-parse", "HEAD");
  w.branch = () => w.git("symbolic-ref", "--short", "HEAD");
  w.calls = () => readOr(path.join(w.shim, "calls.log"));
  w.starts = () => Number(readOr(path.join(w.shim, "starts")) || 0);
  w.unitState = () => readOr(path.join(w.shim, "unit.state")).trim();
  w.setUnit = (state) => writeFileSync(path.join(w.shim, "unit.state"), `${state}\n`);
  w.db = (file) =>
    readOr(path.join(w.shim, "db", file))
      .split("\n")
      .filter(Boolean);
  w.setDb = (file, names) =>
    writeFileSync(path.join(w.shim, "db", file), names.map((n) => `${n}\n`).join(""));
  w.stateFile = (name) => readOr(path.join(w.state, name));
  w.stateKey = (name, key) => new RegExp(`^${key}=(.*)$`, "m").exec(w.stateFile(name))?.[1];

  for (const dir of [
    w.home,
    w.shim,
    `${w.shim}/knobs`,
    `${w.shim}/db`,
    w.proc,
    w.backups,
    `${base}/run`,
    `${base}/other/apps/worker`,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  execFileSync(REAL_GIT, ["init", "-q", "--bare", "-b", "main", w.remote]);
  execFileSync(REAL_GIT, ["init", "-q", "-b", "main", w.root]);
  const files = {
    ".gitignore": ".env\n.env.bak-*\nnode_modules/\n",
    "README.md": "fixture\n",
    "apps/web/index.html": "",
    "apps/api/.keep": "",
    "apps/worker/.keep": "",
    "infra/sandboxes/supervisor/.keep": "",
    "infra/compose/docker-compose.yml": "services: {}\n",
    "packages/chat-ui/src/markdown-math.web.tsx": "export {};\n",
    "packages/chat-ui/src/markdown.web.tsx": "export {};\n",
    ...migration("20260101000000_init"),
  };
  // `files` changes the old commit: a string replaces a file, null leaves it out.
  for (const [file, content] of Object.entries(oldFiles)) {
    if (content === null) delete files[file];
    else files[file] = content;
  }
  for (const name of ENTRY_FILES)
    files[`scripts/self-host/${name}`] = readFileSync(path.join(HERE, name), "utf8");
  w.commit = (changes, message = "change") => {
    for (const [file, content] of Object.entries(changes)) {
      const full = path.join(w.root, file);
      if (content === null) rmSync(full);
      else {
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
    }
    w.git("add", "-A");
    w.git("commit", "-q", "-m", message);
    return w.head();
  };
  /** Commits on a scratch clone and pushes, so origin/main moves without touching the checkout. */
  w.push = (changes, message = "merged") => {
    const scratch = path.join(base, `push-${Math.random().toString(36).slice(2)}`);
    sh(base, "clone", "-q", w.remote, scratch);
    for (const [file, content] of Object.entries(changes)) {
      mkdirSync(path.dirname(path.join(scratch, file)), { recursive: true });
      writeFileSync(path.join(scratch, file), content);
    }
    sh(scratch, "add", "-A");
    sh(scratch, "commit", "-q", "-m", message);
    sh(scratch, "push", "-q", "origin", "HEAD:main");
    const sha = sh(scratch, "rev-parse", "HEAD");
    rmSync(scratch, { recursive: true, force: true });
    return sha;
  };
  w.old = w.commit(files, "old");
  w.git("remote", "add", "origin", w.remote);
  w.git("push", "-q", "-u", "origin", "main");
  writeFileSync(path.join(w.root, ".env"), `${env.join("\n")}\n`);
  writeFileSync(path.join(w.root, ".env.bak-x"), "BACKUP=sentinel-env-7f3a\n");
  mkdirSync(path.join(w.root, "apps/web/node_modules/.vite"), { recursive: true });

  const envFile = path.join(base, "unit.env");
  writeFileSync(envFile, "UNIT_FILE_SECRET=sentinel-envfile-7f3a\n");
  const unit = [
    "[Service]",
    "ExecStartPre=/usr/bin/docker compose -p rakazo -f infra/compose/docker-compose.yml up -d postgres",
    "ExecStart=/usr/bin/pnpm dev",
    // As the live unit (T5): no ExecStop, systemd restarts a crash after 10 s.
    "KillMode=mixed",
    "TimeoutStopSec=30",
    "Restart=on-failure",
    "RestartSec=10",
    `EnvironmentFile=${envFile}`,
    'Environment="RAKAZO_UNIT_SECRET=sentinel-unit-7f3a"',
  ];
  writeFileSync(path.join(w.shim, "unit.txt"), `${unit.join("\n")}\n`);
  writeFileSync(path.join(w.shim, "unit.env"), "RAKAZO_UNIT_SECRET=sentinel-unit-7f3a");
  writeFileSync(path.join(w.shim, "unit.envfiles"), `${envFile} (ignore_errors=no)`);
  writeFileSync(
    path.join(w.shim, "manager.env"),
    "HOME=/x\nMANAGER_SECRET=sentinel-manager-7f3a\n",
  );
  w.setUnit("active");
  w.setDb("applied", ["20260101000000_init"]);
  w.setDb("seen", []);
  writeFileSync(path.join(w.shim, "db", "tables"), "true true\n");
  const hashed = unit.filter((line) => /^(ExecStart|ExecStop|EnvironmentFile)/.test(line));
  w.config = {
    origin_url: w.remote,
    db_backend: "compose",
    compose_project: "rakazo",
    compose_files: "infra/compose/docker-compose.yml",
    unit_hash: createHash("sha256")
      .update(hashed.map((l) => `${l}\n`).join(""))
      .digest("hex"),
    tailnet: "on",
    dev_host: "unset",
    journal: "unit",
    postgres_stopped_by_unit: "no",
  };
  w.writeConfig = () => {
    mkdirSync(path.join(w.home, ".config"), { recursive: true });
    writeFileSync(
      path.join(w.home, ".config/rakazo-update.conf"),
      `# test config\n${Object.entries(w.config)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n")}\n`,
    );
  };
  w.writeConfig();
  writeFileSync(path.join(w.backups, "bootstrap-20261203T000000Z.dump"), "PGDMP-bootstrap\n");

  writeFileSync(path.join(w.proc, "stat"), "cpu 0\nbtime 0\n");
  // As on the live VM (T6): Node names its main thread, so a node process's comm is
  // "MainThread"; argv[0] in cmdline is the node binary. Wrappers keep their own comm and argv[0].
  const NODE = {
    comm: "MainThread",
    argv: ["/usr/bin/node", "../../scripts/dev-watch.mjs", "src/index.ts"],
  };
  const proc = (pid, cwd, cgroup = UNIT_CGROUP, { comm, argv } = NODE) => {
    mkdirSync(path.join(w.proc, String(pid)), { recursive: true });
    writeFileSync(path.join(w.proc, String(pid), "comm"), `${comm}\n`);
    writeFileSync(path.join(w.proc, String(pid), "cmdline"), `${argv.join("\0")}\0`);
    writeFileSync(path.join(w.proc, String(pid), "cgroup"), cgroup);
    writeFileSync(
      path.join(w.proc, String(pid), "stat"),
      `${pid} (${comm}) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 0 0 0\n`,
    );
    symlinkSync(cwd, path.join(w.proc, String(pid), "cwd"));
  };
  proc(101, path.join(w.root, "apps/web"));
  proc(102, path.join(w.root, "apps/api"));
  proc(103, path.join(w.root, "infra/sandboxes/supervisor"));
  if (worker) proc(104, path.join(w.root, "apps/worker"));
  if (wrappers) {
    // The live tree above the worker: pnpm's native binary, then `sh -c node ...dev-watch.mjs`.
    const workerDir = path.join(w.root, "apps/worker");
    proc(110, workerDir, UNIT_CGROUP, { comm: "pnpm-native", argv: ["pnpm", "dev"] });
    proc(111, workerDir, UNIT_CGROUP, {
      comm: "sh",
      argv: ["sh", "-c", "node ../../scripts/dev-watch.mjs src/index.ts"],
    });
  }
  proc(999, base, "0::/user.slice/user-1000.slice/session-1.scope\n");
  if (otherWorker)
    proc(105, path.join(base, "other/apps/worker"), "0::/user.slice/session-2.scope\n");

  // The web dev server: broken while the start count is at most the web-broken knob.
  const canary = `/@fs${w.root}/packages/chat-ui/src/markdown-math.web.tsx`;
  const otherCanary = `/@fs${w.root}/packages/chat-ui/src/markdown.web.tsx`;
  w.server = createServer((req, res) => {
    const broken = Number(readOr(path.join(w.shim, "knobs/web-broken")) || 0) >= w.starts();
    const routes = {
      "/": [200, '<!doctype html><script type="module" src="/src/main.tsx"></script>'],
      "/src/main.tsx": [200, `import "${canary}";`],
      [canary]: broken
        ? [500, 'Failed to resolve import "@rakazo/logging/best-effort"']
        : [200, "export {};"],
      [otherCanary]: [200, "export {};"],
    };
    const [status, body] = routes[req.url] ?? [404, ""];
    res.writeHead(status, { "content-type": "text/javascript" }).end(body);
  });
  w.server.listen(0, "127.0.0.1");
  await new Promise((resolve) => w.server.once("listening", resolve));
  w.webBase = `http://127.0.0.1:${w.server.address().port}`;

  w.env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("RAKAZO_"))),
    PATH: `${SHIMS}:${process.env.PATH}`,
    HOME: w.home,
    XDG_RUNTIME_DIR: `${base}/run`,
    SHIM_STATE: w.shim,
    SHIM_REAL_GIT: REAL_GIT,
    SHIM_REAL_CURL: REAL_CURL,
    RAKAZO_UPDATE_ROOT: w.root,
    RAKAZO_UPDATE_USER: os.userInfo().username,
    RAKAZO_UPDATE_PROC: w.proc,
    RAKAZO_UPDATE_HEARTBEAT_FILE: path.join(base, "heartbeat.json"),
    RAKAZO_UPDATE_WEB_BASE: w.webBase,
    RAKAZO_UPDATE_SMOKE_TIMEOUT: "8",
    RAKAZO_UPDATE_PORT_WAIT: "1",
    RAKAZO_UPDATE_RETRY_DELAY: "0",
    RAKAZO_UPDATE_POLL: "0.2",
  };
  /** Runs a script from the checkout (it re-execs from a copy) and collects everything it printed. */
  w.run = (script, args = [], { onSpawn } = {}) =>
    new Promise((resolve) => {
      const child = spawn("bash", [path.join(w.root, "scripts/self-host", script), ...args], {
        env: w.env,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += d;
      });
      child.stderr.on("data", (d) => {
        stderr += d;
      });
      onSpawn?.(child);
      child.on("close", (code) => {
        const runLog = /^log\s+(\S+)/m.exec(stdout)?.[1];
        const log = runLog && existsSync(runLog) ? readFileSync(runLog, "utf8") : "";
        resolve({ code, stdout, stderr, log, all: stdout + stderr + log });
      });
    });
  w.update = (args, options) => w.run("update-vm.sh", args, options);
  w.rollback = (args, options) => w.run("rollback-vm.sh", args, options);
  w.close = async () => {
    w.server.closeAllConnections();
    await new Promise((resolve) => w.server.close(resolve));
    rmSync(base, { recursive: true, force: true });
  };
  return w;
}

function readOr(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** Calls after the first line matching `marker`. */
const callsAfter = (calls, marker) => calls.slice(calls.indexOf(marker));
const lastLine = (text) => text.trim().split("\n").at(-1);
const assertNoSecrets = (text) => {
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `output leaks ${secret}`);
};

async function withWorld(options, body) {
  const w = await makeWorld(options);
  try {
    await body(w);
  } finally {
    await w.close();
  }
}

describe("T1: update-vm.sh", { concurrency: 4 }, () => {
  test("a clean update stops, backs up, fast-forwards, installs and starts exactly once", () =>
    withWorld({}, async (w) => {
      const bak = readFileSync(path.join(w.root, ".env.bak-x"));
      const fresh = w.push(migration("20261204000000_add"));
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /^rakazo update: OK/m);
      assert.equal(w.head(), fresh);
      assert.equal(w.branch(), "main");
      assert.equal(w.stateKey("last-run", "new"), fresh);
      const calls = w.calls().split("\n");
      const at = (pattern) => calls.findIndex((line) => pattern.test(line));
      const stop = at(/^systemctl --user stop/);
      assert.ok(at(/^git\[active\] fetch/) < stop, "the only fetch happens before the stop");
      assert.ok(stop < at(/pg_dump/) && at(/pg_dump/) < at(/^git\[inactive\] merge -q --ff-only/));
      assert.ok(at(/^pnpm install/) < at(/^pnpm db:generate/));
      assert.ok(at(/^pnpm db:generate/) < at(/^systemctl --user restart/));
      assert.equal(calls.filter((l) => /^systemctl --user (re)?start/.test(l)).length, 1);
      assert.ok(!calls.some((l) => /^git\[active\] (merge|switch|checkout|reset|pull) /.test(l)));
      assert.ok(!calls.some((l) => /^git\[inactive\] (fetch|pull)/.test(l)));
      assert.ok(!calls.some((l) => /FORBIDDEN|^docker run/.test(l)));
      const dumps = readdirSync(w.backups).filter((f) => /^rakazo-.*\.dump$/.test(f));
      assert.equal(dumps.length, 1);
      assert.ok(dumps[0].endsWith(`-${w.old.slice(0, 9)}.dump`));
      assert.ok(existsSync(path.join(w.backups, dumps[0].replace(/\.dump$/, ".meta"))));
      assert.deepEqual(readFileSync(path.join(w.root, ".env.bak-x")), bak);
      const requests = readdirSync(w.state).find((f) => f.endsWith(".smoke-requests.log"));
      const requestLog = readFileSync(path.join(w.state, requests), "utf8");
      assert.ok(requestLog.includes(`/@fs${w.root}/packages/chat-ui/src/markdown-math.web.tsx`));
      assert.ok(!requestLog.includes("/home/ubuntu/rakazo"));
      assert.ok(!readdirSync(w.state).some((f) => f.startsWith("run-")), "the copy is removed");
      assertNoSecrets(r.all);
    }));
});

const VITE_PROBE =
  'if [[ -d $RAKAZO_UPDATE_ROOT/apps/web/node_modules/.vite ]]; then echo present; else echo absent; fi >>"$SHIM_STATE/vite-at-start"\n';
const viteAtStart = (w) => readOr(path.join(w.shim, "vite-at-start")).split("\n").filter(Boolean);
const DEFERRED = "20261204000000_drop_x";

describe("T1: migration runs", { concurrency: 4 }, () => {
  test("a new deferred migration clears the Vite cache before the single start; a failing graph then exits 7 with no second start", () =>
    withWorld({}, async (w) => {
      w.push(migration(DEFERRED, true));
      w.knob("on-start", VITE_PROBE);
      w.knob("web-broken", 99);
      const r = await w.update();
      assert.equal(r.code, 7, r.all);
      assert.equal(w.starts(), 1);
      assert.deepEqual(viteAtStart(w), ["absent"]);
      assert.match(
        r.stdout,
        new RegExp(`held-back deferred migration\\(s\\) ${DEFERRED}: a restart now applies them`),
      );
      assert.match(r.stdout, new RegExp(`held back: ${DEFERRED}`));
      assert.deepEqual(w.db("seen"), [DEFERRED], "held, not applied");
    }));

  test("a hold the first start's journal shows blocks the retry too", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob(
        "journal-on-start",
        "Holding back until the next migration run: 20251101000000_unseen\n",
      );
      w.knob("web-broken", 99);
      const r = await w.update();
      assert.equal(r.code, 7, r.all);
      assert.equal(w.starts(), 1);
      assert.match(r.stdout, /held-back deferred migration\(s\) 20251101000000_unseen/);
    }));

  test("with nothing held, a failing graph is retried once: cache cleared, then a second start", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("on-start", VITE_PROBE);
      w.knob("web-broken", 1);
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.equal(w.starts(), 2);
      assert.deepEqual(viteAtStart(w), ["present", "absent"]);
    }));

  test("a repair run with a due deferred migration is refused without --apply-deferred", () =>
    withWorld({}, async (w) => {
      w.commit(migration(DEFERRED, true));
      w.git("push", "-q", "origin", "main");
      w.setDb("seen", [DEFERRED]);
      const r = await w.update();
      assert.equal(r.code, 2, r.all);
      assert.match(
        r.stdout,
        /repair run: a restart now applies held deferred migration\(s\) 20261204000000_drop_x/,
      );
      assert.ok(!w.calls().includes("systemctl --user stop"));
      w.setUnit("inactive");
      const down = await w.update();
      assert.equal(down.code, 2);
      assert.match(down.stdout, /Rakazo is down.*update-vm\.sh --apply-deferred.*rollback-vm\.sh/);
      w.setUnit("active");
      const applied = await w.update(["--apply-deferred"]);
      assert.equal(applied.code, 0, applied.all);
      assert.deepEqual(w.db("applied").sort(), ["20260101000000_init", DEFERRED]);
    }));
});

describe("T1: preflight refusals", { concurrency: 4 }, () => {
  const refusedBeforeStop = async (w, args = []) => {
    const r = await w.update(args);
    assert.equal(r.code, 2, r.all);
    assert.ok(!w.calls().includes("systemctl --user stop"), "nothing was stopped");
    assertNoSecrets(r.all);
    return r;
  };

  test("a non-default port setting is refused, and --probe says other without the value", () =>
    withWorld({ env: [...DEFAULT_ENV, "WEB_PORT=5180"] }, async (w) => {
      const r = await refusedBeforeStop(w);
      assert.match(r.stdout, /refused: web_port=other/);
      assert.ok(!r.all.includes("5180"));
      const p = await w.update(["--probe"]);
      assert.equal(p.code, 0, p.all);
      assert.match(p.stdout, /web_port=other/);
      assert.ok(!p.all.includes("5180"));
      assertNoSecrets(p.all);
    }));

  test("default port values are accepted", () =>
    withWorld(
      { env: [...DEFAULT_ENV, "WEB_PORT=5173", "API_PORT=3100", "SUPERVISOR_PORT=7091"] },
      async (w) => {
        const r = await w.update();
        assert.equal(r.code, 0, r.all);
      },
    ));

  test("API_HOST or SUPERVISOR_HOST off loopback is refused", () =>
    withWorld(
      { env: [...DEFAULT_ENV, "API_HOST=0.0.0.0", "SUPERVISOR_HOST=10.1.2.3"] },
      async (w) => {
        const r = await refusedBeforeStop(w);
        assert.match(r.stdout, /refused: api_host=other: API_HOST must be unset or loopback/);
        assert.match(r.stdout, /refused: supervisor_host=other/);
      },
    ));

  test("each unsupported database setup is refused before the stop", async () => {
    const url = DEFAULT_ENV[0];
    const cases = [
      { env: DEFAULT_ENV.slice(1), expect: /backend=managed: the config says compose/ },
      { knob: ["pg-port", 9999], expect: /port=mismatch/ },
      { knob: ["postgres-db", "other"], expect: /another database than the Compose postgres/ },
      {
        env: [
          ...DEFAULT_ENV,
          `${url.replace("DATABASE_URL", "DATABASE_MIGRATION_URL").replace("sentineldb7f3a", "elsewhere")}`,
        ],
        expect: /migration_url=different/,
      },
      { env: [...DEFAULT_ENV, "RAKAZO_DEV_RUN_WITH=wrapper run --"], expect: /run_with=set/ },
      {
        env: [url.replace("127.0.0.1", "db.example.invalid"), ...DEFAULT_ENV.slice(1)],
        expect: /backend=unsupported/,
      },
    ];
    for (const c of cases) {
      await withWorld({ env: c.env ?? DEFAULT_ENV }, async (w) => {
        if (c.knob) w.knob(...c.knob);
        const r = await refusedBeforeStop(w);
        assert.match(r.stdout, c.expect);
      });
    }
  });

  test("a foreign listener on a stack port is refused while the service is still up", () =>
    withWorld({}, async (w) => {
      w.knob("foreign");
      const r = await refusedBeforeStop(w);
      assert.match(r.stdout, /a process outside rakazo.service listens/);
    }));

  // Pid-less listeners (ss shows no pid for processes of other users) on a colliding address are
  // still foreign; Tailscale Serve's tailnet-only listeners are covered in "T1: Tailscale Serve".
  // Wildcards ([::] and ss's "*" for a dual-stack bind) collide with 127.0.0.1 as 0.0.0.0 does.
  for (const addr of ["0.0.0.0", "127.0.0.1", "[::]", "*"]) {
    test(`a pid-less listener on ${addr}:5173 is refused as foreign`, () =>
      withWorld({}, async (w) => {
        w.knob("foreign-pidless", addr);
        const r = await refusedBeforeStop(w);
        assert.match(r.stdout, /a process outside rakazo.service listens on 5173/);
        assert.match(r.stdout, /port pid command: 5173 - \?/);
      }));
  }

  test("a dirty tracked file is refused before anything else runs; untracked files are fine", () =>
    withWorld({}, async (w) => {
      writeFileSync(path.join(w.root, "README.md"), "edited\n");
      const r = await refusedBeforeStop(w);
      assert.match(r.stdout, /tracked files are changed/);
      assert.ok(!w.calls().includes(" fetch "));
    }));

  test("a second concurrent run is refused by the lock", () =>
    withWorld({}, async (w) => {
      mkdirSync(w.state, { recursive: true });
      const holder = spawn("flock", [path.join(w.state, "lock"), "sleep", "10"]);
      try {
        await vi_waitFor(() => existsSync(path.join(w.state, "lock")));
        const r = await refusedBeforeStop(w);
        assert.match(r.stdout, /another update or rollback is running/);
      } finally {
        holder.kill();
      }
    }));

  test("the first run needs the one-time manual dump", () =>
    withWorld({}, async (w) => {
      rmSync(path.join(w.backups, "bootstrap-20261203T000000Z.dump"));
      const r = await refusedBeforeStop(w);
      assert.match(r.stdout, /first run: take the one-time manual dump first/);
    }));

  test("a readable dump passes when pg_restore --list goes on for megabytes after the match", () =>
    withWorld({}, async (w) => {
      w.knob("restore-list-long");
      w.push(migration("20261204000000_add"));
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /manual dump bootstrap-.* found and readable/);
      for (const f of readdirSync(w.backups).filter((name) => name.startsWith("rakazo-")))
        rmSync(path.join(w.backups, f));
      w.knob("restore-list-no-data");
      const refused = await w.update();
      assert.equal(refused.code, 2, refused.all);
      assert.match(refused.stdout, /the manual dump bootstrap-.* is empty or unreadable/);
    }));

  test("a settings refusal leaves no temp file with the database name", () =>
    withWorld({ env: [...DEFAULT_ENV, "WEB_PORT=5180"] }, async (w) => {
      await refusedBeforeStop(w);
      assert.deepEqual(
        readdirSync(w.state).filter((f) => f.startsWith(".dbname-")),
        [],
      );
    }));

  test("a changed unit shape or a missing config key is refused", () =>
    withWorld({}, async (w) => {
      w.config.unit_hash = "0".repeat(64);
      w.writeConfig();
      assert.match((await refusedBeforeStop(w)).stdout, /rakazo.service changed since P2/);
      delete w.config.unit_hash;
      w.writeConfig();
      assert.match((await refusedBeforeStop(w)).stdout, /has no unit_hash/);
    }));

  test("the cold-boot drop-in keeps unit_hash, and --probe reports TimeoutStartUSec", () =>
    withWorld({}, async (w) => {
      const before = await w.update(["--probe"]);
      assert.equal(before.code, 0, before.all);
      assert.match(before.stdout, /^unit TimeoutStartUSec=1min 30s$/m);
      // As `systemctl --user cat` shows the unit once the drop-in is installed.
      const dropIn = readFileSync(
        new URL("./systemd/rakazo.service.d/10-cold-boot.conf", import.meta.url),
        "utf8",
      );
      assert.match(dropIn, /^TimeoutStartSec=300$/m);
      assert.ok(!/^\s*(ExecStart|ExecStop|EnvironmentFile)/m.test(dropIn), "no hashed line");
      const unitFile = path.join(w.shim, "unit.txt");
      writeFileSync(
        unitFile,
        `${readFileSync(unitFile, "utf8")}\n# ~/.config/systemd/user/rakazo.service.d/10-cold-boot.conf\n${dropIn}`,
      );
      const after = await w.update(["--probe"]);
      assert.equal(after.code, 0, after.all);
      assert.match(after.stdout, /^unit TimeoutStartUSec=5min$/m);
      assert.equal(
        after.stdout.match(/^unit_hash=(\S+)$/m)[1],
        before.stdout.match(/^unit_hash=(\S+)$/m)[1],
      );
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
    }));

  test("the computer-memory drop-in keeps unit_hash", () =>
    withWorld({}, async (w) => {
      const before = await w.update(["--probe"]);
      assert.equal(before.code, 0, before.all);
      const dropIn = readFileSync(
        new URL("./systemd/rakazo.service.d/20-computer-memory.conf", import.meta.url),
        "utf8",
      );
      assert.match(dropIn, /^Environment=FORK_COMPUTER_MEMORY_DEFAULT=4g$/m);
      const unitFile = path.join(w.shim, "unit.txt");
      writeFileSync(
        unitFile,
        `${readFileSync(unitFile, "utf8")}\n# ~/.config/systemd/user/rakazo.service.d/20-computer-memory.conf\n${dropIn}`,
      );
      const after = await w.update(["--probe"]);
      assert.equal(after.code, 0, after.all);
      assert.equal(
        after.stdout.match(/^unit_hash=(\S+)$/m)[1],
        before.stdout.match(/^unit_hash=(\S+)$/m)[1],
      );
    }));
});

/** Polls a condition, for the lock holder to start. */
async function vi_waitFor(condition, timeout = 5000) {
  const until = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("T1: git positions", { concurrency: 4 }, () => {
  test("not a fast forward exits 3 before the stop", () =>
    withWorld({}, async (w) => {
      w.commit({ "local.txt": "x" }, "local only");
      w.push({ "remote.txt": "y" });
      const r = await w.update();
      assert.equal(r.code, 3, r.all);
      assert.ok(!w.calls().includes("systemctl --user stop"));
    }));

  test("NEW is pinned at the only fetch: a merge during the run is not installed", () =>
    withWorld({}, async (w) => {
      const pinned = w.push(migration("20261204000000_add"));
      const scratch = path.join(w.base, "late");
      w.knob(
        "on-stop",
        `[[ -e ${scratch} ]] && exit 0; "$SHIM_REAL_GIT" clone -q ${w.remote} ${scratch} && cd ${scratch} && echo late >late.txt && "$SHIM_REAL_GIT" add -A && "$SHIM_REAL_GIT" -c user.name=t -c user.email=t@example.invalid commit -qm late && "$SHIM_REAL_GIT" push -q origin HEAD:main\n`,
      );
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.equal(w.head(), pinned);
      assert.equal(w.stateKey("last-run", "new"), pinned);
      assert.match(r.stdout, new RegExp(`pinned ${pinned}`));
      const afterStop = callsAfter(w.calls().split("\n"), "systemctl --user stop rakazo.service");
      assert.ok(!afterStop.some((l) => /^git\[\w+\] (fetch|pull)/.test(l)));
      const late = sh(w.base, "--git-dir", w.remote, "rev-parse", "main");
      assert.notEqual(late, pinned);
      const next = await w.update();
      assert.equal(next.code, 0, next.all);
      assert.equal(w.head(), late);
    }));

  test("a hand-detached HEAD is reattached after the stop and ends on main", () =>
    withWorld({}, async (w) => {
      w.git("checkout", "-q", "--detach", "HEAD");
      const fresh = w.push(migration("20261204000000_add"));
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.equal(w.branch(), "main");
      assert.equal(w.head(), fresh);
      const calls = w.calls().split("\n");
      assert.ok(!calls.some((l) => /^git\[active\] (merge|switch|checkout|reset) /.test(l)));
      assert.ok(calls.some((l) => /^git\[inactive\] switch -q main/.test(l)));
    }));

  test("a detached HEAD that origin/main does not contain exits 3 before the stop", () =>
    withWorld({}, async (w) => {
      w.git("checkout", "-q", "--detach", "HEAD");
      w.commit({ "local.txt": "x" }, "detached local");
      w.push(migration("20261204000000_add"));
      const r = await w.update();
      assert.equal(r.code, 3, r.all);
      assert.ok(!w.calls().includes("systemctl --user stop"));
    }));

  test("install changing a tracked file is undone, named, and the next run's preflight passes", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("install-touch");
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /install changed tracked files: README.md \(restored\)/);
      assert.equal(w.git("status", "--porcelain", "--untracked-files=no"), "");
      w.unknob("install-touch");
      assert.equal((await w.update()).code, 0);
    }));

  test("a tracked path with a space that install changes is restored as one path", () =>
    withWorld({}, async (w) => {
      w.commit({ "docs/a b.md": "doc\n" });
      w.git("push", "-q", "origin", "main");
      w.push(migration("20261204000000_add"));
      w.knob("install-touch", "docs/a b.md");
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /install changed tracked files: docs\/a b.md \(restored\)/);
      assert.equal(w.git("status", "--porcelain", "--untracked-files=no"), "");
    }));

  test("after a cut-off run, a failed fast-forward keeps the mark and exits 9 without a start", () =>
    withWorld({}, async (w) => {
      w.commit(migration("20261204000000_add"));
      w.git("push", "-q", "origin", "main");
      mkdirSync(w.state, { recursive: true });
      writeFileSync(path.join(w.state, "deps-untrusted"), `old=${w.old}\nnew=${w.head()}\nat=x\n`);
      w.push(migration("20261205000000_add"));
      w.knob("merge-fail");
      const r = await w.update();
      assert.equal(r.code, 9, r.all);
      assert.equal(w.starts(), 0);
      assert.equal(w.head(), w.old);
      assert.equal(w.stateKey("deps-untrusted", "old"), w.old);
      assert.match(lastLine(r.stdout), /^RAKAZO IS DOWN: dependencies do not match the code/);
    }));

  test("the scripts run from a private copy: NEW rewriting them mid-run changes nothing", () =>
    withWorld({}, async (w) => {
      const broken = (name) => `#!/usr/bin/env bash\nexit 99 # ${name}${" pad".repeat(500)}\n`;
      w.push({
        "scripts/self-host/update-vm.sh": broken("update"),
        "scripts/self-host/lib.sh": broken("lib"),
      });
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /^rakazo update: OK/m);
      assert.ok(
        r.stdout.includes(path.join(w.state, "")),
        "the run log lives in the state directory",
      );
    }));
});

describe("T1: deferral picture", { concurrency: 4 }, () => {
  test("the summary names the new ordinary migration as applied at start and the new deferred one as held back", () =>
    withWorld({}, async (w) => {
      w.push({ ...migration("20261204000000_add"), ...migration(DEFERRED, true) });
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, new RegExp(`held back: ${DEFERRED} \\(applies at the next start`));
      assert.match(
        r.stdout,
        /applied at start: 20261204000000_add \(_prisma_migrations after the start\)$/m,
      );
      assert.ok(!/applies at start/.test(r.stdout), "the plan line is replaced after the start");

      // The next update applies its own new migration and the one held by the earlier run.
      w.push(migration("20261205000000_more"));
      const next = await w.update();
      assert.equal(next.code, 0, next.all);
      assert.match(next.stdout, /held back: none/);
      assert.match(
        next.stdout,
        new RegExp(`applied at start: (${DEFERRED},20261205000000_more|20261205000000_more,${DEFERRED}) \\(`),
      );
      assert.deepEqual(
        w.db("applied").sort(),
        ["20260101000000_init", "20261204000000_add", DEFERRED, "20261205000000_more"].sort(),
      );
    }));

  test("a failed start leaves the pre-start plan of what the start applies", () =>
    withWorld({}, async (w) => {
      w.push({ ...migration("20261204000000_add"), ...migration(DEFERRED, true) });
      w.knob("web-broken", 99);
      const r = await w.update();
      assert.equal(r.code, 7, r.all);
      assert.match(r.stdout, new RegExp(`held back: ${DEFERRED} `));
      assert.match(r.stdout, /applies at start: 20261204000000_add \(plan before the stop\)$/m);
    }));

  test("the query runs inside the container, read-only, with no URL; no deferred table means nothing due", () =>
    withWorld({}, async (w) => {
      writeFileSync(path.join(w.shim, "db/tables"), "false true\n");
      w.push(migration("20261204000000_add"));
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /applied at start: 20261204000000_add \(_prisma_migrations after the start\)/);
      const sql = readOr(path.join(w.shim, "sql.log"));
      assert.match(sql, /SET TRANSACTION READ ONLY/);
      assert.ok(!sql.includes('_deferred_migrations" WHERE') && !sql.includes("postgres://"));
      assert.ok(w.calls().includes("exec -T postgres sh -c"));
      assert.ok(!w.calls().includes("postgres://"));
    }));

  test("a fresh database is named in the summary", () =>
    withWorld({}, async (w) => {
      writeFileSync(path.join(w.shim, "db/tables"), "false false\n");
      w.push(migration("20261204000000_add"));
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /fresh database: every migration applies at the start/);
    }));

  test("a failing query exits 2 before the stop", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("psql-fail");
      const r = await w.update();
      assert.equal(r.code, 2, r.all);
      assert.ok(!w.calls().includes("systemctl --user stop"));
    }));
});

describe("T1: failures after the stop", { concurrency: 4 }, () => {
  for (const knob of ["dump-empty", "dump-fail", "restore-list-fail"]) {
    test(`${knob}: exit 4, no partial file, one start on OLD`, () =>
      withWorld({}, async (w) => {
        // An earlier run's dump, so the first-run check does not read the bootstrap dump.
        const earlier = "rakazo-20261201T000000Z-aaaaaaaaa.dump";
        writeFileSync(path.join(w.backups, earlier), "PGDMP-earlier\n");
        w.push(migration("20261204000000_add"));
        w.knob(knob);
        const r = await w.update();
        assert.equal(r.code, 4, r.all);
        assert.equal(w.head(), w.old);
        assert.equal(w.starts(), 1);
        const dumps = readdirSync(w.backups).filter(
          (f) => f.startsWith("rakazo-") || f.includes("partial"),
        );
        assert.deepEqual(dumps, [earlier]);
        assert.match(r.stdout, /restarted without a fresh backup; previous dump: /);
      }));
  }

  test("a held deferred migration in the old tree and no dump this run: the trap refuses to start (exit 10)", () =>
    withWorld({}, async (w) => {
      w.commit(migration(DEFERRED, true));
      w.git("push", "-q", "origin", "main");
      w.setDb("seen", [DEFERRED]);
      w.push(migration("20261205000000_add"));
      w.knob("dump-fail");
      const r = await w.update();
      assert.equal(r.code, 10, r.all);
      assert.equal(w.starts(), 0);
      assert.match(
        lastLine(r.stdout),
        /^RAKAZO IS DOWN: a start would apply held deferred migration\(s\) 20261204000000_drop_x/,
      );
      assert.ok(w.stateFile("down-since"));
      assert.deepEqual(w.db("applied"), ["20260101000000_init"]);
    }));

  test("a unit already down before the run stays down on exit 4, and says so", () =>
    withWorld({}, async (w) => {
      w.setUnit("inactive");
      w.push(migration("20261204000000_add"));
      w.knob("dump-fail");
      const r = await w.update();
      assert.equal(r.code, 4, r.all);
      assert.equal(w.starts(), 0);
      assert.match(lastLine(r.stdout), /^RAKAZO IS DOWN: the unit was not running before this run/);
      assert.ok(w.stateFile("down-since"));
    }));

  test("a changed Postgres container after the stop exits 4, never runs a new one", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("pg-id-after-stop");
      const r = await w.update();
      assert.equal(r.code, 4, r.all);
      assert.ok(!/^docker run/m.test(w.calls()));
      assert.equal(w.unitState(), "active");
    }));

  test("the unit's own lingering listener gets the unit-scoped kill, then the update succeeds", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("linger-after-stop");
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(w.calls(), /systemctl --user kill --signal=SIGKILL rakazo.service/);
      // KillMode=mixed: the kill exits non-zero with this message, and that is not a failure.
      assert.match(r.log, /Failed to send signal SIGKILL to auxiliary processes: Invalid argument/);
      assert.ok(!r.stdout.includes("Failed to send signal"), r.stdout);
    }));

  test("a foreign listener after the stop: exit 6, no start, RAKAZO IS DOWN", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("foreign-after-stop");
      const r = await w.update();
      assert.equal(r.code, 6, r.all);
      assert.equal(w.starts(), 0);
      assert.match(lastLine(r.stdout), /^RAKAZO IS DOWN: a port is still held/);
      assert.ok(w.stateFile("down-since"));
    }));

  test("a port taken after the stop's check (during install): exit 6 before any start, RAKAZO IS DOWN", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("foreign-on-install");
      const r = await w.update();
      assert.equal(r.code, 6, r.all);
      assert.equal(w.starts(), 0);
      assert.ok(
        !callsAfter(w.calls().split("\n"), "systemctl --user stop rakazo.service").some((l) =>
          /systemctl --user (re)?start/.test(l),
        ),
      );
      assert.match(
        r.stdout,
        /a port was taken after the stop, before the start:\n {2}port 5173 pid 999/,
      );
      assert.match(lastLine(r.stdout), /^RAKAZO IS DOWN: a port was taken after the stop/);
      assert.equal(w.stateKey("down-since", "code"), "6");
    }));

  for (const [how, onStart] of [
    [
      "dev.mjs's journal line",
      'touch "$SHIM_STATE/knobs/foreign" "$SHIM_STATE/knobs/moved-ports"\n',
    ],
    [
      "the unit's listeners alone",
      'touch "$SHIM_STATE/knobs/foreign" "$SHIM_STATE/knobs/moved-ports"\nsed -i "/Open https/d" "$SHIM_STATE/journal"\n',
    ],
  ]) {
    test(`dev.mjs moving off the default ports (seen from ${how}): the unit is stopped at once, exit 6`, () =>
      withWorld({}, async (w) => {
        w.push(migration("20261204000000_add"));
        w.knob("on-start", onStart);
        // The 8 s deadline would end in exit 7 if the move were not caught.
        const r = await w.update();
        assert.equal(r.code, 6, r.all);
        assert.equal(w.starts(), 1);
        assert.equal(w.unitState(), "inactive");
        const afterStart = callsAfter(
          w.calls().split("\n"),
          "systemctl --user restart rakazo.service",
        );
        assert.ok(
          afterStart.includes("systemctl --user stop rakazo.service"),
          afterStart.join("\n"),
        );
        assert.match(r.stdout, /dev\.mjs moved to (web port 5183|port\(s\) 5183,3110,7101)/);
        assert.match(
          lastLine(r.stdout),
          /^RAKAZO IS DOWN: a port was taken after the stop \(5173 \(pid 999/,
        );
        assert.equal(w.stateKey("down-since", "code"), "6");
      }));
  }

  test("a different Serve reading after the start exits 7", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("serve-changed");
      const r = await w.update();
      assert.equal(r.code, 7, r.all);
      assert.match(r.stdout, /serve differs from before the stop/);
      assert.ok(!w.calls().includes("FORBIDDEN"));
    }));

  test("the unit failing after the start exits 8 with filtered journal lines", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("start-result", "failed");
      const r = await w.update();
      assert.equal(r.code, 8, r.all);
      assert.match(r.stdout, /Error: the dev server failed/);
      assert.match(lastLine(r.stdout), /^RAKAZO IS DOWN:/);
    }));

  test("a crash on NEW with Restart=on-failure: one start only, exit 8, the held migration still held", () =>
    withWorld({}, async (w) => {
      w.push(migration(DEFERRED, true));
      w.knob("start-result", "failed");
      const r = await w.update();
      assert.equal(r.code, 8, r.all);
      assert.equal(w.starts(), 1, "systemd's own restart never ran");
      // Exit 8 comes from the failed unit itself, not from the smoke deadline running out.
      assert.match(r.stdout, /checks\s+unit failed ✗/);
      assert.ok(!/unit not active \(/.test(r.stdout), r.stdout);
      assert.ok(!w.calls().includes("AUTO-RESTART"));
      assert.deepEqual(w.db("seen"), [DEFERRED]);
      assert.ok(!w.db("applied").includes(DEFERRED));
      assert.match(lastLine(r.stdout), /^RAKAZO IS DOWN:/);
      // The start ran under the runtime Restart=no drop-in, which is gone again afterwards.
      const calls = w.calls().split("\n");
      const reload = calls.indexOf("systemctl --user daemon-reload");
      assert.ok(reload >= 0 && reload < calls.indexOf("systemctl --user restart rakazo.service"));
      assert.equal(calls.lastIndexOf("systemctl --user daemon-reload") > reload, true);
      assert.ok(!existsSync(path.join(w.base, "run/systemd/user/rakazo.service.d")));
      assert.equal(readOr(path.join(w.shim, "restart.loaded")).trim(), "on-failure");
    }));

  test("if the Restart=no drop-in cannot be loaded, systemd's pending restart is caught and the unit stopped: exit 8", () =>
    withWorld({}, async (w) => {
      w.push(migration(DEFERRED, true));
      w.knob("start-result", "failed");
      w.knob("daemon-reload-fail");
      const r = await w.update();
      assert.equal(r.code, 8, r.all);
      assert.equal(w.starts(), 1);
      assert.ok(!w.calls().includes("AUTO-RESTART"));
      assert.ok(!/unit not active \(/.test(r.stdout), r.stdout);
      assert.equal(w.unitState(), "inactive");
      assert.ok(!w.db("applied").includes(DEFERRED));
      assert.match(r.stdout, /systemd restarted the unit after the start/);
      assert.match(
        lastLine(r.stdout),
        /^RAKAZO IS DOWN: the unit crashed after the start and systemd restarted it/,
      );
    }));

  test("a restart systemd already ran (NRestarts grew, unit active again) is caught too: stopped, exit 8", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("start-fail-once");
      w.knob("daemon-reload-fail");
      w.knob("restart-after", 2);
      const r = await w.update();
      assert.equal(r.code, 8, r.all);
      assert.equal(w.starts(), 2);
      assert.equal(w.unitState(), "inactive");
      assert.match(r.stdout, /systemd restarted the unit after the start/);
      assert.match(lastLine(r.stdout), /^RAKAZO IS DOWN:/);
    }));

  test("install failing on NEW rolls back to OLD automatically: exit 5 after one start", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("install-fail", 1);
      const r = await w.update();
      assert.equal(r.code, 5, r.all);
      assert.equal(w.head(), w.old);
      assert.equal(w.branch(), "main");
      assert.equal(w.starts(), 1);
      const calls = callsAfter(w.calls().split("\n"), "pnpm install --frozen-lockfile");
      assert.deepEqual(
        calls.filter((l) => /^pnpm/.test(l)),
        ["pnpm install --frozen-lockfile", "pnpm install --frozen-lockfile", "pnpm db:generate"],
      );
    }));

  test("the exit-5 path reports the old code's failing smoke (7) and failing unit (8)", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("install-fail", 1);
      w.knob("web-broken", 99);
      assert.equal((await w.update()).code, 7);
      w.unknob("web-broken");
      w.knob("install-fail", 1);
      w.knob("start-result", "failed");
      assert.equal((await w.update()).code, 8);
    }));

  for (const knob of ["install-fail", "generate-fail"]) {
    test(`${knob} on NEW and twice on OLD: exit 9, never started`, () =>
      withWorld({}, async (w) => {
        w.push(migration("20261204000000_add"));
        w.knob(knob, 3);
        const r = await w.update();
        assert.equal(r.code, 9, r.all);
        assert.ok(
          !callsAfter(w.calls().split("\n"), "systemctl --user stop rakazo.service").some((l) =>
            /systemctl --user (re)?start/.test(l),
          ),
        );
        assert.equal(w.head(), w.old);
        assert.equal(w.branch(), "main");
        assert.ok(w.stateFile("deps-untrusted") && w.stateFile("down-since"));
        assert.match(lastLine(r.stdout), /^RAKAZO IS DOWN: dependencies do not match the code/);
      }));
  }

  test("SIGTERM during install: exit 9; the next run continues from the first OLD and holds NEW's deferred migration", () =>
    withWorld({}, async (w) => {
      const fresh = w.push(migration(DEFERRED, true));
      w.knob("install-hang");
      const r = await w.update([], {
        onSpawn: (child) =>
          vi_waitFor(() => existsSync(path.join(w.shim, "install-started")), 10000).then(() =>
            child.kill("SIGTERM"),
          ),
      });
      assert.equal(r.code, 9, r.all);
      assert.equal(w.starts(), 0);
      assert.equal(w.head(), fresh, "the tree was left on NEW");
      assert.equal(w.stateKey("deps-untrusted", "old"), w.old);
      w.unknob("install-hang");
      w.setUnit("inactive");
      const next = await w.update();
      assert.equal(next.code, 0, next.all);
      assert.equal(w.stateKey("last-run", "old"), w.old);
      assert.match(next.stdout, new RegExp(`held back: ${DEFERRED}`));
      assert.ok(!w.stateFile("deps-untrusted"));
      assert.equal(w.starts(), 1);
      const back = await w.rollback();
      assert.equal(back.code, 0, back.all);
      assert.equal(w.head(), w.old);
    }));
});

describe("T1: Serve when the unit was down before the run", { concurrency: 4 }, () => {
  test("after exit 10 (Serve off while down), the next update compares with what the unit sets: exit 0", () =>
    withWorld({}, async (w) => {
      w.commit(migration(DEFERRED, true));
      w.git("push", "-q", "origin", "main");
      w.setDb("seen", [DEFERRED]);
      w.push(migration("20261205000000_add"));
      w.knob("dump-fail");
      assert.equal((await w.update()).code, 10);
      assert.equal(
        readOr(path.join(w.shim, "serve")).trim(),
        "off",
        "the plain stop turned Serve off",
      );
      w.unknob("dump-fail");
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /serve: as the unit sets it \(the unit was down before the run\) ✓/);
      assert.ok(!w.stateFile("down-since"));
    }));

  test("a rollback after exit 8 left the unit failed: exit 0, not a Serve mismatch", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("start-result", "failed");
      assert.equal((await w.update()).code, 8);
      w.unknob("start-result");
      const back = await w.rollback();
      assert.equal(back.code, 0, back.all);
      assert.equal(w.head(), w.old);
      assert.match(back.stdout, /serve: as the unit sets it/);
    }));

  test("the unit was down and the start points Serve elsewhere: still exit 7", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.setUnit("inactive");
      writeFileSync(path.join(w.shim, "serve"), "off\n");
      w.knob("serve-changed");
      const r = await w.update();
      assert.equal(r.code, 7, r.all);
      assert.match(r.stdout, /serve is not what the unit sets/);
    }));

  test("the unit was active: the reading before the stop is compared as it is (a hand-made extra entry must stay)", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      // Serve off for 5173 although the unit runs: the start turns it on, which differs.
      writeFileSync(path.join(w.shim, "serve"), "off\n");
      const r = await w.update();
      assert.equal(r.code, 7, r.all);
      assert.match(r.stdout, /serve differs from before the stop/);
    }));
});

describe("T1: smoke checks", { concurrency: 4 }, () => {
  test("a worker heartbeat older than the start fails the update", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("stale-heartbeat");
      const r = await w.update();
      assert.equal(r.code, 7, r.all);
      assert.match(r.stdout, /worker heartbeat ✗/);
    }));

  test("no process with cwd apps/worker in the unit fails, even with a fresh heartbeat and api/supervisor running", () =>
    withWorld({ worker: false }, async (w) => {
      w.push(migration("20261204000000_add"));
      const r = await w.update();
      assert.equal(r.code, 7, r.all);
      assert.match(r.stdout, /worker process \(cwd apps\/worker in rakazo.service\) ✗/);
    }));

  test("another worker on the VM makes the heartbeat not conclusive", () =>
    withWorld({ otherWorker: true }, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("stale-heartbeat");
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /heartbeat ⚠ not conclusive \(another worker on this VM\)/);
    }));

  test("a worker whose comm is MainThread (as Node names it) passes the smoke test", () =>
    withWorld({}, async (w) => {
      assert.equal(readFileSync(path.join(w.proc, "104", "comm"), "utf8"), "MainThread\n");
      w.push(migration("20261204000000_add"));
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /worker process ✓ heartbeat ✓/);
    }));

  test("sh and pnpm-native wrappers in apps/worker beside the node worker change nothing", () =>
    withWorld({ wrappers: true }, async (w) => {
      w.push(migration("20261204000000_add"));
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /worker process ✓ heartbeat ✓/);
    }));

  test("sh and pnpm-native wrappers in apps/worker without a node worker still fail", () =>
    withWorld({ worker: false, wrappers: true }, async (w) => {
      w.push(migration("20261204000000_add"));
      const r = await w.update();
      assert.equal(r.code, 7, r.all);
      assert.match(r.stdout, /worker process \(cwd apps\/worker in rakazo.service\) ✗/);
    }));

  test("a MainThread node worker outside the unit counts as another worker", () =>
    withWorld({ otherWorker: true, wrappers: true }, async (w) => {
      assert.equal(readFileSync(path.join(w.proc, "105", "comm"), "utf8"), "MainThread\n");
      const probe = await w.update(["--probe"]);
      assert.equal(probe.code, 0, probe.all);
      assert.match(probe.stdout, /^other_workers=1 /m);
      w.push(migration("20261204000000_add"));
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /heartbeat ⚠ not conclusive \(another worker on this VM\)/);
    }));

  test("a web listener off loopback fails the ports check", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("web-addr", "0.0.0.0");
      const r = await w.update();
      assert.equal(r.code, 7, r.all);
      assert.match(r.stdout, /port 5173 \(loopback listener in rakazo.service\) ✗/);
    }));

  test("retention keeps the newest N dumps, never the new one, and nothing else", () =>
    withWorld({}, async (w) => {
      w.env.RAKAZO_UPDATE_KEEP_BACKUPS = "2";
      for (const stamp of ["20250101T000000Z", "20250102T000000Z", "20250103T000000Z"]) {
        writeFileSync(path.join(w.backups, `rakazo-${stamp}-aaaaaaaaa.dump`), "old");
        writeFileSync(path.join(w.backups, `rakazo-${stamp}-aaaaaaaaa.meta`), "old");
        execFileSync("touch", [
          "-d",
          stamp.replace(/T.*/, ""),
          path.join(w.backups, `rakazo-${stamp}-aaaaaaaaa.dump`),
        ]);
      }
      writeFileSync(path.join(w.backups, "notes.txt"), "keep");
      w.push(migration("20261204000000_add"));
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      const left = readdirSync(w.backups).sort();
      assert.deepEqual(left.filter((f) => /^rakazo-.*\.dump$/.test(f)).length, 2);
      assert.ok(left.includes("rakazo-20250103T000000Z-aaaaaaaaa.dump"));
      assert.ok(!left.includes("rakazo-20250101T000000Z-aaaaaaaaa.meta"));
      assert.ok(left.includes("notes.txt") && left.includes("bootstrap-20261203T000000Z.dump"));
    }));
});

describe("T1: code-only rollback", { concurrency: 4 }, () => {
  test("a crash at the rollback's start with Restart=on-failure: one start, exit 8, no restart by systemd", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      assert.equal((await w.update()).code, 0);
      w.knob("start-result", "failed");
      const back = await w.rollback();
      assert.equal(back.code, 8, back.all);
      assert.equal(w.starts(), 2, "the update's start and the rollback's");
      assert.ok(!w.calls().includes("AUTO-RESTART"));
      assert.match(
        lastLine(back.stdout),
        /^RAKAZO IS DOWN: the unit failed on the rollback target/,
      );
      assert.ok(!existsSync(path.join(w.base, "run/systemd/user/rakazo.service.d")));
    }));

  test("update → rollback → update → rollback with the remote unchanged", () =>
    withWorld({}, async (w) => {
      const fresh = w.push(migration(DEFERRED, true));
      assert.equal((await w.update()).code, 0);
      assert.deepEqual(w.db("seen"), [DEFERRED]);

      const back = await w.rollback();
      assert.equal(back.code, 0, back.all);
      assert.equal(w.branch(), "main");
      assert.equal(w.head(), w.old);
      assert.equal(w.stateKey("rolled-back", "from"), fresh);
      assert.match(
        back.stdout,
        new RegExp(`forgotten  ${DEFERRED} \\(held back again at the next update\\)`),
      );
      assert.deepEqual(w.db("seen"), [], "forgotten after the stop");
      const calls = w.calls().split("\n");
      assert.ok(!calls.some((l) => /^git\[active\] (merge|switch|checkout|reset) /.test(l)));
      const forget = readOr(path.join(w.shim, "sql.log"))
        .split("----")
        .find((q) => q.includes("DELETE FROM"));
      assert.match(forget, new RegExp(`ANY\\(ARRAY\\['${DEFERRED}'\\]`));

      const refused = await w.update();
      assert.equal(refused.code, 2, refused.all);
      assert.match(refused.stdout, /the commit that was rolled back/);

      const again = await w.update(["--allow-rolled-back"]);
      assert.equal(again.code, 0, again.all);
      assert.match(again.stdout, new RegExp(`held back: ${DEFERRED}`));
      assert.equal(w.head(), fresh);
      assert.equal(w.branch(), "main");
      assert.ok(!w.stateFile("rolled-back"));
      assert.deepEqual(w.db("seen"), [DEFERRED]);
      assert.deepEqual(w.db("applied"), ["20260101000000_init"]);

      const second = await w.rollback();
      assert.equal(second.code, 0, second.all);
      assert.equal(w.head(), w.old);
      assert.deepEqual(
        w.db("applied"),
        ["20260101000000_init"],
        "never applied while HEAD lacked it",
      );
    }));

  test("the rollback is refused once a held-back migration was applied", () =>
    withWorld({}, async (w) => {
      w.push(migration(DEFERRED, true));
      assert.equal((await w.update()).code, 0);
      w.setDb("applied", ["20260101000000_init", DEFERRED]);
      const r = await w.rollback();
      assert.equal(r.code, 2, r.all);
      assert.match(r.stdout, /already applied.*--restore-db/);
      assert.ok(
        !callsAfter(w.calls().split("\n"), "pnpm db:generate").includes(
          "systemctl --user stop rakazo.service",
        ),
      );
    }));

  test("update → rollback → update after a fix was merged needs no flag", () =>
    withWorld({}, async (w) => {
      w.push(migration(DEFERRED, true));
      assert.equal((await w.update()).code, 0);
      assert.equal((await w.rollback()).code, 0);
      const fix = w.push({ "fix.txt": "fixed" });
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.equal(w.head(), fix);
      assert.match(r.stdout, /contains the rolled-back commit/);
      assert.equal(w.stateKey("last-run", "old"), w.old, "an update, not a repair run");
      assert.match(r.stdout, new RegExp(`held back: ${DEFERRED}`));
    }));

  test("the rollback runs from a private copy across reset --keep", () =>
    withWorld({}, async (w) => {
      const good = readFileSync(path.join(w.root, "scripts/self-host/rollback-vm.sh"), "utf8");
      w.commit(
        {
          "scripts/self-host/rollback-vm.sh": `#!/usr/bin/env bash\nexit 99${" #pad".repeat(400)}\n`,
        },
        "broken rollback",
      );
      w.git("push", "-q", "origin", "main");
      const base = w.head();
      w.push({ "scripts/self-host/rollback-vm.sh": good });
      assert.equal((await w.update()).code, 0);
      const r = await w.rollback();
      assert.equal(r.code, 0, r.all);
      assert.equal(w.head(), base);
    }));

  test("a held-back migration applied while the rollback ran: the trap restarts the unchanged tree, exit 2", () =>
    withWorld({}, async (w) => {
      const fresh = w.push(migration(DEFERRED, true));
      assert.equal((await w.update()).code, 0);
      w.knob("on-stop", `echo ${DEFERRED} >>"$SHIM_STATE/db/applied"\n`);
      const r = await w.rollback();
      assert.equal(r.code, 2, r.all);
      assert.match(r.stdout, /applied while the rollback ran/);
      assert.equal(w.head(), fresh);
      assert.equal(w.starts(), 2);
      assert.equal(w.unitState(), "active");
      assert.ok(!r.stdout.includes("RAKAZO IS DOWN"));
    }));

  test("--to without a commit is a usage error", { timeout: 20000 }, () =>
    withWorld({}, async (w) => {
      const r = await w.rollback(["--to"]);
      assert.equal(r.code, 2);
      assert.match(r.stderr, /--to needs a commit/);
      assert.ok(!readdirSync(w.state).some((f) => f.startsWith("run-")), "the copy is removed");
    }),
  );
});

describe("T1: rollback to a commit without a canary", { concurrency: 4 }, () => {
  const MATH = "packages/chat-ui/src/markdown-math.web.tsx";
  const MARKDOWN = "packages/chat-ui/src/markdown.web.tsx";

  // T5 rehearsal, 4 Dec 2026: the newer script copy's canary is not in the older tree.
  test("a canary only newer code has is skipped, and the rollback succeeds", () =>
    withWorld({ files: { [MATH]: null } }, async (w) => {
      const fresh = w.push({ [MATH]: "export {};\n" });
      const up = await w.update();
      assert.equal(up.code, 0, up.all);
      assert.ok(!up.all.includes("SKIP "), "both canaries are in the new tree");
      const back = await w.rollback();
      assert.equal(back.code, 0, back.all);
      assert.equal(w.head(), w.old);
      assert.ok(!existsSync(path.join(w.root, MATH)));
      assert.match(
        back.all,
        /^SKIP \S+markdown-math\.web\.tsx canary skipped: not in this commit$/m,
      );
      assert.ok(!/canary file|none of the/.test(back.all), back.all);
      assert.equal(w.stateKey("rolled-back", "from"), fresh);
    }));

  test("a rollback to a tree with none of the canaries still fails the module graph (exit 7)", () =>
    withWorld({ files: { [MATH]: null, [MARKDOWN]: null } }, async (w) => {
      w.push({ [MATH]: "export {};\n", [MARKDOWN]: "export {};\n" });
      assert.equal((await w.update()).code, 0);
      const back = await w.rollback();
      assert.equal(back.code, 7, back.all);
      assert.match(back.all, /none of the 2 canary files is in --root/);
      assert.equal(w.head(), w.old);
    }));
});

describe("T1: rollback with --restore-db", { concurrency: 4 }, () => {
  const INIT = "20260101000000_init";
  const TIMEZONE = Buffer.from("timezone=UTC").toString("hex");
  const restoreArgs = (stamp) => ["--restore-db", "--yes-lose-writes-since", stamp];
  const sqlLog = (w) => readOr(path.join(w.shim, "sql.log")).split("----");
  const shimDb = (w, name) => existsSync(path.join(w.shim, name));
  // The restore prints the kept database's name for Nat; that is the one place the name appears.
  const assertNoSecretsBesideNames = (text) =>
    assertNoSecrets(text.replace(/sentineldb7f3a_(prerollback|restore)_/g, "<db>_$1_"));
  /** An update holds a deferred migration back, then a manual restart applies it: the case only a
   * restore can roll back. Returns the dump's stamp and the commit the update installed. */
  async function updatedThenApplied(w) {
    const fresh = w.push(migration(DEFERRED, true));
    const r = await w.update();
    assert.equal(r.code, 0, r.all);
    w.setDb("applied", [INIT, DEFERRED]);
    const stamp = /^rakazo-(\d{8}T\d{6}Z)-/.exec(
      path.basename(w.stateKey("last-run", "backup")),
    )[1];
    return { stamp, fresh, calls: w.calls().split("\n").length, starts: w.starts() };
  }

  test("a missing or mismatched --yes-lose-writes-since is refused before any stop", () =>
    withWorld({}, async (w) => {
      const { calls } = await updatedThenApplied(w);
      const missing = await w.rollback(["--restore-db"]);
      assert.equal(missing.code, 2, missing.all);
      assert.match(missing.stderr, /pass --yes-lose-writes-since <the dump's stamp>/);
      const wrong = await w.rollback(restoreArgs("20200101T000000Z"));
      assert.equal(wrong.code, 2, wrong.all);
      assert.match(wrong.stdout, /does not match the dump's stamp/);
      const later = w.calls().split("\n").slice(calls);
      assert.ok(!later.some((l) => /^systemctl --user (stop|kill)/.test(l)), later.join("\n"));
      assert.ok(!later.some((l) => /--exit-on-error/.test(l)));
    }));

  test("restores into a temp database, checks it, swaps it in and keeps the previous one", () =>
    withWorld({}, async (w) => {
      writeFileSync(path.join(w.shim, "db", "settings"), `${TIMEZONE}\n`);
      const { stamp, fresh, calls } = await updatedThenApplied(w);
      const r = await w.rollback(restoreArgs(stamp));
      assert.equal(r.code, 0, r.all);
      assert.equal(w.head(), w.old);
      assert.equal(w.branch(), "main");
      assert.equal(w.stateKey("rolled-back", "from"), fresh);
      assert.deepEqual(w.db("applied"), [INIT], "the database from before the update");
      assert.deepEqual(w.db("seen"), []);
      assert.deepEqual(w.db("settings"), [TIMEZONE], "the dump's database settings are set again");
      assert.ok(shimDb(w, "db-keep") && !shimDb(w, "db-tmp"));
      assert.deepEqual(readOr(path.join(w.shim, "db-keep/applied")).split("\n").filter(Boolean), [
        INIT,
        DEFERRED,
      ]);
      const keep = /sentineldb7f3a_prerollback_\d{8}T\d{6}Z/.exec(r.stdout)?.[0];
      assert.ok(keep, r.stdout);
      assert.ok(r.stdout.includes(`DROP DATABASE "${keep}";`));
      assert.ok(!sqlLog(w).some((q) => q.includes("DROP DATABASE")), "nothing is dropped");
      assert.ok(readdirSync(w.backups).some((f) => /^pre-rollback-.*\.dump$/.test(f)));
      const later = w.calls().split("\n").slice(calls);
      const at = (pattern) => later.findIndex((line) => pattern.test(line));
      assert.ok(at(/^systemctl --user stop/) < at(/pg_dump/));
      assert.ok(at(/pg_dump/) < at(/--exit-on-error/));
      assert.ok(at(/--exit-on-error/) < at(/^git\[inactive\] reset/));
      assert.ok(at(/^git\[inactive\] reset/) < at(/^systemctl --user restart/));
      assert.equal(later.filter((l) => /^systemctl --user (re)?start/.test(l)).length, 1);
      assert.ok(!later.some((l) => /FORBIDDEN|^docker run/.test(l)));
      assertNoSecretsBesideNames(r.all);
    }));

  test("a temp database that does not match the .meta is dropped; the live one is untouched and restarted", () =>
    withWorld({}, async (w) => {
      const { stamp, fresh, starts } = await updatedThenApplied(w);
      w.knob("verify-mismatch");
      const r = await w.rollback(restoreArgs(stamp));
      assert.equal(r.code, 4, r.all);
      assert.match(r.stdout, /does not match the dump's \.meta \(differing lines: owner 1\)/);
      assert.deepEqual(w.db("applied"), [INIT, DEFERRED]);
      assert.ok(!shimDb(w, "db-tmp") && !shimDb(w, "db-keep"));
      assert.ok(sqlLog(w).some((q) => q.includes("WITH (FORCE)', :'tmp')")));
      assert.ok(!sqlLog(w).some((q) => q.includes("RENAME")));
      assert.equal(w.head(), fresh);
      assert.equal(w.starts(), starts + 1);
      assert.equal(w.unitState(), "active");
      assert.ok(!r.stdout.includes("RAKAZO IS DOWN"));
      assertNoSecrets(r.all);
    }));

  test("a failed second rename renames the live database back, drops the temp one and restarts", () =>
    withWorld({}, async (w) => {
      const { stamp, fresh, starts } = await updatedThenApplied(w);
      w.knob("rename2-fail");
      const r = await w.rollback(restoreArgs(stamp));
      assert.equal(r.code, 4, r.all);
      assert.match(r.stdout, /renamed the previous database back/);
      assert.deepEqual(w.db("applied"), [INIT, DEFERRED]);
      assert.ok(!shimDb(w, "db-tmp") && !shimDb(w, "db-keep"));
      assert.ok(sqlLog(w).some((q) => q.includes("RENAME TO %I', :'keep', :'db')")));
      assert.equal(w.head(), fresh);
      assert.equal(w.starts(), starts + 1);
      assert.equal(w.unitState(), "active");
    }));

  test("when renaming back fails too, nothing is dropped and the unit stays down (exit 11)", () =>
    withWorld({}, async (w) => {
      const { stamp, starts } = await updatedThenApplied(w);
      w.knob("rename2-fail");
      w.knob("revert-fail");
      const r = await w.rollback(restoreArgs(stamp));
      assert.equal(r.code, 11, r.all);
      assert.match(lastLine(r.stdout), /^RAKAZO IS DOWN: no database has the live name/);
      assert.ok(shimDb(w, "db-tmp") && shimDb(w, "db-keep"));
      assert.ok(!sqlLog(w).some((q) => q.includes("DROP DATABASE")));
      assert.equal(w.starts(), starts);
      assert.ok(w.stateFile("down-since"));
      assertNoSecretsBesideNames(r.all);
    }));

  test("catalog snapshots and dump lists of megabytes do not trip pipefail", () =>
    withWorld({}, async (w) => {
      w.knob("catalog-long");
      w.knob("restore-list-long");
      const { stamp } = await updatedThenApplied(w);
      w.knob("verify-mismatch");
      const mismatch = await w.rollback(restoreArgs(stamp));
      assert.equal(mismatch.code, 4, mismatch.all);
      assert.match(mismatch.stdout, /differing lines: owner 1\)/);
      w.unknob("verify-mismatch");
      const r = await w.rollback(restoreArgs(stamp));
      assert.equal(r.code, 0, r.all);
      assert.deepEqual(w.db("applied"), [INIT]);
    }));
});

// ---------------------------------------------------------------------------------------------
// T1 on real Postgres: the SQL the shims above only pattern-match, run by real-postgres.test.sh in
// each scratch container named in RAKAZO_SELF_HOST_TEST_PG_CONTAINER (README "Tests").

const PG_CONTAINERS = (process.env.RAKAZO_SELF_HOST_TEST_PG_CONTAINER ?? "")
  .split(/\s+/)
  .filter(Boolean);
const PG_SKIP = PG_CONTAINERS.length
  ? false
  : 'set RAKAZO_SELF_HOST_TEST_PG_CONTAINER to a scratch Postgres container (README "Tests")';

describe("T1: snapshot and restore on real Postgres", () => {
  for (const container of PG_CONTAINERS.length ? PG_CONTAINERS : ["none"]) {
    for (const mode of ["stock", "public-owned"]) {
      test(`${container}: ${mode}`, { skip: PG_SKIP, timeout: 120_000 }, async () => {
        const work = mkdtempSync(path.join(os.tmpdir(), "self-host-pg-"));
        try {
          const { stdout } = await promisify(execFile)(
            "bash",
            [path.join(HERE, "real-postgres.test.sh"), container, work, mode],
            { encoding: "utf8" },
          ).catch((error) => {
            const log = readOr(path.join(work, "run.log"));
            assert.fail(`${error.stderr}${error.stdout}\nrun log:\n${log}`);
          });
          assert.match(stdout, new RegExp(`^ok ${mode}$`, "m"));
        } finally {
          rmSync(work, { recursive: true, force: true });
        }
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------
// T3: what the scripts rely on in upstream code. A merge that moves any of it fails here first.

const REPO = path.resolve(HERE, "../..");
const repoFile = (file) => readFileSync(path.join(REPO, file), "utf8");
const includes = (file, ...needles) => {
  const text = repoFile(file);
  for (const needle of needles)
    assert.ok(text.includes(needle), `${file} no longer contains ${needle}`);
};

describe("T3: contract pins", () => {
  test("dev.mjs: ports, port choice, settings precedence, migrate on every start, Serve toggle", () => {
    includes(
      "scripts/dev.mjs",
      "const DEFAULT_PORTS = { web: 5173, api: 3100, supervisor: 7091 };",
      'if (!setting("WEB_PORT") && !setting("API_PORT")) {\n  ports = await choosePorts();',
      "const setting = (name) => process.env[name] ?? fileEnv[name];",
      'runPnpm(["db:migrate"]',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source text to find, not a template
      'run(cli, ["serve", `--https=${webPort}`, "off"]);',
      'process.on("exit", () => tailnet.stop());',
      // The moved-ports check (lib.sh ports_moved): the block step, and the "Open" line naming
      // the web port dev.mjs chose.
      "const PORT_STEP = 10;",
      "for (let block = 0; block < 50; block += 1) {",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source text to find, not a template
      "origin: `https://${host}:${webPort}`,",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source text to find, not a template
      "if (tailnet) log(`Open ${tailnet.origin} from any device on your tailnet`);\nelse if (ports) log(`Open http://127.0.0.1:${ports.web}`);",
      'migrationNames("origin/main")',
      // Branch-database pruning drops only databases with its comment, so a kept
      // <db>_prerollback_<stamp> from rollback-vm.sh --restore-db is left alone.
      "FROM pg_database d JOIN pg_shdescription c ON c.objoid = d.oid\n        WHERE c.description LIKE $1 || '%'",
      'const runWith = setting("RAKAZO_DEV_RUN_WITH")',
      'const url = setting("DATABASE_URL");\n  const migrationUrl = setting("DATABASE_MIGRATION_URL") || url;',
    );
  });

  test("dev.mjs: the managed container's name, database and POSTGRES_* environment", () => {
    includes(
      "scripts/dev.mjs",
      'container: "rakazo-dev-postgres"',
      'database: "rakazo"',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source text to find, not a template
      "`POSTGRES_USER=${MANAGED.owner}`",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source text to find, not a template
      "`POSTGRES_DB=${MANAGED.database}`",
    );
    const pkg = JSON.parse(repoFile("package.json"));
    assert.ok(pkg.scripts["db:generate"] && pkg.scripts["db:migrate"] && pkg.scripts.dev);
  });

  test("deferred migrations: marker, log line, first-sighting insert and the forget statement", () => {
    includes(
      "packages/db/src/database/deferred-migrations.ts",
      'export const DEFERRED_MIGRATION_MARKER = "-- deferred";',
      ".startsWith(\n          DEFERRED_MIGRATION_MARKER,",
      "Holding back until the next migration run: ",
      'INSERT INTO "_deferred_migrations" (name) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING RETURNING name',
      'DELETE FROM "_deferred_migrations" WHERE name = ANY($1)',
      "SELECT to_regclass('_prisma_migrations') IS NOT NULL",
      "WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL",
    );
  });

  test("health endpoints, the worker heartbeat file and the bind defaults", () => {
    includes("apps/api/src/http/health.ts", 'app.get("/ready"', 'app.get("/health"');
    includes("apps/api/src/env.ts", 'apiHost: source.API_HOST ?? "127.0.0.1"');
    includes("infra/sandboxes/supervisor/src/routes.ts", 'app.get("/health"');
    includes(
      "infra/sandboxes/supervisor/src/index.ts",
      "Number(process.env.SUPERVISOR_PORT ?? 7091)",
      'process.env.SUPERVISOR_HOST ?? "127.0.0.1"',
    );
    includes(
      "apps/worker/src/health.ts",
      'export const WORKER_HEALTH_FILE = "/tmp/rakazo-worker-health.json";',
      "heartbeat: now",
    );
    includes(
      "apps/web/vite.config.ts",
      'host: process.env.RAKAZO_DEV_HOST ?? rootEnv.RAKAZO_DEV_HOST ?? "127.0.0.1"',
      "strictPort: true",
    );
    includes("apps/web/index.html", '<script type="module" src="/src/main.tsx">');
    for (const canary of CANARIES) assert.ok(existsSync(path.join(REPO, canary)), canary);
  });

  test("worker detection: api, worker and supervisor share one dev command, run in their package directory", () => {
    for (const [dir, rel] of [
      ["apps/worker", "../.."],
      ["apps/api", "../.."],
      ["infra/sandboxes/supervisor", "../../.."],
    ]) {
      const pkg = JSON.parse(repoFile(`${dir}/package.json`));
      assert.equal(pkg.scripts.dev, `node ${rel}/scripts/dev-watch.mjs src/index.ts`, dir);
    }
    const watch = repoFile("scripts/dev-watch.mjs");
    assert.match(
      watch,
      /spawn\(process\.execPath, \[tsxCli, "watch", \.\.\.process\.argv\.slice\(2\)\], \{\n\s+stdio: \["ignore", "inherit", "inherit"\],\n\s*\}\);/,
    );
    assert.ok(!watch.includes("cwd"), "dev-watch.mjs must not change the working directory");
  });
});

describe("env-probe.mjs", () => {
  test("parses .env and systemd environment files without running anything", () => {
    assert.deepEqual(
      parseEnvFile(
        '# c\nexport A=1\nB="two words"\nC=\'x # y\'\nD=plain # comment\n\nE=\n bad line\nF="a\\nb"\n',
      ),
      { A: "1", B: "two words", C: "x # y", D: "plain", E: "", F: "a\nb" },
    );
  });

  test("splits a systemctl show Environment= value with quoting", () => {
    assert.deepEqual(splitWords("A=1 \"B=two words\" C=x\\ y 'D=$z'"), [
      "A=1",
      "B=two words",
      "C=x y",
      "D=$z",
    ]);
  });

  test("tokens never carry a value, and loopback means 127.0.0.0/8, ::1 or localhost", () => {
    const env = {
      DATABASE_URL: "postgres://u:sentinel-pass-7f3a@[::1]:6543/sentineldb7f3a",
      DATABASE_MIGRATION_URL: "postgres://owner:p@[::1]:6543/sentineldb7f3a",
      RAKAZO_DEV_HOST: "127.0.0.2",
      API_HOST: "localhost",
      SUPERVISOR_HOST: "::1",
      WEB_PORT: "5173",
    };
    const { tokens, dbName } = probe((name) => env[name], { expectPort: "6543" });
    assert.equal(dbName, "sentineldb7f3a");
    assert.deepEqual(
      { ...tokens },
      {
        database_url: "set",
        host: "loopback",
        port: "match",
        db: "named",
        migration_url: "same",
        backend: "compose",
        run_with: "unset",
        deployed_migrations: "unset",
        tailnet: "off",
        dev_host: "loopback",
        api_host: "loopback",
        supervisor_host: "loopback",
        web_port: "default",
        api_port: "unset",
        supervisor_port: "unset",
      },
    );
    assertNoSecrets(JSON.stringify(tokens));
    const expected = { backend: "compose", tailnet: "off", devHost: "loopback" };
    assert.deepEqual(refusals(tokens, expected), []);
  });

  test("the managed backend: no DATABASE_URL, and a set RAKAZO_DEV_HOST the config does not expect is refused", () => {
    const { tokens } = probe((name) => ({ RAKAZO_DEV_HOST: "127.0.0.1" })[name]);
    assert.equal(tokens.backend, "managed");
    assert.deepEqual(refusals(tokens, { backend: "managed", tailnet: "off", devHost: "unset" }), [
      "dev_host=loopback: RAKAZO_DEV_HOST does not match the config (unset)",
    ]);
  });
});

// T6 regression: with tailnet=on, tailscaled runs Tailscale Serve listeners on the tailnet
// addresses on our ports, and ss shows no pid for them. They cannot collide with dev.mjs's
// 127.0.0.1 binds, so preflight, the stop's wait, the start's port check and the smoke test
// must all ignore them.
describe("T1: Tailscale Serve listeners on the tailnet addresses", { concurrency: 4 }, () => {
  test("preflight accepts them (no exit 2)", () =>
    withWorld({}, async (w) => {
      w.knob("tailnet-serve");
      const r = await w.update();
      assert.notEqual(r.code, 2, r.all);
      assert.equal(r.code, 0, r.all);
      assert.ok(!r.stdout.includes("listens on"), r.stdout);
    }));

  test("a full update passes the stop's wait, the start's check and the smoke test (exit 0)", () =>
    withWorld({}, async (w) => {
      w.push(migration("20261204000000_add"));
      w.knob("tailnet-serve");
      const r = await w.update();
      assert.equal(r.code, 0, r.all);
      assert.ok(w.calls().includes("systemctl --user stop rakazo.service"), w.calls());
      assert.ok(w.starts() >= 1);
      assert.equal(w.unitState(), "active");
      assert.match(r.stdout, /ports in unit ✓/);
    }));

  // Each later caller on its own: without the filter, "after-stop" fails the stop's wait (exit 6)
  // and "after-start" fails the smoke test's "ports in unit" check (exit 7).
  for (const when of ["after-stop", "after-start"]) {
    test(`appearing ${when.replace("-", " the ")} they do not fail the update (exit 0)`, () =>
      withWorld({}, async (w) => {
        w.push(migration("20261204000000_add"));
        w.knob("tailnet-serve", when);
        const r = await w.update();
        assert.equal(r.code, 0, r.all);
        assert.match(r.stdout, /ports in unit ✓/);
      }));
  }

  test("a foreign loopback listener is still refused alongside them", () =>
    withWorld({}, async (w) => {
      w.knob("tailnet-serve");
      w.knob("foreign");
      const r = await w.update();
      assert.equal(r.code, 2, r.all);
      assert.match(r.stdout, /a process outside rakazo.service listens on 5173/);
      assert.ok(!r.stdout.includes("5173 - ?"), r.stdout);
    }));
});
