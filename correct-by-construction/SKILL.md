---
name: correct-by-construction
description: >-
  Design, refactor, and audit code so critical invariants, authorization gates,
  state transitions, and resource lifecycles are enforced statically by the type
  system and toolchain rather than prose or runtime discipline. Use when
  modeling trust boundaries, authentication or authorization flows, untrusted
  parsers, multi-step state machines, I/O or subprocess chokepoints,
  cross-target policy parity, or recurring defect classes; do not use for
  routine CRUD, visual layout, or speculative wrapper ceremony.
---

# Correct by Construction

Push high-consequence invariants from documentation and runtime checks into types, module boundaries, and static gates so invalid code fails to compile or pass checks before it runs.

Three principles govern every design choice:

1. **Parse, don't validate:** Checking raw input and returning a boolean or unit throws away the proof (*boolean blindness*). Parse once at the boundary into a stronger type that carries the guarantee downstream.
2. **Make illegal states unrepresentable:** Model data so impossible combinations cannot be constructed instead of guarding against them at every call site.
3. **Pit of success (poka-yoke APIs):** Make the shortest, simplest call path safe by default. Bypassing a boundary should require explicit, noisy, greppable opt-in.

Reuse the project's existing primitives, linters, and conventions before introducing a new type.

## Anti-ceremony rules (when NOT to use this)

Type machinery is a tool for killing expensive failure modes, not a style goal. Stop and keep the code plain when any of these apply:

- **No earned risk:** Only add a static primitive where misuse causes meaningful harm (security bypass, data loss, resource leak, protocol corruption, silent cross-target drift) *or* history shows recurring bugs at that boundary.
- **Simple CRUD and internal plumbing:** Do not wrap every identifier, config field, or local helper in single-use newtypes, builders, or speculative typestates.
- **Already enforced mechanically:** Never layer a new wrapper over an invariant the compiler, configured linter, schema, or an existing chokepoint already rejects.
- **Deletable state:** Prefer removing a redundant boolean, merging duplicate logic, or inlining a single-use helper over wrapping tangled state in a typestate.
- **Wrong tool for the invariant:** Complex arithmetic, external service quirks, timing/scale bounds, and distributed interleavings belong to property-based testing (PBT), deterministic simulation (DST), model checking, fuzzing, or mutation testing—not brittle type-level encodings that slow builds and obscure compiler errors.
- **No broad rewrites without need:** Harden high-leverage boundaries incrementally rather than churning an entire codebase for purity.

## Pattern selection

Pick the **smallest** primitive that eliminates the concrete failure mode:

| Failure mode | Pattern | Guarantee & design rule |
| --- | --- | --- |
| Check forgotten downstream (*boolean blindness*) | **Smart constructor & opaque newtype** | Private representation + single fallible constructor (`raw -> Result<Valid>`). Downstream functions accept only `Valid`. |
| Privileged call bypassing auth or policy (*confused deputy*) | **Capability witness (proof token)** | Unforgeable value minted strictly by the verifying gate and required as an argument by the privileged sink. Non-copyable / non-replayable when single-use. |
| Untrusted input reaching a dangerous sink | **Taint / provenance types** | Distinct types for raw vs. sanitized/escaped values across query, path, URL, markup, header, or shell boundaries. |
| Any module reaching global OS, network, or secrets | **Explicit capability handles (OCap / POLA)** | Pass scoped handles (directory, policy-bound client, clock, RNG) down the call graph instead of calling ambient globals. |
| Out-of-order lifecycle calls | **Typestate** | Encode phase as distinct types or type parameters (`Reading -> Writing`); transitions consume the prior handle so stale states cannot be reused. |
| Out-of-order two-party protocol messages | **Session types** | Extend typestate to IPC/RPC/channels so turn order and legal next payloads are typed. Reserve for subtle stateful protocols. |
| Parallel booleans or optionals forming nonsense combos | **Algebraic sum types** | Replace products of booleans/optionals (`A × B`) with mutually exclusive variants (`A + B`) holding only the data valid in each state. |
| Silent fallback when a new variant is added | **Fail-closed enums & exhaustive matching** | Replace raw flags and wildcard catch-alls on security, routing, or disposition enums with exhaustive matches so new variants force an explicit choice. |
| Combining policies accidentally weakens security | **Monotonic policy merge** | Give permission/restriction tiers a strict total order (or lattice) so merges (`max` / join) can only stay equal or tighten, never downgrade. |
| Valid token or index used on the wrong session/container | **Branded / scoped tokens** | Tie handles to a specific owner scope (invariant lifetime/brand when ergonomic; explicit scope-ID verification at the boundary when static branding adds too much noise). |
| Leaked temp files, locks, handles, or orphan tasks | **Scoped guards & structured concurrency** | Bind cleanup to lexical scope exit (disarm explicitly on commit). Attach async child tasks to an owning scope instead of detached fire-and-forget spawning. |
| Forgotten commit, rollback, ack, or reconciliation | **Obligation (linear-ish) types** | Require explicit consumption: mark return values must-use, reject silent discards, and in affine languages assert consumption on teardown in test/debug builds. |
| Callers bypassing a safe wrapper via raw stdlib/SDK | **Canonical chokepoint + static ban** | Funnel risky I/O through one audited module and forbid raw APIs in linter/AST rules with an explicit owner allowlist. |
| Drift between OS backends, clients, or duplicate specs | **Typed IR lowering** | Compile one shared spec into a typed intermediate representation and exhaustively lower it to every target so missing parity breaks compilation. |

For subtle language-specific enforcement traps (sealing, replay prevention, variance, silent discards, negative compile/type tests), load only the reference that applies: [references/rust.md](./references/rust.md), [references/typescript.md](./references/typescript.md), [references/swift.md](./references/swift.md), or [references/kotlin.md](./references/kotlin.md).

## Anti-Goodhart and ratchet discipline

Strict checks change incentives: once a naive path is blocked, authors and agents can satisfy the letter of a rule while breaking its intent. Watch for and close common evasions:

- **Control-flow dodges:** busy-spin or infinite loops bypassing no-panic bans; silent fallback constructors returning weaker defaults (e.g., open redirects, unverified TLS, allow-all schemas).
- **Silent error swallowing:** discarded fallible returns (`let _ =`, `.ok()`, empty `catch`) hiding storage, signal, permission, or cleanup failures.
- **Type dodging:** allocating dummy resources or fabricating placeholder values solely to fill required fields instead of splitting the type.
- **Suppression sprawl:** drive-by permanent lint disables with no reason and no expiry. Prefer self-expiring expectations (`expect` with `reason`) so stale suppressions fail the build.
- **Hollow tests:** negative assertions whose target selector/symbol was renamed (passing vacuously), mocked-away boundaries, or crash-only fuzzers without security/invariant assertions.

Make improvements **ratchets** (one-way gates where debt can only shrink): pair each new chokepoint with a static ban, pin override counts/owners in automated checks, and sweep sibling paths (parallel transports, platforms, scripts, excluded sub-packages) in the same change.

## Workflows

### When building or refactoring

1. **Name the invariant** and the concrete failure if someone violates it. Verify it clears the anti-ceremony bar.
2. **Inspect existing enforcement** (types, private fields, linter config, AST/semantic rules, tests) before adding anything.
3. **Design the minimal boundary:** seal fields/constructors inside the defining module, block accidental copying/mutation of single-use witnesses, and keep secret wrappers redacted in debug/log/serialization output.
4. **Close the bypass:** migrate callers in scope, ban the raw API outside its audited owner if applicable, and attach self-repairing diagnostics pointing callers at the canonical helper.
5. **Verify both directions:** confirm valid callers pass *and* invalid usage is rejected statically (negative compile/type tests). Pair with dynamic tests (PBT, DST, model checking, fuzzing, or mutation testing) for invariants types cannot prove.

### When auditing or reviewing

Stay read-only unless fixes are requested.

1. **Anchor in evidence:** prioritize trust boundaries, state transitions, resource lifecycles, cross-target emitters, and files with repeated bug-fix churn—do not hunt for pattern mismatches in quiet, trivial code.
2. **Check existing protection first:** note what the compiler, types, and static rules already enforce, and probe for bypasses (public fields, accidental `Clone`, raw API calls, un-checked sibling workspaces, lint evasions).
3. **Propose the smallest justified ratchet:** for each real gap, report exact location, concrete failure scenario, evidence, minimal primitive or static rule, complexity tradeoff, and how to verify rejection. Separate concrete defects from optional hardening ideas. Returning no findings is valid when the boundary is already sound.
