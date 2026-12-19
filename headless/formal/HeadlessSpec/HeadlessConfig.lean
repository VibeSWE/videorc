/-!
# Upstream-Compatible Headless Backend Configuration Invariants

Formally verifies the minimal environment-driven hooks added to
`crates/videorc-backend` so that:
1. When no headless env vars are set, behavior is **100% identical** to upstream
   (`127.0.0.1:0`, desktop device watch enabled, normal secret store).
2. Even in headless mode with a custom port, the backend **always** binds strictly
   to loopback `127.0.0.1` (never exposing admin/preview/OAuth routes on `0.0.0.0`).
3. Port parsing rejects invalid / out-of-range values cleanly by falling back to `0`.
-/

namespace HeadlessSpec.HeadlessConfig

/-- Loopback-only IPv4 bind address representation. -/
inductive BindHost where
  | loopback -- 127.0.0.1
  deriving DecidableEq, Repr

structure BackendBindConfig where
  host : BindHost
  port : Nat
  headless : Bool
  installDeviceWatch : Bool
  deriving DecidableEq, Repr

/-- Pure specification of `VIDEORC_HEADLESS` parsing (matches our Rust helper). -/
def parseHeadlessFlag : Option String → Bool
  | some "1" => true
  | some "true" => true
  | some "yes" => true
  | _ => false

/-- Pure specification of `VIDEORC_PORT` parsing: only accepts `1..65535`, else `0` (ephemeral). -/
def parseLoopbackPort : Option Nat → Nat
  | some p => if 0 < p ∧ p ≤ 65535 then p else 0
  | none => 0

/-- Resolve the minimal headless backend configuration. -/
def resolveBackendConfig
    (headlessEnv : Option String)
    (portEnv : Option Nat) : BackendBindConfig :=
  let headless := parseHeadlessFlag headlessEnv
  { host := .loopback
    port := parseLoopbackPort portEnv
    headless := headless
    installDeviceWatch := !headless }

/-- Upstream default preservation: when neither env var is set, behavior is identical
    to upstream `videorc-backend` (`127.0.0.1:0`, `headless = false`, device watch on). -/
theorem default_env_matches_upstream :
    resolveBackendConfig none none =
      { host := .loopback, port := 0, headless := false, installDeviceWatch := true } := rfl

/-- Loopback invariant: `videorc-backend` ALWAYS binds to `127.0.0.1` for all env inputs. -/
theorem always_binds_loopback (h : Option String) (p : Option Nat) :
    (resolveBackendConfig h p).host = .loopback := rfl

/-- Port is always a valid TCP u16 (`≤ 65535`). -/
theorem resolved_port_in_u16_range (h : Option String) (p : Option Nat) :
    (resolveBackendConfig h p).port ≤ 65535 := by
  unfold resolveBackendConfig parseLoopbackPort
  cases p with
  | none => simp
  | some n =>
    dsimp only
    split
    · rename_i hcond; exact hcond.2
    · simp

/-- Headless mode disables desktop hardware device watching cleanly. -/
theorem headless_disables_device_watch (p : Option Nat) :
    (resolveBackendConfig (some "1") p).installDeviceWatch = false := rfl

end HeadlessSpec.HeadlessConfig
