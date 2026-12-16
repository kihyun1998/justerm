The refactoring standard: one line per choice, its reason and the issue it came from. `check-it`'s
refactoring reviewer reads it; `ask-it` adds a line only where the person keeps it.

- A setting only `Engine` reads is an `Engine` field, not a `Term` one; a `Term` field is one `Term` itself reads, and then needs the RIS copy-back (#1112).
- A widget option that gates a pure decision is that decision's parameter, so the decision stays testable without a DOM (#1114).
- A rule a published doc comment states is restated there, not linked to a symbol the package does not export: such a link dangles in the shipped `.d.ts` (#1117).
- A published doc comment links an exported symbol that owns a rule, and restates only what no exported symbol holds (#1118).
