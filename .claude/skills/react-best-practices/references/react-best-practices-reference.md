# React Best Practices Rule Catalog

**Version 0.4.0**
Mastra Engineering
December 2026

This catalog is an index for React performance and quality guidance used by agents and LLMs. It contains 30 rules across 9 categories, prioritized by impact. The canonical guidance — detailed explanations, incorrect vs. correct examples, review smells, and impact metrics — lives in `references/rules/*.md`.

## How to Use This Catalog

1. Pick the matching category or rule slug.
2. Open only that canonical rule file.
3. Use `SKILL.md` for quick priority context and `references/rules/*.md` for implementation details.

## Category Order

| Priority | Category                  | Impact                        | Rule files |
| -------- | ------------------------- | ----------------------------- | ---------- |
| 1        | Eliminating Waterfalls    | CRITICAL                      | 1          |
| 2        | Bundle Size Optimization  | CRITICAL                      | 2          |
| 3        | Client-Side Data Fetching | MEDIUM-HIGH                   | 1          |
| 4        | Re-render Optimization    | MEDIUM                        | 8          |
| 5        | Rendering Performance     | MEDIUM                        | 2          |
| 6        | JavaScript Performance    | LOW-MEDIUM                    | 3          |
| 7        | Component Structure       | MEDIUM-HIGH (maintainability) | 9          |
| 8        | Testing                   | MEDIUM-HIGH (correctness)     | 2          |
| 9        | Type Safety               | HIGH                          | 2          |

## Category Focus

| Category                  | Focus                                                                                                                                                                                          |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Eliminating Waterfalls    | Waterfalls are the #1 performance killer. Each sequential await adds full network latency. Eliminating them yields the largest gains.                                                          |
| Bundle Size Optimization  | Reducing initial bundle size improves Time to Interactive and Largest Contentful Paint.                                                                                                        |
| Client-Side Data Fetching | Automatic deduplication and efficient data fetching patterns reduce redundant network requests.                                                                                                |
| Re-render Optimization    | Reducing unnecessary re-renders minimizes wasted computation and improves UI responsiveness. Effects sync with external systems only; user actions fire from their event.                      |
| Rendering Performance     | Optimizing the rendering process reduces the work the browser needs to do.                                                                                                                     |
| JavaScript Performance    | Micro-optimizations for hot paths can add up to meaningful improvements.                                                                                                                       |
| Component Structure       | Bloated components are hard to test, review, and reuse, and unrelated state changes re-render everything. Domain components are compound layouts that never fetch; hosts own the data.         |
| Testing                   | Drive the real client + React Query stack and mock only the network; assert behavior or computed styles instead of implementation class strings.                                               |
| Type Safety               | Never cast with `as`; let production boundary types flow through and narrow with real type guards, query generics, typed factories, or `implements` so the compiler still catches shape drift. |

## Rules

### 1. Eliminating Waterfalls

| Rule             | Title                                    | Impact   | Summary                                                                 | Canonical file                       |
| ---------------- | ---------------------------------------- | -------- | ----------------------------------------------------------------------- | ------------------------------------ |
| `async-parallel` | Promise.all() for Independent Operations | CRITICAL | Execute independent async operations concurrently with `Promise.all()`. | `references/rules/async-parallel.md` |

### 2. Bundle Size Optimization

| Rule                       | Title                                    | Impact   | Summary                                                                                  | Canonical file                                 |
| -------------------------- | ---------------------------------------- | -------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `bundle-barrel-imports`    | Avoid Barrel File Imports                | CRITICAL | Import directly from source files instead of barrel files that load many unused modules. | `references/rules/bundle-barrel-imports.md`    |
| `bundle-defer-third-party` | Defer Non-Critical Third-Party Libraries | CRITICAL | Defer analytics, logging, and error tracking until after hydration.                      | `references/rules/bundle-defer-third-party.md` |

### 3. Client-Side Data Fetching

| Rule                    | Title                                          | Impact      | Summary                                                                           | Canonical file                              |
| ----------------------- | ---------------------------------------------- | ----------- | --------------------------------------------------------------------------------- | ------------------------------------------- |
| `client-request-dedupe` | Use TanStack Query for Automatic Deduplication | MEDIUM-HIGH | Use TanStack Query for dedupe, caching, revalidation, and typed dependent params. | `references/rules/client-request-dedupe.md` |

### 4. Re-render Optimization

| Rule                                       | Title                                                              | Impact      | Summary                                                                                                           | Canonical file                                                 |
| ------------------------------------------ | ------------------------------------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `rerender-lazy-state-init`                 | Use Lazy State Initialization                                      | MEDIUM      | Pass expensive initial values to `useState` as a lazy initializer function.                                       | `references/rules/rerender-lazy-state-init.md`                 |
| `rerender-transitions`                     | Use Transitions for Non-Urgent Updates                             | MEDIUM      | Mark frequent, non-urgent updates as transitions to keep the UI responsive.                                       | `references/rules/rerender-transitions.md`                     |
| `rerender-useeffect-function-calls`        | Use Effect Events only for effect-fired logic                      | MEDIUM      | Keep UI handlers plain; use Effect Events only for non-reactive logic invoked from an Effect.                     | `references/rules/rerender-useeffect-function-calls.md`        |
| `rerender-no-useeffect-state-reset`        | Never Reset State with useEffect — Remount via Component Hierarchy | MEDIUM-HIGH | Remount stateful branches when upstream identity changes instead of resetting state in `useEffect`.               | `references/rules/rerender-no-useeffect-state-reset.md`        |
| `rerender-no-usememo-usecallback`          | Do Not Add useMemo or useCallback                                  | MEDIUM      | Never introduce `useMemo` or `useCallback`; leave memoization decisions to developers with profiler evidence.     | `references/rules/rerender-no-usememo-usecallback.md`          |
| `rerender-no-setstate-in-render-or-effect` | Do Not setState During Render or Effects                           | MEDIUM-HIGH | Derive values during render or move state ownership to an intermediate component instead of syncing with setters. | `references/rules/rerender-no-setstate-in-render-or-effect.md` |
| `rerender-no-actions-in-effects`           | Fire User Actions from Handlers, Never from Effects                | HIGH        | Fire user-caused writes from the handler or a route `action`, never from `useEffect`; no `useRef` run-once guard. | `references/rules/rerender-no-actions-in-effects.md`           |
| `rerender-one-writer-per-state`            | Fix Timing Bugs by Removing a Writer                               | HIGH        | Find who else writes the state and remove a writer before adding a flag, ref, effect, or prop to order them.      | `references/rules/rerender-one-writer-per-state.md`            |

### 5. Rendering Performance

| Rule                            | Title                                      | Impact | Summary                                                                     | Canonical file                                      |
| ------------------------------- | ------------------------------------------ | ------ | --------------------------------------------------------------------------- | --------------------------------------------------- |
| `rendering-animate-svg-wrapper` | Animate SVG Wrapper Instead of SVG Element | MEDIUM | Animate a wrapper element instead of animating SVG elements directly.       | `references/rules/rendering-animate-svg-wrapper.md` |
| `rendering-content-visibility`  | CSS content-visibility for Long Lists      | MEDIUM | Use `content-visibility: auto` to defer off-screen rendering in long lists. | `references/rules/rendering-content-visibility.md`  |

### 6. JavaScript Performance

| Rule                    | Title                                             | Impact     | Summary                                                                                     | Canonical file                              |
| ----------------------- | ------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `js-set-map-lookups`    | Use Set/Map for O(1) Lookups                      | LOW-MEDIUM | Convert arrays to `Set` or `Map` for repeated membership checks.                            | `references/rules/js-set-map-lookups.md`    |
| `js-tosorted-immutable` | Use toSorted() Instead of sort() for Immutability | MEDIUM     | Use `toSorted()` instead of mutating arrays with `sort()`.                                  | `references/rules/js-tosorted-immutable.md` |
| `js-length-check-first` | Early Length Check for Array Comparisons          | HIGH       | Check array lengths before expensive comparisons, sorting, serialization, or deep equality. | `references/rules/js-length-check-first.md` |

### 7. Component Structure

| Rule                                     | Title                                                                         | Impact      | Summary                                                                                                                                                                                                                                                                   | Canonical file                                               |
| ---------------------------------------- | ----------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `structure-domain-components-no-fetch`   | Domain Components Are Compound Layouts and Never Fetch                        | HIGH        | `playground-ui` domain components are compound components on a pure layout, take resolved data and expose callbacks; hosts import data hooks from `@mastra/react`, never from `@mastra/playground-ui`, and compose the parts they need.                                   | `references/rules/structure-domain-components-no-fetch.md`   |
| `structure-single-responsibility`        | One Component or Hook = One Responsibility = One File                         | MEDIUM-HIGH | Split domain components and hooks so each file owns one responsibility.                                                                                                                                                                                                   | `references/rules/structure-single-responsibility.md`        |
| `structure-narrow-apis`                  | Keep Input and Output APIs Narrow                                             | MEDIUM-HIGH | Split units with oversized props, arguments, or return objects; wrapping values in one object does not reduce responsibility.                                                                                                                                             | `references/rules/structure-narrow-apis.md`                  |
| `structure-component-naming`             | JSX-Returning Helpers Must Be Components                                      | MEDIUM      | Name reusable JSX-returning helpers as PascalCase components and call them with JSX.                                                                                                                                                                                      | `references/rules/structure-component-naming.md`             |
| `structure-derive-dont-duplicate`        | Derive Props and Params, Don't Pass Duplicates                                | MEDIUM      | Compute a value from a param/prop already in scope instead of accepting it as a separate arg.                                                                                                                                                                             | `references/rules/structure-derive-dont-duplicate.md`        |
| `structure-complex-derived-logic`        | Extract Complex Derived Logic                                                 | MEDIUM-HIGH | Treat oversized conditions, nested ternaries, ternaries that compute instead of picking, fallback chains, and `let`-based prep as smells in render prep, hook options, request builders, config maps, and reducers alike; move them into named locals and helper returns. | `references/rules/structure-complex-derived-logic.md`        |
| `structure-early-return-render-branches` | Branch the Body, Keep One Wrapper                                             | MEDIUM      | Pick the view with early `if` guards but keep the layout shell in one place; a query owner branches `isPending` → error without cached data → no data (empty state) → resolved, and never folds the empty case into the loading guard.                                    | `references/rules/structure-early-return-render-branches.md` |
| `structure-composition-over-config`      | Compose Components, Don't Map Config Objects                                  | MEDIUM      | For a fixed set of items, one component per item with explicit props — no config array remapped to JSX; per-item queries live in host components, domain parts take resolved props.                                                                                       | `references/rules/structure-composition-over-config.md`      |
| `structure-data-fetching-layout`         | Hosts Fetch, Domain Layouts Position — Render Data Through a Layout Component | MEDIUM-HIGH | A pure domain layout component positions slots; the host owns the `@mastra/react` query and fills them with skeletons OR resolved domain parts.                                                                                                                           | `references/rules/structure-data-fetching-layout.md`         |

### 8. Testing

| Rule                              | Title                                          | Impact      | Summary                                                                                                                   | Canonical file                                        |
| --------------------------------- | ---------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `testing-bdd-no-mocks`            | BDD Tests That Mock Only the Network           | MEDIUM-HIGH | Drive the real `@mastra/client-js` + React Query stack and mock only the network; write tests BDD-style. Lint-enforced.   | `references/rules/testing-bdd-no-mocks.md`            |
| `testing-no-classname-assertions` | Avoid ClassName Assertions for Visual Behavior | MEDIUM-HIGH | Prefer computed styles, behavior, or browser validation over class-name assertions that duplicate implementation strings. | `references/rules/testing-no-classname-assertions.md` |

### 9. Type Safety

| Rule                       | Title                                     | Impact | Summary                                                                                                                | Canonical file                                 |
| -------------------------- | ----------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `types-no-type-assertions` | No `as` Type Assertions (Including Tests) | HIGH   | Never use `as` casts (production or tests); narrow with real guards, query generics, typed factories, or `implements`. | `references/rules/types-no-type-assertions.md` |
| `types-no-null`            | Use undefined for Absence, Not null       | HIGH   | Model absence with optional `?`/`undefined`; convert external `null` at boundaries and keep internal types null-free.  | `references/rules/types-no-null.md`            |

## External References

- [React](https://react.dev)
- [TanStack Query](https://tanstack.com/query)
