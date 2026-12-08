# TypeScript Enforcement Idioms

Load this file only when authoring or auditing concrete type primitives in TypeScript. Focus on the holes that make naive implementations forgeable or bypassable.

- **Defeating structural typing (brands):**
  - Plain wrapper aliases (`type UserId = string` or `{ value: string }`) are interchangeable under structural typing. Brand opaque types using a module-private `declare const brand: unique symbol`:
    ```ts
    declare const validatedUrlBrand: unique symbol;
    export type ValidatedUrl = string & { readonly [validatedUrlBrand]: true };
    ```
  - Export **only** the type and its smart constructor (`parseValidatedUrl(raw: string): Result<ValidatedUrl, UrlError>`); never export the brand symbol or allow `as ValidatedUrl` outside that module (ban rogue casts with a lint/AST rule).
- **Runtime boundary honesty:**
  - TypeScript types erase at runtime. Every external boundary (JSON, HTTP, IPC, storage, env, `postMessage`) must parse through a real runtime validator/schema returning the branded or narrowed type—never a bare type assertion (`as Foo`) or unvalidated `JSON.parse`.
  - Enable `strict`, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes` so optional/indexed reads cannot masquerade as guaranteed values.
- **Witnesses & mutation safety:**
  - Because TypeScript has no move semantics or ownership, a reference cannot be statically prevented from being passed twice. When single-use matters, enforce consumption at runtime (e.g., private `#consumed` flag on a class whose constructor is guarded by a module-private symbol) and freeze exposed payloads (`Object.freeze` / `readonly`).
- **Discriminated unions & exhaustiveness:**
  - Replace bags of optional fields/booleans with discriminated unions keyed on a literal `kind`/`status` tag.
  - Enforce exhaustiveness with a `never` helper (`function assertNever(x: never): never`) in the `default` branch so adding a union member fails type-checking everywhere.
- **Scoped resources:**
  - Where the runtime supports Explicit Resource Management, implement `[Symbol.dispose]` / `[Symbol.asyncDispose]` with `using` / `await using`; otherwise invert control with a callback-scoped helper (`withTempDir(async (dir) => ...)`) that guarantees cleanup in `finally`.
- **Chokepoints & negative type tests:**
  - Enforce canonical wrappers by banning raw imports/APIs (e.g., `no-restricted-imports` / `no-restricted-syntax` / AST lints) outside the audited owner module.
  - Verify static rejections with `// @ts-expect-error` assertions in type tests—unlike `@ts-ignore`, `@ts-expect-error` fails if the invalid call ever starts type-checking. Keep `eslint-disable` comments scoped with mandatory justification and forbid blanket `as any` / `@ts-ignore`.
