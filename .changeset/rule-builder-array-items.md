---
'@mastra/playground-ui': minor
---

The RuleBuilder can test the items of an array field. An array field offers "any item where" and "every item where", with the item conditions shown below the rule: a field picker for object items, or the item itself for plain values. Array fields also offer `contains`, `not contains`, `exists` and `not exists`, and an array of arrays starts its item conditions on `contains`.

Array fields no longer offer a dotted path into their items or `in` / `not in`. Neither tested the items, so each gave the same answer whatever the array held.
