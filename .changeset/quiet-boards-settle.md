---
'@mastra/playground-ui': minor
---

The Factory board settings and routing components no longer fetch or write. Load the board, the rules and what they filed with the hooks from `@mastra/react/hooks/factory`, and pass the results, the writes as callbacks that return a promise, and the side panels as slots.

**Why:** a domain component in `@mastra/playground-ui` should only render what it is given. Keeping every request in `@mastra/react` lets Factory and Platform load the same records their own way, and prefetch them in their route loaders.

**`BoardCanvas` takes the board's records and writes**

`BoardCanvas` takes the catalog, the rules and the enrichments it used to read, the phase panel's agents, packs and models as `runners`, and the save, reset and delete as callbacks. It reports unsaved edits through `onDirtyChange` and shows its leave dialog while `leaveRequest` is set. A rule or a test opens in the `focusPanel` slot. Absent `order`, `dryRun`, `skipped`, `cards` and `tested` are not shown.

```tsx
// Before
<BoardCanvas factoryId={factoryId} boardId={boardId} phaseKey={phaseKey} response={board} onReload={reload} />

// After
<BoardCanvas
  factoryId={factoryId}
  boardId={boardId}
  phaseKey={phaseKey}
  response={board}
  boards={catalog}
  rules={routes}
  order={order}
  dryRun={dryRun}
  skipped={skipped}
  cards={phases?.phases}
  tested={tested}
  runners={{ agents, modelPacks, models }}
  focusPanel={focus && <MyFocusPanel focus={focus} />}
  leaveRequest={blocked ? { onStay: blocker.reset, onLeave: blocker.proceed } : undefined}
  onSave={save.mutateAsync}
  onReset={reset.mutateAsync}
  onDelete={remove.mutateAsync}
  onDirtyChange={dirty => (dirtyRef.current = dirty)}
  onReload={reload}
/>
```

**`BoardSettingsHost` drops `useLeaveGuard`**

`useLeaveGuard` and the `BoardSettingsLeaveGuard` type are removed. Block navigation in your router with what `onDirtyChange` reports, and pass `leaveRequest` to `BoardCanvas` while a navigation is held.

```tsx
// Before
const host: BoardSettingsHost = { ...links, useLeaveGuard: (boardId, changed) => myLeaveGuard(boardId, changed) };

// After
const host: BoardSettingsHost = { ...links };
const dirty = useRef(false);
const blocker = useBlocker(() => dirty.current);
<BoardCanvas
  {...props}
  onDirtyChange={next => (dirty.current = next)}
  leaveRequest={blocker.state === 'blocked' ? { onStay: blocker.reset, onLeave: blocker.proceed } : undefined}
/>;
```

**`RoutingPage` takes the order, the rules and Not routed**

`RoutingPage` takes the intake order and the rules, with `RoutingPage.Skeleton` and `RoutingPage.Error` for while the order loads or when it fails. Not routed is a slot: render `RoutingNotRoutedCard`, `RoutingNotRoutedCard.Skeleton` or `RoutingNotRoutedCard.Error` in it.

```tsx
// Before
<RoutingPage factoryId={factoryId} boardId={boardId} />

// After
<RoutingPage
  boardId={boardId}
  order={order}
  boards={catalog}
  rules={routes}
  dryRun={dryRun}
  skipped={skipped}
  reroute={reroutePreview}
  notRouted={
    <RoutingNotRoutedCard
      pages={notRouted.data.pages}
      boards={catalog}
      hasMore={notRouted.hasNextPage}
      onLoadMore={() => notRouted.fetchNextPage({ throwOnError: true })}
      onRouteAgain={routeAgain.mutateAsync}
      onWhy={decisionId => openTest(decisionId)}
    />
  }
  focusPanel={focus && <MyFocusPanel focus={focus} />}
  onSaveOrder={saveOrder.mutateAsync}
  onApplyReroute={() => applyReroute.mutateAsync()}
/>
```

**`RulePanel`, `TestPanel` and `PhasePanel` take their records**

`RulePanel` takes the rules, the catalog and the rules' surroundings, and sends its writes, previews and retests through callbacks. `TestPanel` takes the test's result. Both have `.Skeleton` and `.Error` parts. `PhasePanel` takes `runners` instead of `factoryId`, and `TestResult` takes `boards` instead of `factoryId`.

```tsx
// Before
<RulePanel factoryId={factoryId} boardId={boardId} focus={focus} backTo={test} onFocus={go} onClose={close} />
<TestPanel factoryId={factoryId} boardId={boardId} subject={subject} onEditRule={edit} onClose={close} />
<PhasePanel factoryId={factoryId} {...props} />

// After
<RulePanel
  boardId={boardId}
  focus={focus}
  backTo={test}
  rules={routes}
  boards={catalog}
  surroundings={{ order, skipped, dryRun, retestWas }}
  onWrite={useIntakeRouteWriter(factoryId)}
  onPreview={preview.mutateAsync}
  onRetest={retest.mutateAsync}
  onFocus={go}
  onClose={close}
/>
<TestPanel boardId={boardId} subject={subject} result={test} boards={catalog} onEditRule={edit} onClose={close} />
<PhasePanel runners={{ agents, modelPacks: readyModelPacks(packs), models }} {...props} />
```

**Hooks**

| Removed or changed                     | Use instead                                                                |
| -------------------------------------- | -------------------------------------------------------------------------- |
| `useCanvasData`                        | The `@mastra/react/hooks/factory` hooks, passed to `BoardCanvas`           |
| `useBoardActions`                      | `useBoardWrite(onReset)` / `useBoardWrite(onDelete)`; `boardAfterDelete`   |
| `useRetest`                            | `useIntakeTest` from `@mastra/react`, with `retestBody`                    |
| `useRuleWrites(factoryId)`             | `useRuleWrites(rules, onWrite)`                                            |
| `useBoardDraft(…).locked`              | Track your writes: `BoardCanvas` locks while its own writes run            |
| `BoardActionWrites` (mutation results) | `BoardActionWrites` of `BoardWrite<number>` (`send`, `running`, `refusal`) |
| `BoardSettingsHeader` `rulesFailed`    | `rulesUnavailable`                                                         |
