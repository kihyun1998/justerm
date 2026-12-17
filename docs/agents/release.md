# Releasing

Releases are **tag-driven and CI-published**. A `vX.Y.Z` tag push publishes the crate to
crates.io **and** the npm artifact, version-locked. Do **not** run `cargo publish` / `npm publish`
by hand — the tag push does it, and a manual publish would collide (a crates.io version cannot be
re-published).

**This file answers *how to cut a release*. For *what must be released*** — you have a change in one
crate and need to know which tags it obliges, which family members are reached automatically, and
where the chain stops — read the **propagation** entry in
[`docs/map/territory/release.md`](../map/territory/release.md#design-model) first. It is one place on
purpose: the rule is that a `path` edge is automatic and gated while a version-range edge is manual
and silent until the pin moves, and a second copy of that here would be the drift it exists to
prevent.

## The version is one number — for the `v*` track

**Each track measures semver against its own published surface**, and they differ. This section is the
`v*` track (`justerm-core` on crates.io + `justerm-wasm-decode` on npm), where "public Rust API" is
literally the shipped surface. `renderer-v*` measures against the **wasm/JS class** and `web-v*`
against **`src/index.ts`** — see those sections. Carrying this section's wording to another track is
what produced the needless minors #465 records.

`[workspace.package] version` in the root `Cargo.toml` is the single source — it moves both the core
crate (`justerm-core`) and the binding (`justerm-wasm-decode`) together (the lockstep ADR-0005/0008 require). The
**wire `VERSION`** is a *separate* constant (ADR-0008): `feed`/internal changes can ship without a wire
bump. So map the change to the version like this (pre-1.0 / 0.x semver):

- **patch** (`0.3.0 → 0.3.1`) — no public Rust API change and no wire change (`DecodedFrame`
  byte-identical, `WIRE_VERSION` unchanged). Internal perf/refactor (e.g. #41 scroll recycling) and
  test/bench-only work (#42) are patches.
- **minor** (`0.3.x → 0.4.0`) — a breaking public API change (e.g. `Cell` fields → accessors, or `Row`
  alias → struct in #43), or a notable feature. In 0.x a breaking change is a minor bump.

## Cut a release (what the maintainer/agent does)

**Before any of the three tracks: consider the pinned build tool (#616).** The three publish/test
workflows pin `WASM_PACK_VERSION` in a workflow-level `env:` block. That the three copies *agree* is
gated (`.github/scripts/check-tool-pins.mjs`, every PR); whether the number should *move* is not, and
cannot be — Dependabot never reads a `run:` line (measured: `git log -S "cargo install wasm-pack"`
returns three commits, all human). This paragraph is that missing half.

```sh
cargo search wasm-pack --limit 1              # what crates.io serves now
rg -n 'WASM_PACK_VERSION' .github/workflows/  # what we build with
```

**Being behind crates.io is not by itself a reason to bump**, and this is the one place it is easy to
get backwards. While the pin equals the version the GitHub runner image ships, the install
short-circuits in ~0.2s; any other value makes cargo build wasm-pack from source, and the two publish
jobs pay that **uncached** — they drop the cache action on purpose to keep the publish credential
away from a third-party action. So moving the pin ahead of the image buys a newer tool at the cost of a cold
compile inside the token-holding job, at tag time.

Bump when there is a reason to (a fix you need, a `wasm-bindgen` floor, a security advisory), in the
**release-prep PR** so CI proves the new tool builds — never at tag time, where a failure costs a
re-tag. Staying put is a valid answer; not looking is not, which is the state #616 found (crates.io
on 0.15.0 while a maintainer's local proofs ran on 0.14.0).

1. Bump `[workspace.package] version` in `Cargo.toml`, and the `justerm-core` version that
   `justerm-pty/Cargo.toml` requires. Then refresh the lock (`cargo check --workspace`). The second
   bump is not optional: a path dependency must still satisfy its version, so leaving it fails the
   check with "failed to select a version".
2. Gate **the whole workspace** (not just the core crate): `cargo test --workspace` green,
   `cargo clippy --workspace --all-targets` clean. The `--workspace` is load-bearing — a bare
   `cargo test` / `cargo build --all-targets` only covers the current package, so a public-API change
   that breaks the `justerm-wasm-decode` binding passes a non-workspace gate silently (it bit v0.4.0; CI's
   `test.yml` already uses `--workspace`, so this just matches the local gate to CI before the tag).
3. Commit: `chore(release): vX.Y.Z — <summary> (#issues)` (Cargo.toml + Cargo.lock).
4. Tag: `git tag -a --cleanup=verbatim vX.Y.Z -m "vX.Y.Z — <summary>"`.
5. Push **both** the branch and the tag: `git push origin master && git push origin vX.Y.Z`.

That tag push is the publish trigger. Verify it:

- `gh run list --workflow=publish-crate.yml --limit 1`
- `gh run list --workflow=publish-wasm.yml --limit 1`

## A partial publish

`publish-crate.yml` publishes two crates from one tag, and `justerm-pty` resolves `justerm-core`'s new
version through the crates.io **index**, which can lag the upload. `v0.31.0` hit it: `justerm-core`
0.31.0 was on the API at 06:35 UTC while the sparse and git indexes still ended at 0.30.1 13 minutes
later (status page: operational), so cargo's 60-second wait ran out and `justerm-pty` failed with
"failed to select a version". The workflow could not be re-run then: it published `justerm-core`
first and stopped on "already uploaded". `v0.32.0` re-released the same code, with the workflow
changed so this cannot strand a tag again:

- a crate whose version is already on crates.io is **skipped**, so re-running the tag's workflow
  after a partial publish finishes the rest;
- between the two, the job polls the sparse index (`index.crates.io/ju/st/justerm-core`) for up to
  40 minutes, **holding no token** — each crate exchanges its own short-lived one.

If the index takes longer than that, the run fails after `justerm-core` and a re-run of the same tag
publishes `justerm-pty`. Never publish the rest by hand.

## What CI does on a `v*` tag

| Workflow | Publishes | Gate | Auth |
| --- | --- | --- | --- |
| `.github/workflows/publish-crate.yml` | `cargo publish -p justerm-core`, then `-p justerm-pty` → crates.io | tag (minus `v`) must equal the crate version, else fail | none — trusted publishing |
| `.github/workflows/publish-wasm.yml` | `wasm-pack build --target bundler` + `npm publish` → npm (`justerm-wasm-decode`) | tag must equal the wasm-pack package version, else fail | none — trusted publishing |

Auth is § Registry auth below. `justerm-wasm-decode` is `publish = false` for cargo,
so it never goes to crates.io; the core crate never goes to npm.

## Registry auth — trusted publishing, no secrets

All four publish jobs authenticate by **trusted publishing** (OIDC): the job holds
`permissions: id-token: write`, GitHub signs a token naming this repo and workflow file, and the
registry trades it for a short-lived publish credential. **No `CARGO_REGISTRY_TOKEN` / `NPM_TOKEN`
secret is used.** Each package needs a one-time entry on its registry naming the workflow file:

| Package | Registry | Workflow filename |
| --- | --- | --- |
| `justerm-core` | crates.io → crate → Settings → Trusted Publishing | `publish-crate.yml` |
| `justerm-pty` | crates.io → crate → Settings → Trusted Publishing | `publish-crate.yml` |
| `justerm-wasm-decode` | npmjs.com → package → Settings → Trusted publishing | `publish-wasm.yml` |
| `justerm-renderer` | npmjs.com → package → Settings → Trusted publishing | `publish-renderer.yml` |
| `justerm-web` | npmjs.com → package → Settings → Trusted publishing | `publish-web.yml` |

Owner `kihyun1998`, repository `justerm`, environment empty. Two npm traps, both from npm's docs:

- **Allowed actions**: an entry created after 2026-09-03 allows only `npm stage publish` by default.
  The workflows run plain `npm publish`, so **direct publishing must be ticked**, or the publish is
  refused.
- **2-day window**: a new npm entry expires, uneditable, if no publish validates it within 2 days.
  Create a package's entry when that track is about to be tagged, not in advance; an expired one is
  deleted and recreated.

npm does not validate an entry when it is saved, so a typo would surface as a failed publish — so
check it first, publishing nothing: `gh workflow run publish-<crate|wasm|renderer|web>.yml --ref master`
runs only the `verify-auth` job, which exchanges the OIDC token (`.github/scripts/verify-trusted-publish.sh`)
and discards the result. It cannot check npm's `repository.url` match, which runs at publish only. Once a
package has published this way, set its **Publishing access** to *Require two-factor authentication
and disallow tokens* and delete the old repository secrets.

## A new crate's first publish

**crates.io takes a crate's first version only with an API token.** Its trusted-publishing page
says: "Your crate must already be published to crates.io (initial publish requires an API token)".
The trusted-publisher entry lives in the crate's own Settings, which a crate that does not exist
yet has none of. This is the one sanctioned manual `cargo publish`. It happens once per crate.

**Done for `justerm-pty`.** It took its first version, 0.27.0, by hand on 2026-10-12 (#1047). Its
trusted publisher was added the same day. From `v0.28.0` on, `publish-crate.yml` publishes it, and
that tag is the first proof the entry works: the `verify-auth` run checks `justerm-core` only.

For the next new crate on the `v*` track, follow the same steps. It depends on a `justerm-core`
version that is not on crates.io until its tag runs, so its first release cannot publish it:

1. While the crate does not exist yet, keep it out of `publish-crate.yml` for that tag, or skip it.
   This is what `v0.27.0` did, with a skip-if-absent guard that has since been removed. Leaving it in
   fails the job right after `justerm-core` has shipped.
2. After the tag's `publish-crate` run finishes, run `cargo publish -p <crate> --locked` at the tagged
   commit, with an API token scoped to publishing new crates.
3. crates.io → `<crate>` → Settings → Trusted Publishing: add `publish-crate.yml`.
4. Revoke the token, and add the crate to `publish-crate.yml` for good.

## The renderer publishes on its OWN track (`renderer-v*`, #394)

`justerm-renderer` is **deliberately outside** the `[workspace.package]` version-lockstep (its
web-sys/glow deps are wasm32-only and it ships on its own cadence, root `Cargo.toml`). So it carries
its own version (in `justerm-renderer/Cargo.toml`) and its own tag prefix — a `v*` tag does **not**
publish it, and a `renderer-v*` tag publishes **only** it.

### One number line, shared with `v*` — separate cadence, not separate numbers

**Decided 2026-09-04, at `v0.17.0` / `renderer-v0.17.0`.** The two tracks draw from **one shared
number line**. A release takes the next number strictly above *both* tracks' current versions, and
tags only the track that actually changed.

So the rule is not "release both together" — that would be the lockstep #465 removed, where a Rust
symbol no consumer imports forced a `justerm-web` bump. Cadence stays independent; only the
*numbering* is shared. Two consequences, both intended:

- **Equal numbers mean cut at the same moment.** They are never a coincidence again.
- **A skipped number is normal.** If the workspace releases alone at `0.18.0`, the renderer's next
  release is `0.19.0`, not `0.18.0`. Registries accept gaps; a gap says "the other track moved".

**Why this over leaving them independent.** The numbers had converged by accident — `justerm-web`
pinned `^0.15.0` for *both* packages while the published versions were `wasm-decode` 0.16.0 and
`renderer` 0.15.0, so the pin line read like a matched set and was about to stop being one. An
accidental correspondence that a reader has learned to trust is worse than an obvious difference,
and the drift was real: over the six weeks to 2026-09-04 the renderer cut twelve releases to the
workspace's nine, crossing it repeatedly.

**What this does not fix, so nobody mistakes it for the answer.** *Which versions go together* is
still `justerm-web/package.json`'s two pins, and nothing publishes that combination. A higher number
means "cut later", never "compatible with". The deeper root — that the family consumes itself
through npm **version ranges** at all, which is also where the hand-written mirrors and the
reachability windows come from — is untouched; neither Ruffle nor Automerge has it (they import from
their own build, or vendor the wasm into the wrapper).

**Semver is still measured per track**, against the surfaces the sections here and below name. A
shared number line does not make a renderer minor and a workspace minor mean the same thing.

**Which surface semver is measured against: the wasm/JS one** (`JustermRenderer` and its methods) —
**not** the crate's Rust symbols (#465). The renderer is published to **npm only**; `publish-crate.yml`
uploads `-p justerm-core` and nothing else, so no Rust consumer can exist and `src/lib.rs`'s `pub mod`s
are an implementation detail, not an API. A change is therefore:

- **patch** — the wasm class's methods, arguments and observable rendering are unchanged. Internal
  refactors, renames and signature changes to Rust items belong here **even when they would not
  compile for a hypothetical Rust dependent**.
- **minor** — a wasm-class API change (a new/renamed/re-signatured method) **or an observable
  rendering-behaviour change**, since a consumer's pixels move. `renderer-v0.5.0` (#444, selection
  blends over a bottom-decoration bg) and `renderer-v0.6.0` (#452, per-property decoration merge) are
  minors on the *behaviour* half of this rule — their Rust-signature changes alone would have been
  patches.

This rule exists because the alternative was measurably worse: both releases above were classified
minor on Rust symbols no consumer imports, and in 0.x a minor breaks a caret range — so each forced a
`justerm-web` dependency bump, and now that `justerm-web` is published (`web-v*`), it would force a
web release too. The `v*` track's "public Rust API" wording above is correct **for that track**, where
`justerm-core` really is on crates.io; do not carry it over here.

Cut a renderer release:

1. Bump `version` in `justerm-renderer/Cargo.toml`, and **commit the `Cargo.lock` the bump rewrites**
   (this crate's lock is tracked since #613 — the version line lives in it too). The publish job
   asserts the two agree and refuses the tag if they do not.
2. Gate the renderer (out of every cargo umbrella — see `docs/agents/theflow.md` §gate matrix):
   `cargo fmt/test/clippy/build --manifest-path justerm-renderer/Cargo.toml` + `pnpm test:proofs`.
   The `test` step carries `--locked`, so a forgotten lock refresh fails here rather than at the tag.
3. Commit, then tag: `git tag -a --cleanup=verbatim renderer-vX.Y.Z -m "renderer-vX.Y.Z — …"`.
4. Push the tag: `git push origin renderer-vX.Y.Z`.

| Workflow | Trigger | Publishes | Gate | Auth |
| --- | --- | --- | --- | --- |
| `.github/workflows/publish-renderer.yml` | `renderer-v*` | `wasm-pack build --target bundler` + `npm publish` → npm (`justerm-renderer`) | tag (minus `renderer-v`) must equal the wasm-pack package version, else fail | none — trusted publishing |

Needs its own trusted-publisher entry on npm (a distinct package from `justerm-wasm-decode`; § Registry
auth). The bundler build is the
published artifact (justerm-web's Vite consumes it); the renderer's GL proofs use `--target web`
separately, so the job builds its own bundler output. No `finish-pkg` step — the renderer ships pure
wasm-bindgen output, no hand-written JS helpers.

## `justerm-web` publishes on its OWN track too (`web-v*`, #466)

Same reasoning as the renderer: `justerm-web` consumes `justerm-wasm-decode` and `justerm-renderer`
through **caret ranges**, not the `[workspace.package]` lockstep, and moves on its own cadence. So it
carries its own version (in `justerm-web/package.json`) and its own tag prefix — a `v*` tag does
**not** publish it, and a `web-v*` tag publishes **only** it.

The workflow is **inert until a `web-v*` tag is pushed** — having it is not the same decision as
starting to publish. **It has since been published** (verified against the registry, 2026-07-21):
`web-v0.7.0` and `web-v0.7.1` are tagged and `justerm-web` 0.7.0 / 0.7.1 are on npm, so the earlier
"nothing has been published / not on npm" wording here was stale and contradicted the `justerm-web
dependency bump` paragraph above. It did **not** wait for penterm's migration. **penterm is now a
consumer** (verified 2026-09-15, #903; pins re-read 2026-10-22 at penterm 7dadc3c95):
`../penterm/package.json` pins `justerm-web` `0.21.2` and `justerm-wasm-decode` `0.30.0` **exactly**
(plus a `pnpm.overrides` entry forcing the widget's own decoder to `0.30.0`), and mounts the widget for its Native (beta) panes while
its default webview stays xterm.js. Treat that as the live semver context — an exact pin means a
release reaches penterm only when penterm bumps it, so a breaking web change is penterm's migration
to schedule, not a silent break. (This paragraph said *"no known consumer"* until then, which was
true when written.)

Cut a web release:

1. Bump `version` in `justerm-web/package.json`.
2. Gate it: `pnpm typecheck && pnpm test && pnpm build` (+ `pnpm test:e2e` for UI-observable changes).
3. Commit, then tag: `git tag -a --cleanup=verbatim web-vX.Y.Z -m "web-vX.Y.Z — …"`.
4. Push the tag: `git push origin web-vX.Y.Z`.

| Workflow | Trigger | Publishes | Gate | Auth |
| --- | --- | --- | --- | --- |
| `.github/workflows/publish-web.yml` | `web-v*` | `pnpm build` (tsup) + `npm publish ./justerm-web` → npm (`justerm-web`) | tag (minus `web-v`) must equal `package.json` version, **and** the tarball must contain `dist/index.js` + `dist/index.d.ts`, else fail | none — trusted publishing |

`files: ["dist"]` keeps the tarball to the tsup output (+ `README.md`/`package.json`, which npm always
includes) — the demo, e2e and tests are not shipped. `justerm-web` needs its own trusted-publisher entry on npm
(§ Registry auth).

**Which version bump?** `justerm-web`'s public surface is `src/index.ts` (what `dist` re-exports) —
*not* its dependencies' Rust symbols. One part of it is a dependency's: `loadDecoder` returns the
decoder module, so a range bump that loses a decoder export is breaking here too
(`docs/map/territory/published-surface.md`, #1119). Before #465 settled what the renderer's version
is measured against, two `renderer-v*` minors were cut for Rust symbols no consumer imports, and each
forced a caret bump here. Don't repeat that pattern on this track.

## Licence texts must be *listed*, not just present (#472)

Every published package declares `MIT OR Apache-2.0`, so every published tarball must carry both
texts. Two things are needed and **only having the first is the trap**:

1. `LICENSE-MIT` + `LICENSE-APACHE` exist where the packer can see them — in `justerm-core/`,
   `justerm-renderer/`, `justerm-web/` and `justerm-pty/` as in-tree copies, and copied from the repo root at build
   time for `justerm-wasm-decode` (`scripts/finish-pkg.mjs`).
2. They are in `package.json`'s **`files`** allowlist. npm auto-includes `README`, `package.json` and
   `LICENSE`/`LICENSE.md` — but **not** the hyphenated `LICENSE-MIT` form. Anything not listed is
   dropped.

`justerm-renderer@0.5.0`/`0.6.0` and `justerm-web@0.7.0` shipped a licence declaration with **no
text** because step 2 was missing (and `publish-wasm.yml` carried a comment asserting the opposite).
Those versions cannot be fixed — a published version is immutable.

Each publish workflow now asserts it: `publish-web.yml` fails if the tarball lacks either file, and
`publish-renderer.yml` pushes them into the wasm-pack-generated `files` (and fails if wasm-pack did
not copy them). **Verify by inspecting the tarball, never the source tree** —
`npm pack --dry-run --json <dir>` lists exactly what would upload.

## A published README is rendered standalone (#473)

Both registries snapshot the README at publish time and render it **off GitHub**, but they treat
relative links differently:

- **npm does NOT rewrite** — a repo-relative link (`[x](../y)`) resolves against the registry page
  and breaks. `justerm-web@0.7.0` shipped with two broken ones (#473).
- **crates.io DOES rewrite** — it rewrites relative links to absolute GitHub URLs against the crate's
  README *subdirectory*: `justerm-core/README.md`'s `[x](../CLAUDE.md)` becomes
  `…/blob/HEAD/justerm-core/../CLAUDE.md`, which GitHub serves as repo-root `CLAUDE.md`. So
  `justerm-core`'s 10 relative links render correctly — verified against the live crate page, #477.

Absolute links are still the safer, registry-agnostic form; prefer them in any README that ships.

The same README is a package's front page, so it should open with *install + minimal usage*, not
with repo-internal framing ("this is a folder in the repo…"). **A usage snippet in a published
README must be typechecked against the real types** before it ships — the `justerm-web` example was
wrong on two of its three options (`input` is an `InputSink`, not a byte callback; `getGeometry`
returns a 6-field `CellGeometry`) and only a `tsc --strict` pass over the snippet caught it. A wrong
snippet is worse than a broken link: it gets pasted.

Discovery metadata (`homepage`, `bugs`, `keywords`, `author`) lives in `package.json` for
`justerm-web`; for `justerm-renderer` it comes from `Cargo.toml` — **wasm-pack propagates `keywords`
and `homepage` into the generated `pkg/package.json`** (verified by building, not assumed; Cargo
caps `keywords` at 5).

## GitHub Releases — manual on `v*`, automatic on the other two tracks (#474)

| Track | Release page |
|---|---|
| `v*` | **manual**: `gh release create vX.Y.Z --verify-tag --latest --title "…" --notes-file …` |
| `renderer-v*` | **automatic** — a `release` job in `publish-renderer.yml` |
| `web-v*` | **automatic** — a `release` job in `publish-web.yml` |

**The hand-written `v*` note must name every change a consumer can *observe* without reading the
diff** — not only the API ones. The war story below is about the renderer track and was answered by
automating it, which left `v*` with the same exposure and no rule: a core behaviour change ships
green through every gate and lands on a consumer as a surprise, because nothing in the release flow
asks the question. Walk the PRs merged since the last tag and carry across what each says a consumer
sees; the bodies are written for that and it is the only surface that survives the merge. The first
one written under this rule is **#567** — the alt screen stopped reflowing on resize, so an
application's layout now keeps its wrapping until the application repaints, and a cursor parked past
the content can scroll a line into history where it previously overwrote a glyph.

The two automated ones take the body from the **tag's own annotation** (what the `git tag -a -m`
step in each track's flow above already writes), so there is one source for the note. `%(contents)`
returns the annotation for an annotated tag; for a *lightweight* tag it falls through to the tagged
commit's message rather than being empty, so the `--generate-notes` fallback is a last resort, not
the lightweight-tag path.

**Pass `--cleanup=verbatim` whenever the annotation is Markdown.** `git tag`'s default cleanup is
`strip`, which deletes every line starting with `#` — and a Markdown heading is exactly such a line.
It applies to `-m` and `-F` alike (measured, git 2.50.1). `web-v0.12.0`'s tag lost its `## Breaking` /
`## Added` / `## Fixed` headings this way and its Release body was repaired by hand with
`gh release edit --notes-file`. `web-v0.11.0`'s annotation carries no headings either. A pushed tag
is not rewritten, so the repair is the Release page, not the tag.

Two deliberate details:

- **A separate job**, not a step in the publish job. It needs `contents: write`, which must not sit
  in the job holding `id-token: write` — the same reasoning (ADR-0006) that keeps third-party actions out
  of that job.
- **`--latest=false`.** The `Latest` badge belongs to the `v*` engine track; without the flag,
  whichever track tagged most recently steals it and `gh` does not warn. Check with
  `gh release list --json tagName,isLatest`.

Creating them at tag time means `publishedAt` is correct by construction — which is why automation
was preferred over "remember to do it by hand", given the backfill objection below.

**Why this was added:** `renderer-v0.5.0` (#444) and `renderer-v0.6.0` (#452) both changed rendering
*behaviour* — a consumer's pixels moved — and shipped with no note on any surface a consumer reads.
The renderer's semver basis is explicitly "the wasm class **and observable rendering behaviour**"
(#465), so the behaviour half needs somewhere to be described.

The GitHub Release track **starts at v0.3.1**. Tags `v0.1.0`–`v0.3.0` exist as git tags only and are
**intentionally not backfilled** as Releases: GitHub stamps a Release's publish date at creation time
and there is no supported way to backdate it, so a backfill would read as "published today" against
much older tags. Backfilling is a non-goal, not an oversight — leave the pre-v0.3.1 tags as tags.

**`v0.6.0`'s Release page was created late** (2026-07-10, for a 2026-06-26 tag; #351), so its
`publishedAt` is wrong and the list is not in chronological order. That was a judged exception, not a
new policy: v0.6.0 is the rename release (`justerm` → `justerm-core`, ADR-0010), and it is the page a
reader lands on when asking why the bare crate name stopped moving. The wrong date is neutralised by
saying so in the first line of the body — the objection to backfilling is that a silent wrong date
misleads, and a stated one does not. **The tag is the record of truth**; publishing is tag-driven, so
a missing Release page never affected a consumer.

When backfilling, pass **`--latest=false`** — otherwise the older release steals the `Latest` badge
from the newest one, and `gh release create` will not warn you. Check with
`gh release list --json tagName,isLatest`; a green exit proves nothing.

## Notes

- `v0.1.0` was published to crates.io manually before `publish-crate.yml` existed; re-tagging it would
  fail ("already uploaded"). The automation is for `0.1.1+`.
- **The crates were renamed in v0.6.0** (#100, ADR-0010): `justerm` → `justerm-core` (crates.io) and
  `justerm-wasm` → `justerm-wasm-decode` (npm). `v0.6.0` is the *first* publish of both new names. The
  old names are tombstoned — npm `justerm-wasm` is `deprecate`d, and crates.io `justerm` gets a one-shot
  `0.5.1` facade (`pub use justerm_core::*`); see ADR-0010 for the facade-over-yank rationale. Publish
  order on the tag is automatic (both new names are fresh); the `justerm` 0.5.1 facade is a separate
  manual publish that must come **after** `justerm-core` 0.6.0 is live (it depends on it).
- Bumping the workspace version moves `justerm-wasm-decode` even when only the core crate changed — that is the
  lockstep working as intended, so the wasm decoder and core never drift in version.
