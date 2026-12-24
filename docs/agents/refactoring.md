The refactoring standard: one line per choice, its reason and the issue it came from. `check-it`'s
refactoring reviewer reads it; `ask-it` adds a line only where the person keeps it.

- A setting only `Engine` reads is an `Engine` field, not a `Term` one; a `Term` field is one `Term` itself reads, and then needs the RIS copy-back (#1112).
- A widget option that gates a pure decision is that decision's parameter, so the decision stays testable without a DOM (#1114).
- A rule a published doc comment states is restated there, not linked to a symbol the package does not export: such a link dangles in the shipped `.d.ts` (#1117).
- A published doc comment links an exported symbol that owns a rule, and restates only what no exported symbol holds (#1118).
- A rule a published doc comment states is not written again in the internal comment beside it, which keeps the outside link only: a wrong copy has to be found and fixed twice (#1119).
- The demo uses the API the README tells a consumer to use, since the README points to the demo as the worked example (#1119).
- A comment that explains a call moves with the call; left behind, it describes code that is no longer there and ships in the `.d.ts` (#1119).
- A flag that stops a queue filling after the end is kept beside the state's own ended flag: without it every late call leaves an entry (#1122).
- A new real-process test goes through the file's spawn helper, widened where it falls short, not a second copy of the spawn (#1122).
- A state that a call supersedes is cleared inside that call, not by each caller: a later caller that forgets it leaves the old state waiting (#1123).
