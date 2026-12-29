<div align="center">

<img src="assets/logo.svg" alt="" width="64" height="64">

# arr-mcp

### Talk to your entire media stack. One server, one endpoint, one conversation.

**Radarr · Sonarr · Whisparr · Lidarr · Prowlarr · Bazarr · Jellyfin · Emby · Plex · Seerr · SABnzbd · NZBGet · Transmission · qBittorrent · Deluge · Profilarr · Cleanuparr · Reclaimerr · Maintainerr · Dispatcharr · Shelfmark · Grimmory · SuggestArr · Tracearr · Tdarr**

[![Release](https://img.shields.io/github/v/release/bardesss/arr-mcp?style=flat-square&color=6f42c1)](https://github.com/bardesss/arr-mcp/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/bardesss/arr-mcp/release.yml?branch=main&label=build&style=flat-square)](https://github.com/bardesss/arr-mcp/actions)
[![Image](https://img.shields.io/badge/ghcr.io-arr--mcp-2496ed?style=flat-square&logo=docker&logoColor=white)](https://github.com/bardesss/arr-mcp/pkgs/container/arr-mcp)
[![Platforms](https://img.shields.io/badge/platforms-amd64%20%C2%B7%20arm64-555?style=flat-square)](https://github.com/bardesss/arr-mcp/pkgs/container/arr-mcp)
[![Licence](https://img.shields.io/badge/licence-MIT-green?style=flat-square)](LICENSE)

<img src="screenshots/dashboard-dark.png" alt="The arr-mcp dashboard: tiles for services, health checks, tokens and writes, a Needs attention list, one row per service grouped by role with version, latency, write permission and status, and the MCP endpoint ready to copy" width="880">

</div>

## Everyone else ships one MCP server per service. This is one for the stack.

That difference is the whole point, because the interesting questions live
*between* services:

> *"Why isn't the film I requested on Tuesday showing up in Jellyfin?"*

No single service can answer that. It spans Seerr, Radarr, Prowlarr, SABnzbd and
Jellyfin. Five APIs, five sets of ids, five half-answers. arr-mcp correlates
them and hands back the causal chain:

```
diagnose_media { query: "Blade" }
```

> No file on disk yet. Trigger a search in Radarr or Sonarr. Nothing is
> downloading and no indexer reported a failure.

It even answers with a service down, and tells you which part it could not
check rather than guessing across the hole.

## Why not point your agent at the APIs directly?

You can, and for one service it works fine. Across a whole stack, arr-mcp takes
care of the parts that go wrong:

- **Your API keys stay on the server.** An agent that calls Radarr itself has to
  hold Radarr's key, which allows everything. Here it gets one MCP token, with
  its own tier and expiry.
- **Writes have brakes.** A raw API deletes on the first request. arr-mcp keeps
  writes off until you allow them per service, shows a preview first and records
  every attempt.
- **The ids are already matched.** The same film has a different id in Radarr,
  Seerr and Jellyfin. arr-mcp joins them, so the agent does not have to work that
  out again in every conversation.
- **Answers cost fewer tokens.** A full library from one service can be
  megabytes of JSON. arr-mcp trims it, pages it and says when something is
  missing. The tool list itself does take up context, and
  [What it costs your context](#what-it-costs-your-context) has the numbers.

## Why people run it

|  | |
| --- | --- |
| 🔍 **`diagnose_media` answers what no single service can** | Walks the whole chain (requested, managed, monitored, downloaded, indexed, imported, scanned) and names the *first* thing that explains the absence. |
| 🗂️ **A record that outlives the title** | Deleting a title deletes its history. Turn on the [library event log](docs/configuration.md#the-library-event-log) and arr-mcp keeps what Radarr, Sonarr and Lidarr report, so `get_history` and `diagnose_media` can still tell you what happened to it. |
| 🧮 **Quality profiles that cannot do what they say** | A minimum score nothing can reach, a language preferred but never required, a format scored where its wider twin sits at zero. Hand-built or synced from TRaSH Guides through Profilarr, the same checks apply. The arithmetic ones are proved rather than guessed, and every fix names a change to make in Profilarr, which owns them. |
| 🛡️ **Indexer text is data, never instruction** | Release names from public indexers are attacker-controllable and flow straight into model context. arr-mcp fences every one of them. |
| ✋ **Writes are opt-in, previewed, recorded** | Off until you turn them on, per service. Every write shows you exactly what it would do and waits for confirmation, and lands in an audit trail either way. |
| 🖥️ **A config page that diagnoses** | Add services from a browser, see what is broken *and what to do about it*, read the logs and the write audit. No YAML required. |
| 📚 **Forty-four tools, one vocabulary** | Every list pages the same way and answers readably whether or not your client reads `structuredContent`, every error names the config key that would fix it, every write takes ids rather than titles. |
| 🪶 **It is careful with your context** | Twenty-five services behind one server, and a four-service stack still lists 36 tools for about 21,000 tokens. Tools your stack cannot use, kinds it does not hold and sentences about services you do not run are never sent. |

## Quick start: about two minutes

Also in the repo as [`docker-compose.example.yml`](docker-compose.example.yml).
**On Unraid**, use [`unraid/arr-mcp.xml`](unraid/arr-mcp.xml) instead: a
Community Applications template with the appdata path and `99:100` ownership
already set. It is not listed in CA yet, so for now drop it into
`/boot/config/plugins/dockerMan/templates-user/` and pick it from the template
list under **Add Container**. Steps 1 to 3 below are the same once it starts.

**On Proxmox VE**, [`proxmox/`](proxmox/) builds an unprivileged Debian LXC
from source instead, no Docker anywhere. Run it on the host, not in a guest:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/bardesss/arr-mcp/main/proxmox/ct/arr-mcp.sh)"
```

It defaults to 2 cores, 2 GB and 8 GB of disk. The memory is sized for the
optional [IMDb ingest](docs/imdb.md), not for serving. `config.yaml`, the MCP
tokens (hashed) and the databases live in `/config`, which an update does not touch; run
`update` inside the container to rebuild it from the latest release. Re-running
the command above on the host builds a second container instead. If it installs
but never answers, `journalctl -u arr-mcp` is the log.

It follows the Community Scripts conventions but is not in their catalogue. One
tester has reported a clean install so far, and arm64 has not been tried, so the
script asks rather than assuming. Either way,
[open an issue](https://github.com/bardesss/arr-mcp/issues/new/choose). Steps 1
to 3 below are the same once it boots.

```yaml
services:
  arr-mcp:
    image: ghcr.io/bardesss/arr-mcp:latest
    container_name: arr-mcp
    ports:
      # This machine only, until you have claimed it (step 2). Then change it
      # to 6060:6060 to reach it from the rest of your network.
      - 127.0.0.1:6060:6060
    volumes:
      - ./config:/config
    environment:
      - PUID=1000
      - PGID=1000
      - TZ=Europe/Amsterdam
    restart: unless-stopped
```

`latest` is fine for most homelabs; [Which image tag](#which-image-tag) covers
`:2` and the others.

**1. Open `http://localhost:6060`** on the machine running Docker: the bare
host, no path. Nothing to read out of the container log. If that machine has no
browser, run `ssh -L 6060:127.0.0.1:6060 <user>@<host>` on your own computer and
open the same address there. On Unraid and Proxmox, open `http://<host>:6060`.

**2. Claim it.** The first page is a setup form rather than a sign-in: choose a
username and a password of at least 12 characters.

> [!IMPORTANT]
> Do this **before** exposing the port. Until it is claimed, whoever loads that
> page first owns the instance, and it holds every service's API key.

**3. Add your services**: **Add a service**, paste its URL and API key (for Plex,
its `X-Plex-Token`; for NZBGet, Transmission, qBittorrent and Grimmory, its username and password; for Deluge, its Web UI password; a Shelfmark with no authentication needs no key), save. It applies immediately; there is
no restart. Configure only what you run. **Find services**, next to it, looks
for them first: this host on each service's default port, the usual container
names, and, if you ask for it, a sweep of the address range around you. It
fills in the service and its address, and leaves the key to you. A config file
that will not parse does not take the container down: arr-mcp serves a repair
page with the error and an editor instead.

Your MCP client goes to `http://<host>:6060/mcp` with an MCP token. Create one on
the **Access** page, which also carries that address and a ready client config to
copy; the token itself is shown once, so copy it into your client straight away.
Each token has its own tier and expiry, see
[MCP tokens](docs/configuration.md#mcp-tokens). A client that can only be given a
URL, not a header, can carry the token as `?token=` instead; see
[`allow_token_in_url`](docs/configuration.md#allow_token_in_url). If you already
run an identity provider, `/mcp` also accepts short-lived OAuth 2.1 access
tokens, each with a scope that caps what that client may do, never more than
`config.yaml` already permits. See [`auth.oauth`](docs/configuration.md#authoauth). Everything
the UI does is still just `config.yaml`, and editing that by hand remains
supported. Clients that read the
[MCP Registry](https://registry.modelcontextprotocol.io) find it there as
`io.github.bardesss/arr-mcp`. It is also listed on Glama:

[![arr-mcp MCP server: quality and maintenance score on Glama](https://glama.ai/mcp/servers/bardesss/arr-mcp/badges/card.svg)](https://glama.ai/mcp/servers/bardesss/arr-mcp)

A client that launches its servers as child processes can run arr-mcp
[over stdio](docs/configuration.md#over-stdio) instead, with `--stdio`. That
connection is read-only; writes need `/mcp` and a token.

**Works with whatever you point at it.** A client asking for
`Accept: application/json`, or sending no `Accept` at all, gets one JSON object
back rather than a refusal for not also naming `text/event-stream`. A client
that accepts a stream still gets one. Even a refusal is JSON, so a plain `curl`
works as-is.

### Which image tag

| Tag | What a pull gets you | Pick it when |
|---|---|---|
| `latest` | The newest release, including the next major | You want new features without editing the compose file. The examples use this |
| `:2` | The newest 2.x release, never 3.0 | You update automatically and want no tool or parameter you rely on to go away |
| `:2.11` | Fixes to 2.11 only | You would rather approve each new tool surface yourself |
| `:2.11.4` | That release only | You need to stay on, or go back to, one version |
| `main` | The latest commit, released or not | You are testing a change |

Restarting the container does not update it. A new version arrives when you pull
one, or when a tool such as Watchtower does it for you. On `latest`, read the
[changelog](CHANGELOG.md) before moving to a new major.

Images are published for **amd64 and arm64**, so a Raspberry Pi or an
ARM NAS runs the same build as everything else.

## What you can ask it

Forty-four tools, but you never name them. You ask, and the model picks:

> *"What's downloading right now, and is anything stuck?"*
> *"What aired this week that I haven't watched?"*
> *"Which of my indexers are failing, and what did they say?"*
> *"Find me something highly rated from 1994 I don't already have."*
> *"Go and find Dutch subtitles for the film that just landed."*
> *"Not that release, grab the 1080p remux instead."*
> *"Why does this episode keep failing and never downloading?"*
> *"Pause SABnzbd, I need the bandwidth for an hour."*
> *"What are my seeding rules, and is anything still seeding past them?"*
> *"That download finished days ago and never got imported. Sort it out."*
> *"Put this series on the 4K profile and only monitor future seasons."*
> *"This profile says it wants Dutch but keeps grabbing English, why?"*
> *"Has anything in Radarr drifted from what Profilarr set?"*
> *"Why is the TV guide empty, and is my IPTV subscription about to run out?"*
> *"Did that book ever get imported, or is it still waiting in the Bookdrop?"*
> *"Which of my shows have metadata that does not match the files?"*
> *"These episode titles are wrong for the files. Fix them."*
> *"Unmonitor season 5 and delete its files."* Previewed first, always.

## Poster cards in Claude

In a client that renders [MCP Apps](https://github.com/modelcontextprotocol/ext-apps)
(Claude Desktop and claude.ai), a film or series comes back as a card rather
than a line of text. `get_media_details` shows one card: poster, blurred
backdrop, synopsis, genres, runtime or seasons, episode progress, a status badge
(available, monitored, downloading, unmonitored, not in library) with the
quality profile, and links to TMDB and IMDb. `search_media` and
`get_library` show a grid of up to twenty posters, each with its status.

<img src="screenshots/cards-detail-dark.png" alt="A detail card: poster, title and year, Series and Monitored badges, quality profile, seasons and genres, an episode progress bar, the synopsis and TMDB and IMDb links" width="560">
<img src="screenshots/cards-grid-light.png" alt="A grid of poster tiles, each with its status as a labelled pill on the poster, then its title, year and type; one tile without artwork shows its title on a plain background" width="560">

**Nothing to configure, and no TMDB key.** The artwork is what Radarr and Sonarr
already hold (`remoteUrl`, from TMDB and TheTVDB) and the poster paths Seerr
returns from TMDB. The card loads those images straight from `image.tmdb.org`
and `artworks.thetvdb.com`, the only hosts its CSP allows; your services' own
addresses and API keys never reach it. A title with no artwork, or whose image
will not load, gets a plain tile with its name.

**Nothing changes for any other client.** The text answer and
`structuredContent` are identical. The cards ride in the result's `_meta`, which
is not model context, and are only built for a client that says it renders MCP
Apps, or one that says nothing (stateless HTTP). `tools.media_cards: false` turns
them off. The cards are read-only for now.

## What it costs your context

One server in front of twenty-five services is the whole idea, and it would be a
poor trade if it arrived as a wall of text. Every tool's name, description and
schemas sit in your client's context from the moment it connects, so that bill
is measured and capped rather than left to grow:

- **Forty-four tools, and a forty-fifth fails the build.** Accuracy drops
  measurably past roughly forty of them, so new capability extends a tool
  wherever it fits.
- **A description stays under 1,000 characters**, and 29,000 for all of them
  together. It says what the tool is for and what makes a call go wrong; the
  field-by-field reference is a resource, read only when a client asks for it.
- **Your stack decides what is sent.** A write tool for a service you do not
  run is never listed, nor a kind nothing in your library holds, nor a sentence
  about Lidarr on a stack with no Lidarr. Radarr, Sonarr, SABnzbd and Jellyfin
  come to 36 tools and roughly 21,000 tokens, against 28,900 with everything
  listed.
- **The answers are shaped the same way.** The default `detail` is the cheap
  one, every list is paged and says when it was cut, and the poster cards ride
  in `_meta` rather than in the model's context.

[What a session costs](docs/tools.md#what-a-session-costs) has the figures per
stack and everything that is trimmed.

## Documentation

| | |
| --- | --- |
| **[Tools](docs/tools.md)** | All forty-four, what each answers, and the fields whose meaning is not obvious |
| **[Writes](docs/writes.md)** | Turning them on, the two tiers, and the preview-and-confirm handshake |
| **[Configuration](docs/configuration.md)** | `config.yaml`, the ten services that take a list, the media server's `default_user`, running two media servers side by side |
| **[Config UI](docs/config-ui.md)** | The six pages, and what each does that is not obvious |
| **[Management API](docs/api.md)** | JSON API for companion apps to see and manage services, settings and tokens, with named read or admin keys you create on the config page |
| **[IMDb ratings](docs/imdb.md)** | The only way to get an IMDb score for a series, and what it costs |
| **[Security](docs/security.md)** | The threat model, walked against the OWASP MCP Top 10, including what it does not solve |
| **[Contributing](CONTRIBUTING.md)** | [Which services qualify](CONTRIBUTING.md#which-services-qualify), how to add an adapter, and the rules an AI agent tends to break |

## Requirements

- At least one supported service, LAN-reachable: Radarr 4.0+, Sonarr 4.0+,
  Whisparr 2.x (V2 only, not Eros), Prowlarr 1.0+, Bazarr 1.4+, Jellyfin 10.9+, Emby 4.9.1.80+, Plex Media Server (no minimum enforced; verified on 1.43),
  Seerr 1.0+, SABnzbd 3.0+, NZBGet 21.0+, Transmission 3.0+, qBittorrent 4.1+, Deluge 2.0.3+, Profilarr 2.2.0+, Cleanuparr 2.10.0+, Reclaimerr 0.6.0+, Maintainerr 3.33.0+, Dispatcharr 0.33.0+, Shelfmark 1.5.0+, Grimmory 3.5.0+, SuggestArr 2.11.0+, Tracearr 2.7.0+, Tdarr 2.86.01+
- Lidarr 2.1.3+ for reading, monitoring, adding, changing and deleting artists,
  its queue, its wanted list and calendar, release search, `diagnose_media`,
  `trigger_scan`, `fix_metadata` and `get_stack_health`. Artists join to
  Jellyfin, Emby and Plex on the MusicBrainz artist id; [Tools](docs/tools.md)
  says what each tool does with them.
- Docker, or Node 24+ to run from source
- An MCP client. Protocol revision `2026-07-28` is the native one; clients on a
  2025-era revision are still served

The tool surface is the public API: renaming or removing a tool, a parameter or
a response field is a **major**, because that break is silent: a model stops
finding a renamed tool rather than raising an error. 2.0.0 removed what 1.x
had deprecated; the [changelog](CHANGELOG.md) lists each name with its
replacement.

## Contributing

**Contributions are welcome, and new service adapters most of all**:
[the list says in advance](CONTRIBUTING.md#what-would-be-accepted-today) which
would be accepted today, and which would not. An adapter is deliberately the
most self-contained thing in the codebase. Two things to know first: not every
service qualifies ([which services qualify](CONTRIBUTING.md#which-services-qualify)),
and **I cannot test a service I do not run**, so the second bar is that you tested
it against your own live instance and the PR says what you tested and against
which version.

**Eleven of the twenty-five services depend on contributors for testing**, because I
do not run them: [who tests which service, and on which
version](CONTRIBUTING.md#who-tests-which-service). qBittorrent needs it most:
only its login and health have been confirmed on a real server
([#147](../../issues/147)). If you run one of the eleven, a report of what worked
is a contribution too.

**AI-assisted contributions are welcome**, held to the same bar and no other;
arr-mcp is itself built with a coding agent. Point yours at
[CONTRIBUTING.md](CONTRIBUTING.md#if-you-are-working-with-a-coding-agent).

**Missing a tool?** [Open an issue](../../issues/new/choose) describing the
question you could not get answered rather than the tool you think should
exist. Often the answer is a new parameter on one that already exists.

## Security

arr-mcp is **not designed to be exposed to the internet.** The `/mcp` endpoint
requires a bearer token because "LAN-only" is a network assumption rather than a
security control. It fronts every service credential you configure and, once enabled, file
deletion, and a home network contains guest phones and IoT devices. Put it
behind a reverse proxy with TLS if it needs to leave the LAN, and pin
`allowed_hosts` if you do.

Beyond the network: writes are off until you enable them, every write is
previewed and confirmed before it acts, and everything a service returns is
fenced as data rather than instruction. Service credentials need not sit in
`config.yaml` either: `api_key_file` and `password_file` read a Docker, Podman
or systemd secret, and `${NAME}` reads an environment variable
([secrets from files or the environment](docs/configuration.md#secrets-from-files-or-the-environment)).
[Security](docs/security.md) walks all of it against the OWASP MCP Top 10, and
is equally explicit about what it does not solve. Found something?
[SECURITY.md](SECURITY.md).

## Contributors

Everyone who has had a pull request merged into arr-mcp. The grid updates on its
own as new contributors land, though it can take a few days to catch up.

[![Contributors](https://contrib.rocks/image?repo=Bardesss/arr-mcp)](https://github.com/Bardesss/arr-mcp/graphs/contributors)

The grid only shows commits tied to a GitHub account, so it misses
[@itapai](https://github.com/itapai) ([#249](../../pull/249)).

Testing counts as much as code here. Plex is verified because of [@Svnow132](https://github.com/Svnow132)
([#180](../../issues/180)) and [@davidgibbons](https://github.com/davidgibbons)
([#312](../../issues/312)).

So does a sharp eye: [@javi-dev](https://github.com/javi-dev) spotted the four bugs
fixed in [#820](../../pull/820).

## Thanks

arr-mcp is glue; the hard parts belong to other people. Nearly every service it
speaks to is free software maintained largely by volunteers: [Radarr](https://radarr.video),
[Sonarr](https://sonarr.tv), [Whisparr](https://github.com/Whisparr/Whisparr), [Lidarr](https://lidarr.audio),
[Prowlarr](https://prowlarr.com),
[Bazarr](https://www.bazarr.media), [Jellyfin](https://jellyfin.org),
[Seerr](https://github.com/seerr-team/seerr), [SABnzbd](https://sabnzbd.org),
[NZBGet](https://nzbget.com), [Transmission](https://transmissionbt.com), [qBittorrent](https://www.qbittorrent.org),
[Deluge](https://deluge-torrent.org),
[Profilarr](https://github.com/Dictionarry-Hub/profilarr), [Cleanuparr](https://github.com/Cleanuparr/Cleanuparr), [Reclaimerr](https://github.com/jessielw/Reclaimerr), [Maintainerr](https://github.com/Maintainerr/Maintainerr), [Dispatcharr](https://github.com/Dispatcharr/Dispatcharr), [Shelfmark](https://github.com/calibrain/shelfmark), [Grimmory](https://github.com/grimmory-tools/grimmory), [SuggestArr](https://github.com/giuseppe99barchetta/SuggestArr), [Tracearr](https://github.com/connorgallopo/Tracearr), [Tdarr](https://github.com/HaveAGitGat/Tdarr), as are the libraries it is built
on: [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk),
[Hono](https://hono.dev), [Zod](https://zod.dev), [Pino](https://getpino.io),
[better-sqlite3](https://github.com/WiseLibs/better-sqlite3),
[jose](https://github.com/panva/jose), [Vitest](https://vitest.dev),
[yaml](https://eemeli.org/yaml/) and
[TypeScript](https://www.typescriptlang.org). If you find arr-mcp useful,
consider supporting them first. [Plex](https://www.plex.tv) and
[Emby](https://emby.media) are the exceptions: commercial products, but their
APIs carry as much of the work as the rest.

When you enable the [IMDb dataset](docs/imdb.md): information courtesy of
[IMDb](https://www.imdb.com), used with permission, for personal and
non-commercial use.

## Licence

[MIT](LICENSE)
