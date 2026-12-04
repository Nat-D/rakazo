# Self-host scripts (fork only)

Scripts for updating the fork's self-hosted VM safely. The design is in
`docs/plans/self-host-vm-update.md`. So far only the web smoke test exists. The update and
rollback scripts come later.

## Check the web app by hand: `smoke-dev.mjs`

`smoke-dev.mjs` loads the running web dev server's module graph the way a browser does. It catches
the failure from 3 Dec 2026, when the dev server kept running across a `git pull` and the phone got
Vite's `Failed to resolve import` overlay. It needs Node 24 and nothing else: no install, no
database, no systemd.

Run it on the VM, as the user the service runs as, after every restart of the service:

```sh
node scripts/self-host/smoke-dev.mjs --root <checkout>
```

`<checkout>` is the directory the service runs `pnpm dev` from. It defaults to
`$RAKAZO_UPDATE_ROOT`, else the checkout the script is in. The server defaults to
`http://127.0.0.1:5173`. Pass `--base` for another port, which must be on a loopback address.

What it does:

- Fetches `/`, then every `<script type="module">` and everything those import, breadth first:
  static imports, re-exports and `import("…")`, including lazy routes and Vite's pre-bundled
  dependencies.
- Always fetches `/@fs<checkout>/packages/chat-ui/src/markdown-math.web.tsx`, the file whose import
  broke on 3 Dec.
- Fails on any non-2xx answer, or a body containing `Failed to resolve import`,
  `Pre-transform error` or `does the file exist?`. When Vite answers 504 `Outdated Optimize Dep`,
  it retries 3 times, 2 s apart, then starts the whole crawl again from `/` once.
- Read-only. It sends only GET requests to loopback and follows no redirects. It prints one line
  per failing URL with at most 200 characters of the error, never a module body. The crawl also
  warms Vite's caches, so the phone's first load is faster.

Exit codes: `0` passed, `1` a check failed, `2` bad arguments (for example a non-loopback
`--base`).

Options: `--timeout <s>` (overall, default 300), `--request-timeout <s>` (default 60),
`--max-modules <n>` (default 5000; more fails, since it means a runaway crawl),
`--concurrency <n>` (default 8), and `--request-log <file>` (one `<status> <url>` line per
request, mode 0600).

If it fails with `Failed to resolve import` right after an update, the dev server is most likely
running code from before the update. Restart the service (with Nat) and run it again. If it still
fails, the import really is broken at that commit.

## Tests

- **T2** (`self-host.test.mjs`): `node --test scripts/self-host/self-host.test.mjs`. Runs in
  `.github/workflows/self-host.yml` on every pull request and push to `main`.
- **T4** (test lane, a scratch checkout, no Docker): run `pnpm install`, start only
  `pnpm --filter @rakazo/web dev`, then `node scripts/self-host/smoke-dev.mjs --root "$PWD"`. It
  passes. Then stop the dev server, add these two lines to the top of
  `packages/chat-ui/src/markdown-math.web.tsx`, start it again and rerun the smoke test:

  ```ts
  import { bestEffort as missing } from "@rakazo/logging-missing/best-effort";
  void missing;
  ```

  It exits 1 with `Failed to resolve import "@rakazo/logging-missing/best-effort"` against that
  file's URL. The import has to be used: Vite drops a bare `import "…";` of a package that declares
  no side effects, and then nothing fails. Restore the file afterwards.
