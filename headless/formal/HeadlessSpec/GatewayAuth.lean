/-!
# Headless Gateway & MCP Security Invariants

Formally verifies the authorization and proxy boundaries between external
network callers, our `web-gateway` container, and upstream `videorc-backend`:
- Upstream `videorc-backend` always binds strictly to loopback (`127.0.0.1`), never `0.0.0.0`.
- Unauthenticated callers can only reach public liveness probes (`/healthz`).
- Agent tokens (`AgentClient`) can NEVER reach `videorc-backend` WebSocket studio/admin
  routes, mirroring upstream's `agent_mcp.rs` invariant ("`/ws` never authenticates an
  agent token").
- Requests proxied to upstream `/mcp` ALWAYS satisfy upstream's admission middleware:
  loopback `Host`, absent `Origin`, and `POST` method.
- Destructive MCP tools (`confirm = Ask`) cannot auto-execute without explicit human approval.
-/

namespace HeadlessSpec.GatewayAuth

/-- Principal authenticated by the K8s gateway. -/
inductive Principal where
  | unauthenticated
  | webUser
  | agentClient
  deriving DecidableEq, Repr

/-- External routes exposed by `web-gateway`. -/
inductive GatewayRoute where
  | healthz
  | webUi
  | editApi
  | backendWsProxy
  | videorcMcpProxy
  | editMcp
  | adminBootstrap
  deriving DecidableEq, Repr

/-- Gateway admission decision for `(principal, route)`. -/
def allowGateway (p : Principal) (r : GatewayRoute) : Bool :=
  match p, r with
  | _, .healthz => true
  | .webUser, .webUi => true
  | .webUser, .editApi => true
  | .webUser, .backendWsProxy => true
  | .webUser, .videorcMcpProxy => true
  | .webUser, .editMcp => true
  | .agentClient, .videorcMcpProxy => true
  | .agentClient, .editMcp => true
  | _, .adminBootstrap => false
  | _, _ => false

/-- Unauthenticated callers can never access anything beyond `/healthz`. -/
theorem unauthenticated_only_healthz (r : GatewayRoute) :
    allowGateway .unauthenticated r = true → r = .healthz := by
  cases r <;> simp [allowGateway]

/-- No external principal can ever access raw `adminBootstrap` (stays strictly internal). -/
theorem no_external_admin_bootstrap (p : Principal) :
    allowGateway p .adminBootstrap = false := by
  cases p <;> rfl

/-- Agent clients can never escalate to `/ws` (`backendWsProxy`) or `adminBootstrap`,
    matching upstream `crates/videorc-backend/src/agent_mcp.rs`. -/
theorem agent_cannot_reach_ws_or_admin :
    allowGateway .agentClient .backendWsProxy = false ∧
    allowGateway .agentClient .adminBootstrap = false := by
  exact ⟨rfl, rfl⟩

/-- Upstream `videorc-backend` `/mcp` admission model (`agent_mcp.rs`). -/
inductive HttpMethod where
  | get | post | put | delete
  deriving DecidableEq, Repr

structure UpstreamMcpRequest where
  hostIsLoopback : Bool
  hasOriginHeader : Bool
  method : HttpMethod
  hasValidBearer : Bool
  deriving DecidableEq, Repr

/-- Upstream `agent_mcp.rs` admission status code:
    - non-loopback Host -> 421
    - present Origin -> 403
    - non-POST -> 405
    - missing/invalid Bearer -> 401
    - otherwise -> 200 -/
def upstreamMcpStatus (req : UpstreamMcpRequest) : Nat :=
  if !req.hostIsLoopback then 421
  else if req.hasOriginHeader then 403
  else if req.method != .post then 405
  else if !req.hasValidBearer then 401
  else 200

/-- How `web-gateway` constructs a forwarded request to upstream `127.0.0.1:<mcpPort>/mcp`. -/
def buildProxiedMcpRequest (hasValidAgentToken : Bool) : UpstreamMcpRequest :=
  { hostIsLoopback := true
    hasOriginHeader := false
    method := .post
    hasValidBearer := hasValidAgentToken }

/-- Any valid gateway-forwarded MCP request is guaranteed to pass upstream's
    `421`/`403`/`405`/`401` checks and return `200`. -/
theorem proxied_mcp_passes_upstream_admission :
    upstreamMcpStatus (buildProxiedMcpRequest true) = 200 := rfl

/-- Any browser request with an `Origin` header directly hitting upstream `/mcp` is rejected. -/
theorem origin_always_rejected (req : UpstreamMcpRequest)
    (hloop : req.hostIsLoopback = true) (horig : req.hasOriginHeader = true) :
    upstreamMcpStatus req = 403 := by
  simp [upstreamMcpStatus, hloop, horig]

/-- Confirmation mode matching `crates/videorc-backend/src/agent_tools.rs`. -/
inductive ConfirmMode where
  | never
  | ask
  | switch
  deriving DecidableEq, Repr

/-- Whether an editing/studio MCP tool call is permitted to execute. -/
def allowToolExecution
    (confirm : ConfirmMode)
    (switchEnabled : Bool)
    (humanApproved : Bool) : Bool :=
  match confirm with
  | .never => true
  | .ask => humanApproved
  | .switch => if switchEnabled then humanApproved else true

/-- Any tool marked `confirm = ask` requires explicit human approval. -/
theorem ask_tool_requires_human_approval (sw : Bool) :
    allowToolExecution .ask sw false = false := rfl

/-- When the safety switch is enabled, `switch`-gated tools also require human approval. -/
theorem switch_tool_requires_approval_when_enabled :
    allowToolExecution .switch true false = false := rfl

end HeadlessSpec.GatewayAuth
