# Rust Enforcement Idioms

Load this file only when authoring or auditing concrete type primitives in Rust. Focus on the holes that make naive implementations forgeable or bypassable.

- **Sealing & forgery prevention:**
  - Keep every struct field private when an invariant must hold across calls; a single `pub` field lets any caller construct or mutate past validation.
  - Seal generic marker traits behind a private `mod sealed { pub trait Op {} }` so external crates cannot invent fake tags.
  - Use `PhantomData<fn() -> Op>` (or `fn(Op) -> Op` when invariance is required) instead of `PhantomData<Op>` so zero-sized markers don't accidentally affect `Send`/`Sync`/drop-check variance.
- **Preventing witness replay:**
  - Do **not** derive `Clone` or `Copy` on single-use capability witnesses or post-hook authorization wrappers; consume them by value (`self`).
  - If a witness owns validated arguments (e.g., post-policy tool args), keep them private and expose read-only getters so hooks or callers cannot mutate after approval.
- **Approximating linear types (Rust is affine):**
  - Annotate witnesses, guards, transitions, and policy dispositions with `#[must_use = "..."]`.
  - Pair with `unused_must_use = "deny"`, `clippy::let_underscore_must_use`, `clippy::unused_result_ok` (blocks `.ok();` evasion), and `clippy::mem_forget = "deny"` (blocks skipping `Drop`).
  - For must-complete obligations, add a `#[cfg(debug_assertions)]` `Drop` check (`debug_assert!(self.consumed, "...")`) so tests and simulations catch silent drops without panicking in production.
- **Exhaustiveness & chokepoints:**
  - Scope `#[deny(clippy::wildcard_enum_match_arm)]` to security gates, wire routers, state dispositions, and IR emitters (avoid turning it on globally where std/HTTP enums add noise).
  - Use `clippy.toml` `disallowed-methods` / `disallowed-types` (with `reason` and `replacement`) and `await-holding-invalid-types` (for sync DB/lock handles across `.await`). Remember excluded sub-workspaces (`fuzz/`, standalone clients) do not inherit root `[workspace.lints]` or `clippy.toml` unless wired explicitly.
  - Prefer `#[expect(lint, reason = "...")]` over `#[allow(...)]` (enforced via `clippy::allow_attributes` + `allow_attributes_without_reason`).
  - Add `#[diagnostic::on_unimplemented(...)]` on generic capability bounds so compiler errors tell callers which verifier or gateway to call.
- **Secrets:** Wrap secrets in a dedicated redacted type (heap-allocated zeroizing buffer when avoiding stack-copy residue; redacted `Debug`, no `Display`/`Serialize`, explicit `.expose()` boundary).
- **Negative compile tests:** Keep `compile_fail` doctests (or `trybuild` tests) proving that forging fields, skipping verification, cloning a single-use witness, or calling out-of-phase methods fails compilation. Remember `cargo nextest` skips doctests—run `cargo test --doc` too.
