# Contributing

## You do not need a media stack

Every test runs against injected `fetch` mocks and recorded fixtures. CI never
touches a live service, and neither do you for normal development:

```bash
npm install
npm test
```

Maintainers with a real stack refresh the recorded fixtures with
`npm run capture`; see below. `npm run integration` goes the other way: it
*exercises* a live stack, calling every tool and reporting pass or fail per
tool, without recording anything.

## Testing, no code needed

### Who tests which service

I can only test what I run. For every other service, the tests rest on a
contributor's or volunteer's live instance, and a new upstream version stays
unchecked until someone who runs it reports back. If you run one of those,
"it worked on version X" in an issue is the most useful report there is.

| Service | Tested by | Last checked live on |
| --- | --- | --- |
| Radarr | maintainer | 7.1.2 |
| Sonarr | maintainer | 4.0.20 |
| Lidarr | maintainer | 3.1.6 |
| Prowlarr | maintainer | 3.2.1 |
| Bazarr | maintainer | 1.6.3 |
| Jellyfin | maintainer | 12.4.0 |
| Seerr | maintainer | 3.5.2 |
| SABnzbd | maintainer | 5.2.0 |
| Transmission | maintainer | 4.1.5 |
| Profilarr | maintainer | 2.3.1 |
| Dispatcharr | maintainer | 0.35.1 |
| Shelfmark | maintainer | 1.9.1 |
| Grimmory | maintainer | 3.5.0 |
| Tracearr | maintainer | 3.4.0 |
| Plex | contributors | 1.43.3 |
| Emby | contributors | 4.10.2.0 |
| NZBGet | contributors | 26.3 |
| Deluge | contributors | 2.2.0 |
| qBittorrent | contributors | 5.2.3, login and health only |
| Whisparr | contributors | 2.2.0 |
| Cleanuparr | contributors | 2.11.0 |
| Reclaimerr | contributors | 0.6.5 |
| Maintainerr | contributors | 3.33.0 |
| SuggestArr | contributors | its API reports no version |
| Tdarr | contributors | 2.86.01 |

For the maintainer's services, a check is `npm run integration`: every read, and
the writes as dry runs. Real writes are proven one at a time, and
[docs/writes.md](docs/writes.md#not-yet-run-against-a-live-service) lists the
paths, on any service, that have never run live. Update the version here in the
pull request that checks a newer one.

### Where testing helps most

If you run one of these, the most useful thing you can do is point arr-mcp at
it and tell me what happened. Please only test a service you actually run:
a report from a real instance is worth more than one from a stack set up for
the test.

- **qBittorrent.** Only login and health have been confirmed on a real server
  ([#195](../../issues/195)). Everything else is untested. The full list of
  paths that have never run live is in [docs/writes.md](docs/writes.md#not-yet-run-against-a-live-service).
- **Plex.** Other versions and library layouts, especially managed user tokens.
- **Whisparr V2.** History, wanted, manual import and a few others are missing
  because they need captures from a live instance.
- **Cleanuparr with Transmission or Deluge.** Only tested with qBittorrent so
  far.
- **Proxmox installer.** One person has reported a working install, and arm64
  is untested.

Open an issue either way. "It worked on version X" is a useful report, and so
is feedback that isn't a bug. Quote the version from `/healthz`. If you want to
test a branch, ask for a preview image (see
[Adding a service adapter](#adding-a-service-adapter)).

Adapters I would accept but will not build myself, because I don't run them:
Sportarr ([#431](../../issues/431)) and Listenarr ([#432](../../issues/432)).
Listenarr also needs an argument for a stability waiver, since every release so
far is beta or canary.

## The three gates

CI runs exactly what you can run locally. Please make all three pass before
opening a PR:

```bash
npm run lint       # eslint
npm run typecheck  # tsc --noEmit
npm test           # vitest
```

## If you are working with a coding agent

Welcome, and held to the same bar. arr-mcp is itself built with one. There is
no separate review track and nothing to disclose beyond being straight about
what was actually verified.

This file is written to be read by an agent, and everything in it applies. Four
rules matter more than the rest, because breaking them produces a pull request
that *looks* finished:

- **Never write a fixture by hand.** A plausible fixture is worse than none: the
  test passes, the adapter ships, and the shape was never the service's.
  Capture with `npm run capture` against a live instance, or say in the PR that
  the fixture is missing.
- **Run the three gates and paste what they printed.** "Should pass" is not a
  result.
- **Say what a *human* exercised.** An agent cannot run your Lidarr. An adapter
  that has never touched a live service is still worth opening; one described as
  tested when nobody tested it is not, because the maintainer cannot check that
  claim for a service they do not run.
- **A typecheck failure against `src/services/generated/` is the codegen doing
  its job.** Fix the mapper; do not widen it with a cast.

## Writing

Everything a person or a client reads should sound like a person wrote it:
tool output, remedies and errors, tool and parameter descriptions, the config
UI, the docs, commit messages and pull requests. Two rules:

- **No em dashes**, and no en dash or `--` standing in for one. Pick the
  punctuation that says how the two parts relate: a period, comma, colon,
  semicolon or parentheses. `test/writingStyle.test.ts` fails on an em or en
  dash anywhere in `src/`, `test/`, `scripts/`, the docs or the config files.
  `CHANGELOG.md` is exempt because release-please writes it, and
  `test/fixtures/` because it holds what the services really answered.
- **No other AI writing patterns.** Look for a contrast that only adds weight
  ("not just X, but Y"), a one-line closer that repeats the paragraph, an
  opener that announces the point instead of making it, three items where the
  meaning has two, and stock words like *delve*, *crucial*, *seamless* or
  *robust* used figuratively. Leave out sales language and chat leftovers.
  A contrast that tells a model something ("refused, not ignored") is
  information, so keep it.

The test checks only the dashes; reviewers check the rest.

## Dependencies

Dependabot runs monthly, plus immediate PRs for security advisories. Three
ecosystems are watched (`npm`, `github-actions` and the Docker base image)
and the last two are pinned by digest, which Dependabot rewrites in place
rather than unpinning. Non-major bumps land as a single PR per ecosystem; a
**major** bump of any dependency other than TypeScript or Node arrives as its
own PR, up to three open at a time per ecosystem. Two things Dependabot
deliberately will not do on its own:

- **TypeScript** is pinned with `~` because `typescript-eslint` declares a peer
  range it has to stay inside, and `.github/dependabot.yml` ignores that
  package outright, patches included. Bumping it is a human decision.
- **Node majors** touch the Dockerfile, the CI workflow and `engines` together,
  so they are ignored in both the `npm` and `docker` ecosystems. Bumping Node
  is a deliberate, hand-written change.

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/): release-please
reads them to decide the next version and to write `CHANGELOG.md`.

| Prefix | Effect on version |
| --- | --- |
| `fix:` | patch |
| `feat:` | minor |
| `feat!:` or a `BREAKING CHANGE:` footer | **major** |
| `chore:`, `docs:`, `ci:`, `test:`, `refactor:` | none |

Pull requests are squash merged, so one subject line reaches `main`: the
commit's on a one-commit PR, and the PR title on anything longer. Make both
follow this format. If only no-bump types land, no release PR opens and nothing
ships, so a change a user or model can see is `fix:` or `feat:` even when the
code change looks like a refactor.

**What counts as breaking:**

- A tool renamed or removed
- A parameter renamed or removed
- A field removed from a response

Adding a tool, an optional parameter or a response field is a **minor**: nothing
that reads the old shape stops working.

## The tool surface is the public API

Renaming a tool or removing a parameter breaks every user's saved prompts and
agent configuration, and it breaks **silently**: the model stops finding the
tool rather than raising an error. Changes to tool names or parameters therefore
get stricter review than ordinary refactors. A renamed tool keeps its old name
as an alias for at least one full minor, with the deprecation stated in the
tool's own description text and an entry in `DEPRECATIONS`
(`src/tools/deprecations.ts`); only the next major removes it, as 2.0.0 did.
A new write tool needs a `TOOL_SERVICES` entry and a `WRITE_TOOLS` entry, or it
is listed on every stack.

Fewer tools is better, and the bar for adding one is high. Every tool's name,
description and schema is sent on every request a client makes, so each tool is
a standing cost on the context of everyone using the server, and model accuracy
degrades measurably past roughly 40 tools. There are 44 now, so the ceiling is
passed and `test/app.test.ts` fails on a forty-fifth. Descriptions are capped
there too, 1,000 characters each and 29,000 together, so new text needs a
matching trim somewhere else.

New capability extends an existing tool wherever it can: another parameter or
mode on a tool a client already knows costs far less than another entry point.
Two tools that overlap enough to merge, and a tool nothing needs, are worth a
pull request of their own. Where a capability genuinely cannot live on an
existing tool, a new tool is possible, but it has to make its case: the pull
request says why no existing tool can carry it and why it is worth the cost to
every other tool, and it raises the limit in that test as a visible part of the
change. Room under a raised ceiling is not itself a reason.

**Prompt names are public surface too.** A client that has surfaced
`whats_wrong` as a slash command breaks when it is renamed, exactly as a saved
prompt breaks when a tool is. They are frozen at 1.0 on the same terms, and
`test/mcpPrompts.test.ts` asserts that no prompt names a tool that does not
exist, so a rename fails there rather than silently in someone's client.

**A resource must mirror a tool, never originate.** Client support for
resources is uneven and arr-mcp has to work on all of them, so anything only a
resource could answer would be unreachable wherever they are not surfaced. When
a resource needs a fact no tool reports, the fix is to extend the tool: that is
why `get_stack_health` reports per-instance permissions.

## Adding a service adapter

The highest-value contribution, and deliberately self-contained. Ten steps,
each with a worked example already in the tree.

### Which services qualify

An adapter is not a patch that lands and is finished. It is a standing
commitment to track someone else's release schedule, for a service the
maintainer very likely does not run and therefore cannot exercise in review,
only read. When it breaks, it breaks here, and the bug report arrives here.

That cost is worth paying for a service people actually run, that makes
arr-mcp better at its one job, and not for one that will not exist in a year.
The two are hard to tell apart at the moment of the pull request, so the bar is
written down in advance. Four things it is trying to establish, and the checks
that stand in for them:

**Survival: will this still be here?**

- The service's first public release is **at least a year old**, and it has
  **commits within the last sixty days**. Both halves, because neither implies
  the other: most self-hosted projects that die do so in their first months,
  and a project can clear that and then be abandoned with its version number
  intact. A year is also roughly the horizon the adapter has to keep working
  over.

**Stability: will the adapter still work?**

- **1.0 or later**, or a documented, versioned API with a stated compatibility
  policy. A pre-1.0 API is free to move, and an adapter pinned to one breaks on
  the service's schedule rather than ours.
- **Published API documentation.** OpenAPI is preferred and earns code
  generation for free, but several adapters here are hand-written against a
  plain written reference, and that is enough.

**Demand: does anyone want it?**

- **Packaged where people deploy**: Unraid Community Applications, TrueNAS
  apps, linuxserver.io, or an official image with meaningful pull counts. Stars
  can be manufactured; a place in a distribution channel is harder to.
- **Someone other than the service's own author has asked for it.** The author
  is the last person able to tell whether anyone *else* wants the integration.

**Fit: does it belong in this server?**

- **It sits on the chain `diagnose_media` walks**: requested, managed, monitored,
  downloaded, indexed, imported, scanned. arr-mcp exists because the interesting
  questions live between services. A service that cannot make `diagnose_media` smarter
  is a second product, not a seventeenth adapter.
- **It adds no new tool**, or the pull request argues explicitly for the one it
  adds. The tool ceiling above is already reached, so that argument has
  to justify raising it, and a new service does not get to raise it quietly.
- **It introduces no new risk class.** Code execution, credential brokering, or
  outbound requests to hosts the operator never configured are changes to the
  security model. Those get decided on their own terms, never as a side effect
  of adding an adapter.

This is a floor for what will be considered, not a ceiling on what can be
accepted. Any of it can be waived (on the pull request, in writing, with the
reason) and a rewrite shipping from a fresh repository is exactly what that is
for. An adapter that misses on age alone is worth an issue rather than a
weekend: the answer to that one is a date, not a no.

### What would be accepted today

The concrete answer, current as of 2026-11-02, grouped by slot on the chain: a
second service in a slot that already exists is a small, shaped change, and a
service in no slot at all is a different product.

**Managed: what decides something should exist**

- **Lidarr: the rest of it.** The adapter has shipped, with twenty-eight
  capabilities; [docs/tools.md](docs/tools.md) says what each tool does with
  it. Most of them are the shared `arr*` helpers with `kind: 'artist'` or
  `resource: 'artist'`. All 22 capture endpoints were exercised against a live
  Lidarr 3.1.6.5079 and the fixtures are committed, but two have no rows: tag
  and indexer are empty on a fresh instance. Tags are read anyway, with the
  shared `readTags` and the spec's `id` and `label`. The indexer row shape
  still needs a capture against a library with real activity before a read
  adapter can claim it.

  **The design constraint.** Music sits in the merged index as its own `kind`,
  `artist`, and joins because its identity is a MusicBrainz MBID: a GUID, where
  films and series key on integer TMDB, TVDB and IMDb ids. Jellyfin and Emby
  publish the same GUID on an album artist and Plex on an artist in a music
  section, so the join works, and it is namespaced by kind, so an MBID can never
  collide with the integer spaces. `get_media_details` answers for an artist by
  Lidarr id, and refuses one asked for by title, naming `get_media_details` with
  `detail: "full"` for the albums and `get_library`'s `kind: "artist"` for the
  artist list, rather than reporting it as absent. `diagnose_media` walks an artist,
  by name or by Lidarr id. `fix_metadata` repairs an artist's music by
  rewriting the tags in its files from Lidarr, by `id: "lidarr:<artistId>"`;
  an artist asked for by name is not retagged. The music read is its own source
  in a library build, so a failed or absent one reports `unknown` presence
  rather than claiming every artist is `arr_only`. It runs only when a Lidarr is
  configured: with no artist row to join to, it would add the whole music
  collection as `jellyfin_only`.

  **What its API does not say out loud.** Three media levels, so `resource:
  'movie' | 'series'` in the shared `arr*.ts` helpers does not apply. Two
  profiles gate what gets monitored: quality and metadata. `RootFolderResource`
  carries no `unmappedFolders`, and it does carry default profile and monitor
  fields the shared `RootFolder` type has no room for. History ordinals move
  too: `downloadIgnored` is 10, where Sonarr has it at 7. An *artist* carries an
  added date, so `sort: "added"` works for music; an *album* has no added date
  and no per-album quality, which is why the library rows on artists and albums
  live under `get_media_details`.

**Imported and played: the library a person opens**

- **Plex: more testers.** The adapter has shipped. Its nine read endpoints
  were captured from a volunteer's live 1.43.3.10896 and are contracted in
  `test/contract.test.ts`; `trigger_scan` and `fix_metadata` have run on live
  servers, so coverage is two servers' worth.
  Testers on a different version or library shape are welcome, particularly
  for the managed-user-token case `docs/tools.md` flags as unconfirmed.

  **The design still governs.** Plex's usual auth brokers through plex.tv:
  credential brokering *and* an outbound request to a host the operator never
  configured, which is the risk class above. This adapter takes an
  operator-supplied `X-Plex-Token` and talks only to the configured local
  server, never plex.tv. That constraint holds for any future change here.

**Beside the chain: the live TV the same media servers play**

- **Dispatcharr: writes.** The adapter has shipped, read-only, by maintainer
  waiver on 2026-11-03. It missed three checks above: it is pre-1.0, only the
  maintainer asked for it, and live TV never passes through the chain `diagnose_media`
  walks. The waiver rests on one thing: Dispatcharr is where the Plex and
  Jellyfin servers arr-mcp already watches get their live TV, so a failing
  playlist or guide is a fault in the stack `get_stack_health` is asked about. That
  precedent does not extend to analytics or other services that merely sit
  near a media server; Tautulli, next, has a waiver of its own. Building
  playlists, that is channel profiles, needs its own case: it spends at least
  one new tool against the ceiling, and its writes change what every client of
  that playlist sees.

**Beside the chain: what playback says about the next download**

- **Tracearr: the plays themselves.** The adapter has shipped, read-only, by
  maintainer waiver on 2026-12-19, with its health in `get_stack_health`,
  what transcoded in `get_playback`, and whether anyone played a title in
  `get_library` and the `delete_media` preview. It
  missed two checks above: only the maintainer asked for it, and play tracking
  never passes through the chain `diagnose_media` walks. The waiver rests on the
  same reason as Tautulli's, next: what transcodes, and what nobody watches,
  is a reason to change what Radarr and Sonarr keep and download. Jellyfin keeps
  no record of a past transcode either. It reads its history for
  that and nothing else: account rules, stream limits and per-person statistics
  stay out, and another person's plays need `allow_other_users`.

- **Tdarr: what is waiting or failed.** The adapter has shipped, read-only, asked
  for in [#805](https://github.com/bardesss/arr-mcp/issues/805). `get_stack_health`
  has its nodes and file counts, and `diagnose_media` mentions a waiting or failed
  file without changing the verdict, since Tdarr works on files that are already
  imported. Its `cruddb` route can also write and delete, so the adapter sends
  `getById` and nothing else, and `test/tdarr.test.ts` holds it to that. The
  maintainer does not run Tdarr, so a change needs testing on a live one.

- **Tautulli: help wanted, read-only.** Accepted by maintainer waiver on
  2026-12-19, and not built yet. It misses one check above: watch analytics never
  pass through the chain `diagnose_media` walks. The waiver rests on
  [#780](https://github.com/bardesss/arr-mcp/issues/780): which files transcode,
  and why, is a reason to change what Radarr and Sonarr download next, and
  Plex's own history rows do not say whether a play was transcoded.

  **The scope is narrow.** Reads only, limited to what transcodes and why, and
  preferably in an existing tool. General watch statistics stay out, and changing
  a profile stays a separate step. Another person's plays need
  `allow_other_users`, as they do in `get_playback`. The maintainer runs neither
  Plex nor Tautulli, so a pull request needs fixtures from a live instance.

**Beside the chain: the books the same stack downloads**

- **Shelfmark: audiobooks.** The adapter has shipped by maintainer
  waiver on 2026-11-05. It missed two checks above: only the maintainer asked for
  it, and a book never passes through the chain `diagnose_media` walks, so `diagnose_media`
  leaves its queue out. It also comes close to the risk-class check:
  `SHELFMARK_API_KEY` is root-equivalent, and an install with authentication on
  needs it to find or grab a book; with no authentication set up there is no key to
  store, and the read-only key still gives `get_stack_health`. The waiver rests on one
  thing: Shelfmark is a downloader run beside the rest of the stack, and finding,
  grabbing, cancelling and retrying a book fit the existing `search_media`,
  `get_releases`, `grab_release`, `remove_queue_item`, `retry_download` and
  `get_history` with no new tool. Ebooks only so far.

- **Grimmory.** The adapter and its writes are in, by maintainer waiver on
  2026-11-07. The writes cover rescans, deletes, the Bookdrop, read status and
  metadata. It missed three checks above: the project is eight months old
  (first release 2026-03-20), only the maintainer asked for it, and a book never
  passes through the chain `diagnose_media` walks, so `diagnose_media` refuses one.
  Grimmory is the one book library with a management API to build on, and the
  maintainer runs it, so every change gets tested against a live v3.5.0. The
  rest of the waiver is Shelfmark's: the books
  the stack downloads have to land somewhere, and without the library half
  `get_stack_health` can see a download finish and never see where it went. The risk
  class holds, since it stores a username and password as Transmission and
  qBittorrent do, and talks only to the configured host. The waiver covers
  Grimmory alone. A Chaptarr request still waits for its date.

Named and **not** accepted, so nobody spends a weekend finding out:

- **Readarr.** Archived upstream. Nothing to track.
- **Chaptarr.** Public since June 2026, so it misses on age alone: a date, not
  a no.
- **Recyclarr.** A config sync tool rather than a service with state worth
  asking about. There is no question `diagnose_media` would put to it.
- **autobrr.** Sits beside the chain rather than on it; it filters releases
  into a client this server already reads. It would spend new tools to answer
  questions the queue mostly already answers.

Anything not named here is undecided rather than refused. Ask in an issue and it
gets held against the four checks above, which is cheaper for everyone than
finding out afterwards.

**You will have to test it yourself, properly.** Unless the maintainer runs the
service ([who tests which service](#who-tests-which-service)), your testing is
the only testing it gets before it ships.

Concretely: run it against your own live instance, say in the pull request what
you tested and against which version, and capture fixtures from the real service
rather than writing them by hand. A test that passes against an invented shape
proves nothing about the service it claims to support.

If you are testing someone else's build rather than your own, ask for a preview
image on the issue. The maintainer can publish any branch to
`ghcr.io/bardesss/arr-mcp:preview-<name>` with the **Preview image** workflow, so
you change one line of your compose file instead of installing a toolchain. A
preview reports a version like `preview-plex-a1b2c3d` on `/healthz`, which is
what a useful bug report quotes. It is not a release and never moves `latest`.

And write down whatever surprised you. Every adapter here carries a note about
something its API does that the documentation does not mention: SABnzbd
reporting gigabytes as a string, Sonarr's rating arriving unlabelled, Jellyfin
localising its task names. Those notes have prevented more bugs than the code
around them.

1. **Add the service id** to `ServiceIdSchema` in `src/config/schema.ts`, its
   row in `SERVICES`, and its entry in `ConfigByService`. Reuse
   `KeyedServiceSchema` unless the service authenticates differently. The row
   says the rest: `multi(...)` for a service that can be configured twice,
   `single(...)` for one that cannot, and `readOnly(...)` for one arr-mcp never
   writes to, which forces its write permissions off, as Cleanuparr, Reclaimerr
   and Dispatcharr do. The config UI and the management API read which fields a
   service has, and which it needs, off that row's schema. `test/config.test.ts`
   is where the config cases go.
2. **Set its minimum version** in `MINIMUM_VERSIONS` in
   `src/services/versions.ts`, with a comment saying what the floor rests on.
   It is a `Record<ServiceId, …>`, so a missing entry is a compile error rather
   than a silent gap; `test/versions.test.ts` covers it.
3. **Pick or write an auth strategy** in `src/core/auth.ts`. The existing shapes
   cover most services; write a new one only if the service does something
   genuinely different, as Transmission's session handshake and qBittorrent's
   cookie login do.
4. **Add its endpoints** to `ENDPOINTS` in `scripts/capture-fixtures.ts` and run
   `npm run capture -- <your-service>` against a live instance. Name the service:
   the bare command rewrites every fixture your config can reach. Review the diff.
5. **Write the adapter** in `src/services/<id>.ts`, implementing `ServiceAdapter`
   plus whichever capability interfaces the service actually supports. A
   capability no existing service has gets its interface and type guard in
   `src/services/types.ts`, and the tools that should use it (usually
   `get_stack_health` and `diagnose_media`'s `chain.ts` and `evidence.ts`) read it
   through that guard.
   `src/services/sonarr.ts` is the simplest example; `src/services/transmission.ts`
   and `src/services/qbittorrent.ts` are the most unusual.
   A media server implements `PlaybackCapable`, `UserLibraryCapable` and
   `UserDirectoryCapable` (together `MediaServerAdapter`). At most two may be
   configured, and with two `primary_media_server` names the one
   `get_library`'s `presence` join reads, because that join needs a single
   counterparty.
6. **Decide whether it can be configured twice**, and say so in the adapter.
   Ten of the twenty-five services can be. Copying `plex.ts` gets you
   `readonly id: string = '<type>'`, the *single*-instance shape, which fails
   closed if wrong. Making it multi-instance is four moves:

   - accept its entry from `ConfigByService` in `src/config/schema.ts`: that
     entry carries a phantom `__service` tag, so taking the bare config type
     instead silently gives up the check that stops your adapter being handed
     another service's config,
   - set `readonly instance` from `config.name`,
   - derive `readonly id` with `instanceId()` rather than a type literal,
   - **pass `this.id` into `ServiceHttp`, not the type literal.**

   That last one is the trap. `ServiceHttp` puts the id it was given into every
   error it raises, so a hardcoded literal there produces errors blaming
   `qbittorrent` when the failure was `qbittorrent/vpn`. A service that
   authenticates *outside* `ServiceHttp`, as qBittorrent does, needs the same
   care in its own login path.

7. **Declare its contract** in `test/contract.test.ts`: the response fields your
   adapter reads. Omit the `spec` when the service publishes no OpenAPI document.
8. **Register it** in `src/services/registry.ts`, and add cases for what it
   serves to `scripts/integration.ts` so a live run exercises it.
9. **Draw it an icon** in `src/web/icons.ts`: stroke-only, `currentColor`, on
   the same 24×24 grid as the rest, saying what kind of thing the service is
   rather than which one. The UI uses one drawn set rather than per-service
   artwork, so a new icon is drawn to match the others instead of sourced. A
   test fails if a service id has no icon.
10. **Document it** in `docs/configuration.md` (its config block) and
    `docs/tools.md` (what each tool now says about it), and add it to the
    service line, requirements and thanks in the README.

An adapter must:

- return a `ConnectionDiagnosis` from `testConnection`, **never a boolean** and
  **never a thrown error**: use `diagnoseConnection`, which every adapter shares
- accept an injectable `fetch` so it is testable without the service
- **not implement a capability it has no fixture for.** Prowlarr is not
  `DiskSpaceCapable` because its diskspace endpoint 404s. A method nothing has
  tested is a method `get_stack_health` will call in production

Transport concerns (timeouts, retries, the circuit breaker, error
classification) belong to `ServiceHttp` and must not be reimplemented in an
adapter. If a service needs behaviour `ServiceHttp` does not have, that is a
change to `ServiceHttp`, so every service gets it.

### If your service returns free text

Release names, overviews, file paths and user notes must be passed through
`fenceText` **in the adapter**, at the point the value enters our types, not in
a tool, where one forgotten field is a silent hole. `test/injection.test.ts`
asserts the fence holds; add a case there if your service can return something
the existing ones do not cover.

**Match on stable identifiers, not on display strings.** Radarr runs three
tasks whose names contain "Refresh", only one of which is the library scan, and
Jellyfin's task names are localised (a Dutch server returns "Mediabibliotheek
scannen").

Nine of the twenty-five services publish no usable OpenAPI spec, and seven more
have hand-written adapters anyway, so the adapter interface is defined by us and
must stay hand-writable. Code generation is an implementation detail inside an
adapter, never the shape of the contract.

A spec-less service has nothing for the nightly drift job to fetch: its
contract is the fields declared in `test/contract.test.ts`, checked against
committed fixtures. That catches us breaking our own adapter, not the service
changing underneath it; only recapturing fixtures against a live instance does
that.

## Adding a write tool

Write tools are **not** registered like read tools. Use `registerWriteTool`
(`src/tools/write.ts`) and supply only two callbacks:

- `plan(args)`: resolves the arguments into a `WritePlan`: the concrete
  `target` id, a one-sentence `summary`, and an itemised `effects` list. It must
  not mutate anything. Set `noop: true` when there is nothing to do, and the
  harness skips the confirmation rather than asking the user to approve a
  no-op.
- `apply(plan, args)`: performs the write. It is reached only after the
  permission tier passed, a valid single-use confirmation token was presented,
  and an audit row was opened.

The four §10 guarantees (the tier check, `dry_run`, the audit trail, the
confirmation handshake) are properties of the harness, not of your tool. Do not
reimplement any of them, and do not call an adapter's write method from `plan`:
the preview phase must be incapable of mutating.

`src/tools/triggerSearch.ts` is the worked example. Note two things it does that
yours should:

- **`service` is derived from the arguments**, not fixed, for a tool spanning
  more than one service. A fixed id would check Sonarr writes against Radarr's
  `permissions` block.
- **It takes `service` + `id`, never a title.** Fuzzy title resolution is fine
  when a wrong match costs a wrong answer; it is not fine when it costs an
  action against the wrong item.

Pick the tier by what an undo costs. `safe` is anything the service can reverse:
monitor, unmonitor, trigger a search. `destructive` is anything that loses
data: files on disk, a request's history, a blocklist entry. When unsure, it is
`destructive`; the cost of over-classifying is one config flag, and the cost of
under-classifying is someone's library.

## Working on the config UI

Server rendered from `src/web/`, no build step and no framework. `tsc` does not
emit non-TypeScript files, so **assets live in modules, not in a `public/`
directory**: a static file would work in development and be silently missing
from the Docker image.

Three rules, each of which exists because breaking it is quiet rather than
loud:

- **Every interpolation goes through `html`/`esc`.** Release names from public
  indexers reach the log table and the audit view, and they are the most
  attacker-controllable strings in the system (§11). `raw()` is the only escape
  hatch and has to be written on purpose.
- **The live log stream is JSON, and the client builds rows with
  `textContent`.** Not `innerHTML`: that surface carries indexer text on a
  timer, and building nodes makes an XSS impossible. The default-user suggestions work the
  same way: they arrive from `/ui/config/users.json` as JSON and are built with
  `option.value` and `textContent`, and the field works unscripted. So does the
  dashboard: each service row is filled from `/ui/health.json?instance=<id>`
  after the page loads, and every string it shows was built by `healthRowView`
  on the server, so the table the server renders and the one the script fills
  cannot drift apart. A test asserts the script assigns no `innerHTML`.
- **A secret is never rendered back.** API keys, the NZBGet and torrent-client
  passwords and the UI password all render as empty fields meaning *unchanged*. That is also
  why an empty field can never mean "clear this": clearing is expressed by
  switching the service off.

Anything a config change can invalidate belongs in `core/runtime.ts`, behind
the snapshot swap, and is read **per request** rather than captured when the
app is built. Two things
deliberately live outside the snapshot and survive a reload: confirmation
tokens, because a write handshake spans two calls, and sessions, because a
config edit must not log you out of the page you are editing from.

A new config key needs a place in the [management API](docs/api.md) too, or a
reason it stays on the page. `test/apiParity.test.ts` lists every key, service
fields included, and fails on one it has not placed.

## Vendored API specs

`specs/*.json` are upstream OpenAPI documents, refreshed by `npm run specs:fetch`
and regenerated into `src/services/generated/` by `npm run codegen`. Both are
committed, and they move together. A nightly workflow does both and opens a PR
when either changes, so **review `specs/` in that diff**; the generated files
are output, not meant to be read by hand.

Radarr, Sonarr, Whisparr, Lidarr, Prowlarr, Jellyfin, Seerr, Profilarr and Grimmory are generated.
Bazarr, SABnzbd, NZBGet, Transmission, qBittorrent, Deluge, Plex and Cleanuparr
publish no usable spec and are hand-written against recorded fixtures.
Reclaimerr publishes OpenAPI at `/api/v1/openapi.json`, but its adapter reads
seven endpoints and is hand-written too, against fixtures captured from 0.6.5.
Dispatcharr serves OpenAPI only at runtime (`/api/swagger.json`), with nothing
committed for the nightly check to fetch, so its adapter is hand-written against
fixtures captured from 0.33.0 and pins the minor it was written for instead.
Shelfmark publishes no spec, only a written API page, and is hand-written
against fixtures captured from v1.6.1. SuggestArr serves OpenAPI at runtime on
its public `/api/v1`, and its adapter reads few enough fields that it is not
vendored either, against fixtures captured from v3.5.0. Tracearr serves OpenAPI
at runtime too, behind its API key, and its adapter reads four routes. Tdarr
shows its API docs inside the running server, and its adapter reads three
routes, against fixtures captured from 2.86.01. Maintainerr serves
OpenAPI only at
runtime (`/api/swagger-json`), so its adapter is hand-written against fixtures
captured from 3.33.0. Emby serves its swagger only from the running server, so
its dialect of the Jellyfin adapter is contracted against fixtures captured
from 4.10.2.0.

### The nightly compatibility check

The same workflow runs `test/contract.test.ts` against the freshly fetched
specs and `npm run typecheck` against the types regenerated from them, so it
can tell an upstream change that breaks this project from one that does not.
The two catch different halves: the contract test, a field an adapter reads
that is no longer declared; the typecheck, one that changed shape under a
mapper. A red run means either; the PR body names the failing entries.

The PR is opened with `DRIFT_PR_TOKEN`, a repo secret holding a fine-grained
PAT limited to this repository with read and write on Contents and Pull
requests. A PR opened with the default `GITHUB_TOKEN` raises no `pull_request`
event, so CI would never run on it, and dispatching `ci.yml` against the branch
does not help: those check runs land on the commit but do not count for the PR.
If the secret is missing or the token has expired, the job falls back to
`GITHUB_TOKEN` and the PR opens with no checks. Close and reopen it to run CI,
then renew the token. The thirteen hand-written services are invisible to this
check: only a live call catches their drift.

Two things worth knowing before you touch this:

- **The generator runs through `npx` at a pinned version, not as a
  devDependency.** `openapi-typescript` requires `typescript@^5.x` and this
  project is pinned to TypeScript 6, so a local install cannot resolve.
- **The generated types are nullable where the spec says nullable.** If a mapper
  fails to typecheck against them, fix the mapper; do not widen it with a cast.

## Testing the Proxmox scripts

No maintainer runs Proxmox, so a change under `proxmox/` merges on the text
guards in `test/proxmoxScripts.test.ts` and then needs a volunteer with a PVE
host to run it for real. Point `COMMUNITY_SCRIPTS_URL` at the raw `proxmox/`
base of the branch under test and run `proxmox/ct/arr-mcp.sh` from the host.
Two runs cover it:

- **A fresh install.** `systemctl show -p User arr-mcp` prints `User=arr-mcp`,
  `stat -c %U /config/config.yaml` prints `arr-mcp` once the instance is
  claimed, and saving a service in the UI succeeds.
- **An `update` over an existing root install.** The same three checks pass,
  the existing config survives, and `grep CORE_URL /usr/bin/update` after the
  update shows the pinned commit.

Report results on #265, or open a new issue.

## Screenshots

`screenshots/` is regenerated, never taken by hand:

```bash
npx playwright install chromium   # once; the npm package ships no browser
npm run screenshots
```

Every page in `docs/` and the README comes from `scripts/lib/uiFixture.ts`:
invented services, frozen timestamps, no config read and no service contacted,
because these pages render token names, the MCP endpoint host and every service
URL, and `screenshots/` is public. The fixture is typed against the page
functions' own parameters, so a page that gains a required field fails
`npm run typecheck`.

## Recorded fixtures

Adapter tests run against real responses captured once from a live stack, so
neither CI nor a contributor needs one. Maintainers refresh them with:

```bash
npm run capture            # reads ./config/config.yaml, never prints credentials
npm run capture -- plex    # only that service, leaving every other fixture alone
```

Set `ARR_MCP_CAPTURE_CONFIG` to read credentials from outside the repo.

**Name the service unless you mean to refresh all of them.** The bare command
captures every service your config holds, rewriting fixtures for services
nobody asked about with your data. An unknown name is refused rather than
silently capturing nothing.

**Naming it does not narrow it to one endpoint.** `-- plex` still rewrites every
Plex fixture with your own server's data, and the adapter tests fail on the
drift. Keep the file you were asked for and `git checkout` the rest.

**A path with no live capture says so.** A read or write whose response was
never recorded from, or confirmed against, a real service gets a row in the
table in `docs/writes.md` ("Not yet run against a live service"), and an
`**Unverified live** (<service>): <what>.` line in its tool's section of
`docs/tools.md` when the tool has one. `test/unverifiedLive.test.ts` keeps the
two in step. Removing the row and the line is part of the pull request that
adds the capture or confirms the run.

**A claim without a capture is allowed only when the spec says it is the same.**
Whisparr is a Sonarr fork, so it reads logs, history, download traces and
running commands through Sonarr's helpers on Sonarr's captures. That holds only
while `specs/whisparr.json` and `specs/sonarr.json` agree on every schema and
path those helpers read, which `test/whisparrInherited.test.ts` checks. When it
fails, capture Whisparr or unclaim the capability. Each such claim also keeps
its `**Unverified live**` line and table row.

### Webhook payloads

An *arr sends these rather than answering a request, so they have their own script:

```bash
npm run capture:webhooks          # port 9099, or pass another
```

It prints a URL per service and a password that exists only for that run. Add a
Webhook connection in the *arr with those, press Test, then cause the real events.
Each event type keeps one file in `test/fixtures/webhooks/<service>/`, and a repeat
overwrites it. Radarr, Sonarr and Lidarr only: Whisparr is refused because titles
are kept, and on Whisparr the titles are the sensitive part.

**Read every file before committing it.** Paths, release names, indexers and
download ids are replaced by field name, so a field nobody has seen yet can get
through. Re-adding a series you deleted may start a search and real downloads, so
leave that option off if you don't want them.

The script scrubs two different things, and the distinction matters:

- **Credentials**: every configured API key and password, plus any
  secret-named field. It then **refuses to write the file** if one survived.
- **Identity**: account names, email addresses, avatar URLs (a gravatar URL
  embeds a hash of the email), indexer names and URLs, every configured host,
  and private IPv4 literals. None of these is a secret; all of them are
  permanent once committed to a public repository.

Identity scrubbing is declared **per endpoint**, not by key name, and that is
deliberate: `Name` is an account on Jellyfin's `/Users` and a scheduled task on
`/ScheduledTasks`. A blanket rule on the key would destroy the fixture that
tells us which task scans the library.

Real film and series titles are kept: they are not sensitive and they keep the
fixtures realistic.

`test/fixtures.test.ts` re-checks every committed fixture on every PR, on key
names and value shape, since CI does not have the secrets themselves.

Review `git diff test/fixtures/` before committing regardless.

## Reporting a bug

Please include service versions, your arr-mcp version, and redacted logs.
Redact API keys and MCP tokens.
