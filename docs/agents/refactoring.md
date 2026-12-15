The refactoring standard: one line per choice, its reason and the issue it came from. `check-it`'s
refactoring reviewer reads it; `ask-it` adds a line only where the person keeps it.

- A setting only `Engine` reads is an `Engine` field, not a `Term` one; a `Term` field is one `Term` itself reads, and then needs the RIS copy-back (#1112).
