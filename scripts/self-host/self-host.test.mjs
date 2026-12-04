// Tests for the self-host scripts (docs/plans/self-host-vm-update.md, section 11). T2 covers
// smoke-dev.mjs against a Node HTTP fixture that answers like Vite's dev server.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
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

const canaryPath = () => `/@fs${root}/${CANARIES[0]}`;

const page = (entry = "/src/main.tsx") => `<!doctype html><html><head>
<script type="module">import { injectIntoGlobalHook } from "/@react-refresh";</script>
<script type="module" src="/@vite/client"></script><script src="/theme.js"></script></head>
<body><div id="root"></div><script type="module" src="${entry}"></script></body></html>`;

const js = (body) => ({ status: 200, type: "text/javascript", body });

// A clean graph using every import form Vite's output contains.
function cleanGraph() {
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
        `import { math } from "${canaryPath()}";`,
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
    [canaryPath()]: js("export const math = 1;"),
    "/src/reexported.ts": js("export const x = 1;"),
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
    assert.match(output, /^smoke-dev: ok, 9 modules/m);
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
