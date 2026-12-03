---
'@mastra/playground-ui': minor
---

The Factory board settings and routing components no longer fetch or write. Call the screen hooks from `@mastra/react/hooks/factory` (`useBoardSettingsScreen`, `useBoardRoutingScreen`, `useIntakeRuleFocus`, `useIntakeTestFocus`, `useBoardPhaseRunners`), show the skeleton, error or loaded part from their `status`, and pass their `data` and `actions`, with your side panels as slots.

**Why:** a domain component in `@mastra/playground-ui` should only render what it is given. Keeping every request in `@mastra/react` lets Factory and Platform load the same records their own way, and prefetch them in their route loaders.

**`BoardCanvas` takes the board's records and writes**

`BoardCanvas` takes the catalog, the rules and the enrichments it used to read, the phase panel's agents, packs and models as `runners`, and the save, reset and delete as callbacks. It reports unsaved edits through `onDirtyChange` and shows its leave dialog while `leaveRequest` is set. A rule or a test opens in the `focusPanel` slot. Absent `order`, `dryRun`, `skipped`, `cards` and `tested` are not shown.

```tsx
// Before
<BoardCanvas factoryId={factoryId} boardId={boardId} phaseKey={phaseKey} response={board} onReload={reload} />;

// After
const screen = useBoardSettingsScreen(factoryId, {
  boardId,
  phases: boardCanvasPhasesRequest(boardId),
  test,
  phaseOpen,
  onDeleted: boards => navigateTo(boardAfterDelete(boards, boardId)),
});
if (screen.status === 'pending') return <MySkeleton />;
if (screen.status === 'error') return <MyError error={screen.error} onRetry={screen.actions.onReload} />;
<BoardCanvas
  factoryId={factoryId}
  boardId={boardId}
  phaseKey={phaseKey}
  {...screen.data}
  {...screen.actions}
  focusPanel={focus && <MyFocusPanel focus={focus} />}
  leaveRequest={leaveRequest}
  onDirtyChange={edits.onDirtyChange}
/>;
```

**`BoardSettingsHost` drops `useLeaveGuard`**

`useLeaveGuard` and the `BoardSettingsLeaveGuard` type are removed. Track the canvas's unsaved edits with `useUnsavedEdits` from `@mastra/react/hooks/factory` (it also guards reloading the tab), block your router's navigations with its `isDirty`, and pass `leaveRequest` to `BoardCanvas` while a navigation is held.

```tsx
// Before
const host: BoardSettingsHost = { ...links, useLeaveGuard: (boardId, changed) => myLeaveGuard(boardId, changed) };

// After
const host: BoardSettingsHost = { ...links };
const edits = useUnsavedEdits();
const blocker = useBlocker(() => edits.isDirty());
<BoardCanvas
  {...props}
  onDirtyChange={edits.onDirtyChange}
  leaveRequest={blocker.state === 'blocked' ? { onStay: blocker.reset, onLeave: blocker.proceed } : undefined}
/>;
```

**`RoutingPage` takes the order, the rules and Not routed**

`RoutingPage` takes the intake order and the rules, with `RoutingPage.Skeleton` and `RoutingPage.Error` for while the order loads or when it fails. Not routed is a slot: render `RoutingNotRoutedCard`, `RoutingNotRoutedCard.Skeleton` or `RoutingNotRoutedCard.Error` in it.

```tsx
// Before
<RoutingPage factoryId={factoryId} boardId={boardId} />;

// After
const screen = useBoardRoutingScreen(factoryId);
const notRouted =
  screen.notRouted.status === 'success' ? (
    <RoutingNotRoutedCard {...screen.notRouted.data} onWhy={decisionId => openTest(decisionId)} />
  ) : screen.notRouted.status === 'error' ? (
    <RoutingNotRoutedCard.Error />
  ) : (
    <RoutingNotRoutedCard.Skeleton />
  );
if (screen.status === 'pending') return <RoutingPage.Skeleton boardId={boardId} notRouted={notRouted} />;
if (screen.status === 'error') return <RoutingPage.Error boardId={boardId} notRouted={notRouted} />;
<RoutingPage
  boardId={boardId}
  {...screen.data}
  {...screen.actions}
  notRouted={notRouted}
  focusPanel={focus && <MyFocusPanel focus={focus} />}
/>;
```

**`RulePanel`, `TestPanel` and `PhasePanel` take their records**

`RulePanel` takes the rules, the catalog and the rules' surroundings, and sends its writes, previews and retests through callbacks. `TestPanel` takes the test's result. Both have `.Skeleton` and `.Error` parts. `PhasePanel` takes `runners` instead of `factoryId`, and `TestResult` takes `boards` instead of `factoryId`.

```tsx
// Before
<RulePanel factoryId={factoryId} boardId={boardId} focus={focus} backTo={test} onFocus={go} onClose={close} />
<TestPanel factoryId={factoryId} boardId={boardId} subject={subject} onEditRule={edit} onClose={close} />
<PhasePanel factoryId={factoryId} {...props} />

// After
const rule = useIntakeRuleFocus(factoryId, test);
rule.status === 'success' ? (
  <RulePanel boardId={boardId} focus={focus} backTo={test} {...rule.data} {...rule.actions} onFocus={go} onClose={close} />
) : rule.status === 'error' ? (
  <RulePanel.Error error={rule.error} onClose={close} />
) : (
  <RulePanel.Skeleton onClose={close} />
);
const tested = useIntakeTestFocus(factoryId, subject);
tested.status === 'success' && (
  <TestPanel boardId={boardId} subject={subject} {...tested.data} onEditRule={edit} onClose={close} />
);
<PhasePanel runners={useBoardPhaseRunners(factoryId, { phaseOpen: true })} {...props} />
```

**Hooks**

| Removed or changed                     | Use instead                                                                |
| -------------------------------------- | -------------------------------------------------------------------------- |
| `useCanvasData`                        | `useBoardSettingsScreen` from `@mastra/react`, passed to `BoardCanvas`     |
| `useBoardActions`                      | `useBoardWrite(onReset)` / `useBoardWrite(onDelete)`; `boardAfterDelete`   |
| `useRetest`                            | `useIntakeRuleFocus(…).actions.onRetest`, with `retestBody`                |
| `useRuleWrites(factoryId)`             | `useRuleWrites(rules, onWrite)`                                            |
| `useBoardDraft(…).locked`              | Track your writes: `BoardCanvas` locks while its own writes run            |
| `BoardActionWrites` (mutation results) | `BoardActionWrites` of `BoardWrite<number>` (`send`, `running`, `refusal`) |
| `BoardSettingsHeader` `rulesFailed`    | `rulesUnavailable`                                                         |
