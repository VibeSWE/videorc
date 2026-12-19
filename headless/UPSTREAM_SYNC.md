# Headless Kubernetes Fork — Upstream Sync & Architecture Guide

This branch (`headless-k8s`) keeps upstream `TheOrcDev/videorc` compatibility as a top priority.

## 1. Upstream Diff Surface (Minimized by Construction)

Only **one** existing upstream file is touched:
- `crates/videorc-backend/src/main.rs` (+12/-4 lines):
  1. Adds `mod headless_config;`
  2. Skips Linux/Windows hardware `device_watch::install` when `VIDEORC_HEADLESS=1`
  3. Binds loopback via `headless_config::from_env().socket_addr()` (`127.0.0.1:0` by default — **identical to upstream** when unset) and skips desktop OAuth listener binding when `VIDEORC_HEADLESS=1`.
- `crates/videorc-backend/src/headless_config.rs` (new standalone module, mirrored in Lean 4).

Everything else lives completely isolated under `headless/` (never colliding with upstream `apps/`, `crates/`, `docs/`, or `pnpm-lock.yaml`):
- `headless/formal/` — Lean 4 formal verification suite (`lake build`, zero `sorry`)
- `headless/gateway/` — Auth gateway, Streamable HTTP Edit MCP (`/mcp/edit`), upstream Videorc MCP proxy (`/mcp/videorc`), and FFmpeg EDL renderer
- `headless/web-ui/` — Thin React/Vite fallback editor & frame-annotation UI
- `headless/deploy/` — Multi-stage Dockerfiles + Kubernetes manifests

## 2. Keeping In Sync With Upstream

```bash
git fetch upstream
git checkout headless-k8s
git rebase upstream/main
```

After any rebase, verify all three layers:
```bash
# 1. Lean 4 proofs
(cd headless/formal && lake build)

# 2. Upstream backend minimal patch tests
cargo test -p videorc-backend --bin videorc-backend headless_config

# 3. Gateway + FFmpeg E2E + Thin Web UI build
(cd headless/gateway && pnpm build && pnpm test)
(cd headless/web-ui && pnpm build)
```

## 3. Pushing to Your Own GitHub Fork

Once you've created your fork on GitHub (or logged in with `gh auth login`):
```bash
git remote add origin https://github.com/<your-user>/videorc.git
git push -u origin headless-k8s
```
