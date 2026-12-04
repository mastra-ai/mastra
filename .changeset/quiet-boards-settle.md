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
  phaseKey,
  focus,
  onDeleted: boards => {
    // The deleted board has nothing left to save: let the navigation through.
    edits.release();
    navigateTo(boardAfterDelete(boards, boardId));
  },
});
if (screen.status === 'pending') return <BoardCanvas.Skeleton boardId={boardId} />;
if (screen.status === 'missing') return <BoardCanvas.Unavailable boardId={boardId} />;
if (screen.status === 'error') {
  return (
    <BoardCanvas.Error boardId={boardId}>
      <MyLoadError error={screen.error} onRetry={screen.actions.onReload} />
    </BoardCanvas.Error>
  );
}
<BoardCanvas
  factoryId={factoryId}
  boardId={boardId}
  phaseKey={phaseKey}
  {...screen.data}
  {...screen.actions}
  focusPanel={focus && <MyFocusPanel focus={focus} onFocus={open} />}
  leaveRequest={leaveRequest}
  onDirtyChange={edits.onDirtyChange}
/>;
```

**`BoardSettingsHost` drops `useLeaveGuard`**

`useLeaveGuard` and the `BoardSettingsLeaveGuard` type are removed. Track the canvas's unsaved edits with `useUnsavedEdits` from `@mastra/react/hooks/factory` (it also guards reloading the tab), block your router's navigations with its `blocksLeave`, and pass `boardLeaveRequest(blocker)` to `BoardCanvas` as `leaveRequest`.

```tsx
// Before
const host: BoardSettingsHost = { ...links, useLeaveGuard: (boardId, changed) => myLeaveGuard(boardId, changed) };

// After
const host: BoardSettingsHost = { ...links };
const edits = useUnsavedEdits();
// Moving between the board's phases, rules and tests stays; leaving its settings page asks first.
// `settingsPage` is your router's key for the settings page a path shows (undefined off it).
const blocker = useBlocker(({ currentLocation, nextLocation }) =>
  edits.blocksLeave(settingsPage(currentLocation.pathname), settingsPage(nextLocation.pathname)),
);
<BoardCanvas
  {...props}
  onDirtyChange={edits.onDirtyChange}
  leaveRequest={boardLeaveRequest(blocker)}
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
  focusPanel={focus && <MyFocusPanel focus={focus} onFocus={open} />}
/>;
```

**`RulePanel`, `TestPanel` and `PhasePanel` take their records**

`RulePanel` takes the rules, the catalog and the rules' surroundings, and sends its writes, previews and retests through callbacks. `TestPanel` takes the test's result. Both have `.Skeleton` and `.Error` parts. `PhasePanel` takes `runners` instead of `factoryId`, and `TestResult` takes `boards` instead of `factoryId`.

```tsx
// Before
<RulePanel factoryId={factoryId} boardId={boardId} focus={focus} backTo={test} onFocus={go} onClose={close} />
<TestPanel factoryId={factoryId} boardId={boardId} subject={subject} onEditRule={edit} onClose={close} />
<PhasePanel factoryId={factoryId} {...props} />

// After: `CanvasFocusPanel` picks the panel for the focus and remounts it when the focus changes
function MyFocusPanel({ focus, onFocus }: { focus: CanvasFocus; onFocus: (focus: CanvasFocus) => void }) {
  return (
    <CanvasFocusPanel
      focus={focus}
      onFocus={onFocus}
      rule={target => <MyRulePanel target={target} />}
      test={target => <MyTestPanel target={target} />}
    />
  );
}
function MyRulePanel({ target }: { target: RuleFocusTarget }) {
  const rule = useIntakeRuleFocus(factoryId, target.backTo);
  if (rule.status === 'pending') return <RulePanel.Skeleton onClose={close} />;
  if (rule.status === 'error') return <RulePanel.Error error={rule.error} onClose={close} />;
  return <RulePanel boardId={boardId} {...target} {...rule.data} {...rule.actions} onFocus={go} onClose={close} />;
}
function MyTestPanel({ target }: { target: TestFocusTarget }) {
  const tested = useIntakeTestFocus(factoryId, target.subject);
  if (tested.status === 'pending') return <TestPanel.Skeleton subject={target.subject} onClose={close} />;
  if (tested.status === 'error') return <TestPanel.Error subject={target.subject} error={tested.error} onClose={close} />;
  return <TestPanel boardId={boardId} {...target} {...tested.data} onClose={close} />;
}
<PhasePanel runners={useBoardPhaseRunners(factoryId, { phaseOpen: true })} {...props} />
```

**`BoardCanvas` parts and `boardLeaveRequest`**

`BoardCanvas.Skeleton`, `BoardCanvas.Unavailable` (the board isn't installed) and `BoardCanvas.Error` (your error view as its child) keep the canvas's tabs in place. `boardLeaveRequest(blocker)` turns any router's navigation blocker into `leaveRequest`.

**`CanvasPanel`, `RuleEditor` and `SaveOutcome`**

- `CanvasPanel` loses `factoryId`, `focus` and `onFocus`, and takes `runners`. The focused rule or test is the `focusPanel` slot of `BoardCanvas` and `RoutingPage`, filled with `CanvasFocusPanel`.
- `RuleEditor` loses `factoryId` and takes `surroundings` (the order, skipped rules, dry run and the test it was opened from) and `trials` (the preview and retest callbacks).
- `SaveOutcome`'s `fresh` no longer carries `rule`: the rules come back through `onWrite`'s answer.

```tsx
// Before
<CanvasPanel factoryId={factoryId} focus={focus} onFocus={open} {...props} />
<RuleEditor factoryId={factoryId} {...props} />

// After
<CanvasPanel runners={runners} {...props} />
<RuleEditor surroundings={{ order, skipped, dryRun, retestWas }} trials={{ onPreview, onRetest }} {...props} />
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
