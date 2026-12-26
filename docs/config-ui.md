# The config UI

`http://<host>:6060`. Six pages in a sidebar (behind a menu button on a phone), no restart, no hand-edited YAML.

> One page is not listed here: if `config.yaml` fails to load, arr-mcp serves a
> repair page instead of any of these. See
> [When config.yaml will not load](configuration.md#when-configyaml-will-not-load).

| Page | What it is for |
| --- | --- |
| Dashboard | Every service tested live, plus disk space, failed health checks, library scan staleness, and how many MCP tokens exist, with a warning for any that expire soon |
| Services | Add, edit, test and remove service instances one at a time; change credentials |
| Access | MCP tokens, management API keys, OAuth, which hosts and proxies are answered, and your sign-in |
| Logs | All activity, problems only, one service, or library events |
| Writes | Every write attempt: applied, previewed, refused or failed |
| Settings | Appearance, media servers, the IMDb dataset and the library event log |

## The dashboard

<img src="../screenshots/dashboard-dark.png" alt="The dashboard: four summary tiles, a Needs attention list of failing services and health checks, and one row per service grouped by role, beside the MCP endpoint, tokens, disk space and recent writes" width="880">

**Connection tests diagnose rather than pass or fail.** A service that is down
says what is wrong and what to do about it (the same `kind`, `detail` and
`remedy` the MCP tools return).

The dashboard answers the same four questions `get_stack_health` does, from the same
code: is it reachable, is anything reporting a problem, is a disk filling up,
and when did each library last finish a scan. A stale scan is the usual reason
something downloaded is still not playable.

**Disk space is listed per filesystem, not per mount.** Services in one stack
report the same host disks several times over, so the dashboard groups them
and names the instances that can
see each one, emptiest first. The panel is read once, after the service rows
have settled, because grouping needs every service's answer in one place.

**The page arrives before the services do.** Opening the dashboard renders it
at once, with each service row still being checked, and the rows settle one by
one as each service answers. A service at an address where nothing is
listening costs its own row up to its configured `timeout_ms` and nothing
else, instead of holding the whole page. With scripting off there is nothing to
fill the rows in, so the page redirects to `/ui?health=blocking`, which waits
for every service and renders their status server-side.

**It gives you the whole MCP connection.** The endpoint is shown as an absolute
URL, built from the address you reached the page on, so it is already correct
behind a reverse proxy. **Copy client
config** puts a ready-to-paste JSON block on your clipboard with the endpoint
and token filled in. The block is built in your browser when you
click, never rendered into the page.

## Secrets

**They never come back out.** API keys, the NZBGet and torrent-client passwords
and the UI password all render as empty fields meaning *unchanged*, so a saved page or a
screenshot cannot carry them. That is also why an empty field can never mean
"clear this": clearing is expressed by removing the instance.

A new MCP token is the deliberate exception: handing it to your MCP client is
the point. It is shown once, in the response to creating it, and never again.

**Your password manager leaves the Services and Access pages alone.** Its secret
fields are masked in CSS rather than being `password` inputs and carry each
manager's opt-out attribute, so a browser does not refill the URL and API key
on every load. The sign-in page is a normal login form.

## Services

<img src="../screenshots/config-dark.png" alt="The configuration page: one card per configured instance, with its URL, credentials and per-instance write permissions" width="880">

**The page starts empty.** It shows a card per instance you have actually
configured, in alphabetical order, and an **Add a service** button, not
twenty-five blank fieldsets for services you do not run. Each card saves on its
own, so editing your 4K Radarr cannot disturb the HD one. A card saves its whole
form, so if the config changed after the page loaded (through the management
API, another tab or a hand edit), the save is refused and the page asks you to
make your edit again on the fresh copy.

**Add a service** opens a dialog that only asks what the service needs: pick
Transmission, qBittorrent or Grimmory and it wants a username and password, pick
Deluge and it wants its Web UI password, pick NZBGet and it wants the control
username and password (left blank when NZBGet has none), pick anything else and
it wants an API key (left blank for a Shelfmark or Tdarr with no authentication, and for
Maintainerr, which has none). Cleanuparr's, Reclaimerr's, Maintainerr's,
Dispatcharr's, SuggestArr's, Tracearr's and Tdarr's cards have no write checkboxes, only a note that arr-mcp never
writes to them. Services that can only have one instance drop out of the list
once you have that one. With scripting off the dialog is a plain form with
every field showing, and the server still refuses what does not make sense.

**Two media servers can be added**, of Jellyfin, Emby and Plex. The dialog
offers a second media server once you have the first, and adding it keeps the
existing one as the primary. With two configured it offers no third. A
**Media servers** card appears with a **Primary** selector, the one every tool
reads by default. The other still answers when a tool is given its name.
Removing one of the two drops the setting. See
[Two media servers](configuration.md#two-media-servers).

**Test** tries the URL and key *as they are on screen*, saved or not, and tells
you what came back: reachable and how fast, or what is wrong and what to do
about it. Nothing is written to disk, so it is safe to try a URL you are unsure
of. It sits in the **Add a service** dialog, where you can check a new service
before it is added at all, and on every card, where a blank key still means
unchanged, so testing a card you have not touched tests what is already
configured.

**Jellyfin, Emby and Seerr suggest their own users.** The default-user field
offers the service's real user list, fetched just after the page loads. Without
scripting, or if the service does not answer, the field stays a plain text box
and says so, so you can still configure a service that is down.

Adding a second instance of a service that takes several asks you to name the
one you already have, and says why: the name becomes part of the id, and that id
is the permission key, the audit column, and what your agent passes. Removing an
instance asks once before it goes, because its API key is not recovered by
re-adding it.

## Access

Four ways in, and they do not overlap: a **token** for MCP clients, a
**management key** for companion apps, **OAuth** for tokens an identity provider
issues, and the **sign-in** for this page. A fifth card, **Host and proxy**,
decides which requests are answered at all, before any credential is looked at.
Each card is saved on its own, and a Save writes only its own card.

**MCP tokens** carry the endpoint to point a client at, with a **Copy** button
and a **Copy client config** button that writes a ready `mcpServers` block. Both
are there on every visit: while a newly created token is on screen the config
carries it, and otherwise it carries a `PASTE-YOUR-TOKEN` placeholder. A token's
plaintext is shown in the one response that creates it and never again.

The table lists each token's name, tier, creation date, expiry and fingerprint.
An expiry inside a week is coloured and counted down, the same warning the
dashboard gives. The fingerprint is a link: it opens [Writes](#logs-and-the-write-audit)
filtered to that token, which is the credential the write trail records. Tokens
created before 2.2.0 have no creation date and show `unknown`.

**OAuth** has its own card under Access, for when an identity provider issues
your clients' tokens. Fill in the issuer, audience, JWKS URI and the three scope
names (pre-filled with the defaults), and **Test** fetches the key set as typed
and lists the keys it found, flagging any arr-mcp would refuse. Test refuses a
key set on this machine (localhost, 127.x, `::1`), since the answer would
describe local ports; saving one is still allowed. A redirect is reported by
status only, without its target. Remove asks once
first. Named MCP tokens keep working whatever this card says. See
[`auth.oauth`](configuration.md#authoauth) for what each field means.

**The Management API** has its own card under Access, for companion apps. The
card carries the base URL with a copy button. Pick a name and a tier, and
**Create key** shows the key once. `read` is the default and can only look;
`admin` can also make changes. Keys never expire, so **Revoke** is the only way
to withdraw one; it asks once first, and says so when it is the last key, since
that turns the API off. What a key did appears in the Logs rather than in
Writes, because its writes go to `config.yaml` and not through the write trail.
See [Management API](api.md).

**Revoking** anything asks twice, on both credential cards and for a service.
The second button is the confirmation, it says what revoking costs, and
reloading the page cancels it.

## Finding services

**Find services** sits next to **Add a service** on the Services tab. It looks in two places, and each answer
lists the service, its address and its version.

- This host: the name you used to reach arr-mcp, tried on each service's default port. A name that resolves
  to a private address and a public one as well is tried at the private one.
- Container names: the usual names, such as `radarr` and `sonarr`. These only resolve when arr-mcp shares a
  Docker network with the service.

Under the results, **Scan this range** sweeps a range of addresses. The range is pre-filled with the /24 around
this host when this host is a private IPv4 address. It is a port scan: it tries each service's port on every
address, which routers or intrusion detection may flag. It runs in the background and the page reloads itself
until it is done, except while you have the add dialog or a service card open or have typed into a form. Only
private addresses are tried. On Unraid, a container on br0 or another macvlan network cannot reach the Unraid
host's own IP unless "Host access to custom networks" is on, so there the sweep is the source that works.

Nothing is saved. **Add** opens the add dialog with the service and address filled in. API keys stay manual:
discovery never sends or fills one. A service that is already configured shows no Add, and a service that can
have more than one instance shows one with a note.

## Logs and the write audit

<img src="../screenshots/logs-dark.png" alt="The logs page: tabs for all activity, problems, one service and library events above a live-refreshing table of time, level, service and message, with each line's recorded fields underneath the message" width="880">

<img src="../screenshots/audit-dark.png" alt="The write audit: one entry per write attempt, showing tool, target, tier and outcome" width="880">

**Logs are a ring buffer**, kept beside your config and capped, so a chatty
service cannot fill the disk. Full history stays in `docker logs`.

**A line's fields are shown under its message**: which address a refused
request came from, which endpoint a service failed on, what kind of failure it
was (`Timeout`, `HTTP 503`). Stack traces are left out; they are in
`docker logs`.

**The write audit reads as entries, not as a spreadsheet.** Each attempt gives
its outcome, tool, service and time on one line, and its target, the credential
that asked, and the recorded arguments underneath, each argument as its own
field. The caller is an OAuth client id where there is one, or the name of an MCP token
with a short fingerprint of its hash. The static bearer token from before named
tokens and a token that named no client are spelled out in words rather than
printed as if they were a client's name.

Nothing is summarised away: an argument that does not parse is printed exactly
as it was recorded. An entry still reading `attempted` means arr-mcp stopped mid-write.

## Dark and light

**Follows your system by default**, through `prefers-color-scheme`. The
**Appearance** card on the Settings page overrides it with Dark or Light,
for the display that is not the one the OS was set up for.

The choice is saved to `config.yaml` rather than to the browser, so it holds
wherever you sign in from. It is applied server-side, so there is no flash of
the wrong theme, and it works with scripting off.

## On a phone

The sidebar becomes a bar across the top with a menu button: closed, the page
starts right under it; open, the links drop down in the bar. Form fields are
large enough that iOS does not zoom the page in when you tap one, and no table
pushes the page sideways.

**The logs and the dashboard's problems stack into cards** below 700px: time,
level and service on one line, the message and its fields underneath. The
three-column tables (disk space, library scans, IMDb status) stay tables.

## Signing in

A username and password you choose the first time you open the UI. Only a scrypt
hash is stored, so the password cannot be recovered, but it can be replaced:
delete the `password_hash` line from `config.yaml` and restart, and the setup
page comes back exactly as it does on a fresh install.

An instance with no `password_hash` is *unclaimed*, and every page redirects to
setup until someone claims it. Claiming requires a request from the setup page
itself, so a form posted from anywhere else is refused.

**Signing out ends the session for good.** The token stops working everywhere,
so a copied cookie is worth nothing afterwards.
Changing the password does the same to every *other* session, and leaves you
signed in on the page you changed it on. Changing only the username signs nobody
out.

## Applying changes

Changes saved from the config UI take effect immediately, every field
including `allowed_hosts`. A change you make by hand-editing the file still
needs a restart, because nothing is watching the file.

One thing to be careful with: pinning `allowed_hosts` applies at once, so a
wrong hostname locks you out of the page you would fix it from. Recover by
editing `config.yaml` by hand and restarting.

The UI is served over plain http on your LAN, like the services it manages. Put
it behind a reverse proxy with TLS if it needs to leave the LAN, and pin
`allowed_hosts` if you do.
