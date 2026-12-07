# Writes

Nothing writes to your stack until you say so, per service. Every write is
previewed before it acts and recorded either way: this is how each of those
guarantees actually behaves.

## Permissions

```yaml
services:
  radarr:
    url: http://192.168.1.20:7878
    api_key: "…"
    permissions:
      safe_write: true       # monitor, trigger a search (reversible)
      destructive: false     # delete files, remove requests (not reversible)
```

Both default to **false**. A service you add by hand-editing YAML acquires no
write access by doing so.

The tiers are ordered: `destructive: true` implies `safe_write`.

**Permissions are per instance.** Each entry carries its own `permissions`
block, so `safe_write` on `radarr/hd` and nothing on `radarr/4k` works.

A write the tier forbids is refused before anything is read for it. The refusal
names the service, the id or title exactly as you gave it, and the tier it
needs. It does not look the title up first, so it also tells you nothing about
whether the title exists. `dry_run` still resolves the target and plans the
write, and says which permission to enable.

| Tool | Tier | Needs |
| --- | --- | --- |
| `trigger_search` | safe | `safe_write` |
| `trigger_scan` | safe | `safe_write` |
| `import_download` | safe | `safe_write` |
| `trigger_subtitle_search` | safe | `safe_write` |
| `respond_to_request` | safe | `safe_write` |
| `add_media` | safe | `safe_write` |
| `update_media` | safe; destructive with a Lidarr `metadata_profile` | `safe_write`; `destructive` with a metadata profile |
| `update_book` | safe | `safe_write` |
| `set_monitoring` | safe | `safe_write` |
| `grab_release` | safe | `safe_write` |
| `request_media` | safe | `safe_write` |
| `pause_downloads` | safe | `safe_write` |
| `retry_download` | safe | `safe_write` |
| `set_watched` | safe | `safe_write` |
| `sync_database` | safe | `safe_write` |
| `remove_blocklist_item` | safe | `safe_write` |
| `mark_history_failed` | destructive | `destructive` |
| `manage_tag` | safe; destructive for `delete` | `safe_write`; `destructive` for `delete` (and for renaming legacy labels outside `^[a-z0-9-]+$`) |
| `manage_indexer` | safe | `safe_write` |
| `delete_indexer` | destructive | `destructive` |
| `remove_queue_item` | destructive | `destructive` |
| `delete_media` | destructive | `destructive`, plus `safe_write` on Seerr with `seerr_blocklist` |
| `delete_episode_files` | destructive | `destructive` |
| `delete_request` | destructive | `destructive` |
| `blocklist_media` | safe; destructive to remove from Seerr | `safe_write`; `destructive` for a Seerr `remove` |
| `fix_metadata` | destructive | `destructive`, plus `allow_metadata_repair` on Plex |
| `fix_profile` | destructive | `destructive` |
| `recheck_torrents` | safe; destructive with `allow_removal` | `safe_write`; `destructive` with `allow_removal` |
| `add_torrent` | safe; destructive with `allow_removal` | `safe_write`; `destructive` with `allow_removal` |
| `set_torrent_location` | safe; destructive with `move_files` | `safe_write`; `destructive` with `move_files` |
| `rename_torrent_file` | safe | `safe_write` |
| `set_torrent_category` | safe; destructive with `move_files` or `allow_removal` | `safe_write`; `destructive` with `move_files` or `allow_removal` |
| `reannounce_torrent` | safe | `safe_write` |
| `add_nzb` | safe | `safe_write` |
| `update_client_settings` | destructive | `destructive` |

### Where the tier boundary falls

Approving and declining a request are one tool and deleting one is another,
because that is where the boundary is: a verdict can be reversed, a deleted
record cannot. `delete_request` removes the *request*, never the media:
anything already downloaded stays on disk, and the preview says so before you
confirm rather than after.

`blocklist_media` falls on both sides. Adding a title to Seerr's blocklist only
refuses what comes next, and removing it undoes that. But Seerr removes it by
deleting its record of the title, with every request and issue for it, so
`remove` needs `destructive`. An *arr's import exclusion takes nothing with it,
so both directions there need only `safe_write`.

`remove_queue_item` is destructive because it deletes downloaded files, and
because `blocklist: true` durably teaches Radarr, Sonarr, Whisparr or Lidarr to
refuse a release, which is hard to notice and hard to undo months later.
SABnzbd, NZBGet, the torrent clients and Shelfmark have no blocklist of their
own; ask for one there and the preview says it is ignored. On Shelfmark it only
cancels a queued or running book. On Grimmory it discards a file waiting in the
Bookdrop, which deletes the file from disk with no undo, and `blocklist` is
ignored. Both refuse `remove_from_client: false`. The other cases it refuses,
and when `blocklist: true` would blocklist nothing, are in
[`remove_queue_item`](tools.md#remove_queue_item).

`mark_history_failed` is destructive for the same blocklist reason as
`remove_queue_item` with `blocklist: true`: marking a grabbed history event as
failed durably adds the release to the blocklist and, when the service's
Redownload Failed setting is on, starts an automatic search for a replacement
release. It leaves already-imported files on disk untouched and needs no queue
row. The preview checks `/config/downloadclient` and warns when Redownload
Failed is on or cannot be determined, and binds the observed setting into the
confirmation token so a change between preview and confirmation asks again.

`manage_tag` spans both tiers. Creating tags (`create`) and renaming a standard
tag (`rename`) need only `safe_write`: creating adds definitions without
touching any item or rule, and renaming keeps every id-based reference attached
and is reversed by renaming back. Renaming a legacy tag whose existing label is
outside `^[a-z0-9-]+$` additionally requires `destructive` permission because
current service validation may prevent restoring the original label. Deleting a
tag (`delete`) needs `destructive`: it permanently removes the tag id, and
recreating the same label later allocates a new id. Upstream Radarr, Sonarr and
Lidarr (`TagService.Delete`) refuse deleting any tag still in use with HTTP 409,
so `manage_tag` reads `/tag/detail`, refuses deletion in preview whenever any
referencing item or rule is reported, and translates upstream 409 conflicts (for
example Lidarr root-folder default tags omitted from `/tag/detail`, or
concurrent assignments) into an actionable remedy. Both `rename` and `delete`
bind the observed usage counts into the confirmation token.

`fix_profile` is destructive because the profile decides what an instance
grabs from then on, and the old minimum comes back only by editing it by hand;
the preview shows it. It changes one number, the minimum custom format score,
and refuses a finding that no longer holds. It also refuses or warns when
Profilarr would overwrite it ([`fix_profile`](tools.md#fix_profile)).

`delete_media` on a Grimmory book always deletes the files. Grimmory has no
keep-files option, so the call needs `delete_files: true` and is refused
without it.

`fix_metadata` is destructive without deleting a single byte: it replaces every metadata
field the media server held, including anything corrected by hand there, and
the previous values are not recoverable. Unrecoverable is the test, not
whether files were removed. On a Grimmory book it replaces the fields where the
best provider match differs and the field is not locked, except categories. It
may write the change into the book file and move the file to match its naming
pattern, and there is no undo. On music it rewrites the tags inside an artist's
files from Lidarr's metadata, and with Lidarr's Scrub Existing Tags setting on
it first deletes every tag Lidarr does not write itself. Lidarr's history
records the retag, but nothing writes the old values back.

`set_watched` is safe rather than destructive, but it is the one safe write
whose undo is not perfectly clean: unmarking and re-marking restores the
watched flag and nothing else. The original play date and resume position are
gone, and neither Jellyfin nor Emby has a way to put them back. The preview
says so before you confirm. On a Grimmory book the equivalent is the finish
date: marking it read sets it to now, marking it unread clears it, and an
earlier one is not restored.

`update_media` is safe, including when it changes the root folder, which asks
the service to **move the files on disk**. Nothing is lost by a move: the undo
is moving them back, and the service does the moving itself. `add_media`, which
starts multi-gigabyte downloads, is safe for the same reason. The preview names
the source and the destination. A Lidarr metadata profile is
the one field it cannot always set back: once a refresh has removed the albums
the new profile leaves out, switching back brings them in again as new albums,
without their old flags. A call that changes it is destructive tier, so it needs
`destructive` on that Lidarr. A Lidarr root folder change with
`move_files: false` stays safe tier, though it can rewrite recorded track paths
in a way switching back does not restore; the preview says so
([`update_media`](tools.md#update_media)).

`update_book` edits a Grimmory book's title, authors, series and
categories, and Grimmory may write the change into the book file and move it to
match its naming pattern. It stays safe for the same reason as a root folder
move. The preview shows the old values, and setting them back with the same
tool makes Grimmory write them into the file and rename it again.

`trigger_scan`'s `rename` action is safe on the same reading: it renames files
within the library to the service's own scheme, and renaming again puts them
back. `import_download` is safe too. Its `import` action only imports what
the service is willing to take; a file the service rejects is excluded and named. Its `remap` action changes which episode Sonarr says a
file is, and renames that file to match; a second remap puts both back. Nothing
moves between folders and nothing is deleted. Renaming a rotated season additionally changes Sonarr's
episode naming format for the length of two commands and puts it back: the
preview says so, and [tools.md](tools.md#putting-a-mislabeled-file-on-the-right-episode)
describes what bounds it.

`import_download`'s `postprocess` action is safe for the same reason as `rename` and `import`:
it reruns NZBGet's post-processing on one finished download, and the scripts
that run are the operator's own, the same ones NZBGet runs on every download.
They can unpack, rename or delete files in that download's folder, so the
preview names the folder and the scripts before anything runs.

`grab_release` with a `magnet` is safe because `remove_queue_item` undoes it,
but it is the one write where the thing being downloaded was chosen by the
caller rather than found by an indexer. The link is validated before it reaches
the client, and the preview says that nothing vetted it and nothing will import
it.

`grab_release` on Shelfmark can pick the file itself: given only a book id, it takes
the most-downloaded release. It is safe for the same reason, and the preview names
the file before anything is queued. `add_media` with `service: shelfmark` takes the
same book id and queues the same file; its preview also says the file lands in
Shelfmark's destination, which is Grimmory's Bookdrop when you point them at the same
folder, where `import_download` approves it. The *arr options (`monitor`, profiles,
root folder, tags, `path`) are refused there.

Disabling an indexer is undone by enabling it, so `manage_indexer` needs only
`safe_write`; deleting it throws away the indexer's settings and credentials, so
`delete_indexer` needs `destructive`.

Adding and editing an indexer are safe for the same reason disabling is: each
is undone by the tool itself, a delete or an edit back. Neither ever carries a
credential. `add` is limited to public indexers that need no login, and `edit`
uses Prowlarr's bulk endpoint, which never sees the indexer's settings, so no
API key, password or cookie passes through arr-mcp or lands in the audit trail.

`pause_downloads` names one client rather than all of them, because every
write's tier is checked against exactly one resolved service id.

`retry_download` is safe because it re-downloads at most what is missing and
deletes nothing. The worst outcome is a second copy of something Radarr or
Sonarr already replaced, which the preview warns about and which
`remove_queue_item` or a delete undoes. The `password` argument is redacted in
the audit log, and the preview, the summary and the result never show it.

## The confirmation handshake

A write tool called without a confirmation token **does not write**. It resolves
the target, reports exactly what it would do, and hands back a token:

```
trigger_search { service: "radarr", id: "5" }
```

> Not applied yet. Ask radarr to search for releases for Alien (1979).
>
> - Queues a movie search on radarr for Alien (1979).
> - May grab and start downloading a release, which will appear in get_queue.
>
> To apply this, call trigger_search again with the same arguments plus
> `confirm` set to `v3.Hq3xV9aB.mjuohs00.k7Qe2rWbN0xYpL4s.TMzBfBIC42G0BspuPZX0rWd6n9rK_blflWv69_cuVXk`.

The token is in the text as well as in the `confirm_token` field of
`structuredContent`, because not every client forwards the structured half to
the model.

Tokens are single-use, expire after five minutes, and are cryptographically
bound to the exact operation and arguments previewed: a token issued for one
film cannot be replayed against another, and a token from a `delete_media`
preview that left files on disk cannot be used to wipe them. A token only works
in the arr-mcp process that issued it, so restarting invalidates any outstanding
ones, and a token taken to a second instance is refused. Every preview that
asks for confirmation gets a token of its own, even two previews of the same
write, so confirming one leaves the other unspent.

A token that is refused for any reason but having been used already comes back
as a fresh preview with a new token, and its text carries that preview's summary
and effects as a first preview does. Some writes also bind what they act on, not
only the arguments: `delete_episode_files` the file ids, `grab_release` the release, and a
`fix_metadata` retag the files, their albums and Lidarr's Scrub Existing Tags
setting, and `reannounce_torrent` a SHA-256 of the torrent's tracker URLs. For
those, the same call is refused when that has moved since the old preview, and
the new effects are what the caller reads before confirming again.

Confirmed writes to one instance run one at a time, from the reads that check
the token to the write itself, so two confirmations sent together cannot
interleave their writes and leave a mix of both. Previews, dry runs and writes
to other instances do not wait. A confirmation still waiting after 30 seconds,
or whose request is cancelled while it waits or while its plan runs, is refused
without being applied, and that request does not use its token, which stays good
for another try unless another request sent the same token and used it.
Cancelling means ending that request: over HTTP, the client dropping it. A
`notifications/cancelled` sent as a request of its own does not reach a call
already waiting.

The lane is the instance the tool is routed to, within one arr-mcp process. A
write that also changes a second service, as `delete_media` does when it adds
the title to Seerr's blocklist, is not serialised against writes to that one.

A write holds the lane until its last change has been made. The watch that
`recheck_torrents` keeps on a recheck with `resume_if_complete` (up to 45
seconds) comes after that and only reads, so it runs with the instance already
free for the next confirmation; qBittorrent goes on checking in the background
either way. The torrents it finds whole are started back in the lane, behind
any confirmation that arrived during the watch, after reading them once more,
and any library snapshot is dropped after it. Whether to start them is asked
when that start gets the lane, and again after that read: if another
confirmation to that qBittorrent was accepted since the recheck, even one that
found nothing to do and even another `recheck_torrents`, or a call without
`confirm` came back as a no-op (a `pause_downloads` of a torrent already
stopped answers that way, and asks for no confirmation), they are left stopped
and listed as `left_stopped`, because a pause sent then would look the same and
starting them would undo it. If the
instance is still busy 30 seconds later, the request has been cancelled, or
qBittorrent refuses the start, they are left stopped too, listed as
`resume_failed` with the reason in `resume_error`. Once qBittorrent has accepted
the start it runs to the end, as any apply does, except when a `pause_downloads`
pause without `confirm` came back as a no-op while that start request itself was
in flight (or timed out with an ambiguous result): only the torrents that pause
targeted are stopped again inside the lane, read back afterwards, and listed as
`left_stopped` (or `gone` if removed meanwhile, or `stop_failed` with
`stop_error` if stopping them again fails; if qBittorrent has not published the
stopped state yet on that immediate read-back, `state_unread` notes it so the
caller checks `get_queue`). A non-dry-run no-op preview whose plan finishes
after a lane write completed or sealed re-plans in a bounded loop against the
post-write state so a stale read does not answer as a no-op; if writes keep
landing past that bound, or a replanned pause still reads a cached stopped
state right after an overlapping start sealed, the call returns a retryable
error instead of a definitive no-op. A qBittorrent older than 5 refuses
the new start verb without starting anything, and a 403 triggers a fresh login
before the request is replayed, so both questions are asked once more before
the older verb or the replay is sent.

The reply reports what a read taken when it was time to start found: the one in
the lane, just before the start. When no read was taken there (the recheck was
overtaken, the instance stayed busy, the request was cancelled before the start
got the lane, or that read failed), it takes one more outside the lane, so it
holds up nothing. It can move a torrent out of
`left_stopped` or `resume_failed`, for instance to `already_running` when
something else has started it. When that read fails, `state_unread` says the
lists are what was last seen.

Other long waits also release the instance's lane, with narrower guards that
block only the writes that would race with them:

- **Remap `RenameFiles`, download `ManualImport`, and Lidarr `RetagFiles` waits.**
  Once a remap has finished `ManualImport` (and, on a rotated rename, finished
  the first pass and put Sonarr's naming format back), posting the final
  `RenameFiles` releases the Sonarr lane while arr-mcp waits for it to settle
  (up to three minutes). Lidarr's `RetagFiles` releases the Lidarr lane the
  same way, and `import_download`'s `import` action registers its posted
  `ManualImport` command too. While a guarded command is `queued` or `started`,
  conflicting plans for the same series or artist (such as
  `delete_episode_files`, `delete_media`, `update_media`, `set_monitoring`,
  `import_download`, a second `fix_metadata` retag, another remap, or an item
  `trigger_scan`) are refused without spending a confirmation token, so direct
  API writes cannot overtake the queued command and a second `RetagFiles`
  cannot queue over the first. Any non-noop episode remap also checks the
  Sonarr backend before `ManualImport` so a fallback to the temporary naming
  format cannot fail mid-remap behind another series' pending `RenameFiles`.
  Writes to other items on the same backend run without waiting. If arr-mcp
  stops waiting before a guarded command finishes (including an ambiguous POST
  failure, a poll timeout or error, or a missing command id), later conflicting
  plans probe the service's live command status and clear the guard only once
  the command reaches an explicit terminal state (retaining ambiguous POSTs
  through an acceptance grace window so an initially empty `/command` list
  cannot drop them early). Write lanes and guards are keyed by backend URL
  across aliases and config reloads.
- **`grab_release` indexer re-searches.** A `grab_release` confirmation on
  Radarr, Sonarr, Whisparr, Lidarr or Shelfmark runs its slow release search
  (often 15 seconds or more, up to two minutes) outside the write lane, then
  acquires the lane for token verification and the grab POST. On the *arrs,
  a per-backend release-cache guard coordinates arr-mcp's own concurrent
  searches: waiting for active searches on other scopes to drain and any
  exclusive overwrite re-search run outside the write lane so unrelated writes
  and `get_releases` on other items do not stall on each other, and the lane
  holds exclusive release-cache access only across token verification and the
  grab POST. If a search for another item ended with an ambiguous transport
  failure after being sent (such as a client timeout, mid-flight cancellation
  of `get_releases` or `grab_release`, socket drop, unreadable `2xx` body, or
  gateway `502`/`504`, where the server may still be executing it), grabs for
  other items refuse immediately without spending their token until that search
  window clears. Likewise, if a `POST /release` grab ends with an ambiguous
  transport failure while the server may still be reading its release cache,
  release searches and grabs for other items are refused until that grab window
  clears. Preflight failures where nothing reached the server (circuit breaker
  open, DNS failure, connection refused, connect timeout) do not open an
  ambiguity window. Magnet grabs have no search and stay inside the torrent
  client's backend-keyed write lane so duplicate checks stay serialised across
  aliases too.
- **`fix_metadata` read-backs on Jellyfin, Emby and Plex.** Once the identify
  or match and refresh call returns, the lane is released for the read-back
  wait (up to about 30 seconds of polling pauses). A per-item guard refuses
  overlapping `fix_metadata` previews or confirmations for the same item on
  that media server until the read-back verifies or settles (or, after an
  unverified or rebuilding read-back or an ambiguous transport failure on the
  repair call, through a bounded cooldown), while writes to other items
  proceed. Guards and write lanes are keyed by backend URL across aliases and
  config reloads.

The remaining waits still hold the lane, because the write itself is in flight
or changes server-wide state:

- A remap's `ManualImport` command and the first pass of a rotated rename
  (while the temporary episode naming format is live).
- A Jellyfin or Emby identify and a Plex match and refresh, where the server
  holds the request open while making the change (up to two minutes each).
- A Lidarr grab POST (which waits until Lidarr hands the release to the
  download client) and magnet adds.
- `sync_database` follows Profilarr's job (up to about 23 seconds). Profilarr
  runs one job at a time, so a second sync let in meanwhile would spend its own
  poll budget queued behind the first.

Some applies still wait more than once inside the lane: a rotated remap can
hold the lane across `ManualImport` and the first rename pass (up to about six
minutes), and a Plex match followed by a refresh for about four. A
confirmation sent to that instance meanwhile is refused after 30 seconds without
being applied, and can be sent again with the same token until that token
expires, five minutes after its preview. The retry plans again against the state
then: if the write ahead of it has made the change, it can find nothing to do or
nothing left to act on; if a duplicate of the request spent the token and the
plan still matches it, the retry is refused as already used; otherwise it
applies, or comes back as a fresh preview with a new token if the old one has
expired or no longer matches what the plan finds.

A destructive preview says what it costs in the units that matter:

```
delete_media { service: "radarr", id: "1535", delete_files: true }
```

> Not applied yet. Delete They Will Kill You (2026) from radarr, deleting
> 18.8 GB from disk.
>
> - Deletes 18.8 GB from disk. This cannot be undone.
> - Removes They Will Kill You (2026) from radarr, along with its monitoring
>   and history.

## What a preview checks

Five writes also ask the rest of your stack before you confirm, and put what they
find under **Worth checking first** in the preview, in the text as well as in
`structuredContent.warnings`. A service that could not be asked is named under
**Could not check** and in `structuredContent.unchecked`; an empty list means
nothing was found only for the services not named there. The checks run on a
`dry_run` too. Only the sources that bear on the title are named: a film delete
does not list Lidarr or Sonarr, nor the media server's music or season reads.

The watch warning depends on the kind of title. A film that the default user has
not watched says so. A series only says so when none of its episodes were: the
media server's flag for a series means "not all watched", so a show you are
partway through reads "only partly watched", with the episodes counted so far,
and a series whose seasons could not be read says it is not fully watched.

| Write | Asks | About |
|---|---|---|
| `delete_media` | whether something still depends on the title | Seerr requests, Reclaimerr protections, downloads, and, only when `delete_files` is true (otherwise the files stay, so nothing is freed and the title stays as playable as before), seeding and watch state |
| `delete_episode_files` | the same, for the series | the same, plus whether the season being deleted was watched. Named episodes do not check watch state: the series flag says nothing about one episode |
| `trigger_search` | whether something is working against getting it | Reclaimerr removals, a Seerr request waiting or declined, an existing download |
| `add_media` | the same as `trigger_search` | the title, by every id its lookup reported (a series also by TMDB, when the lookup carries one); not yet in the library, so no existing download is matched by id |
| `grab_release` | the same as `trigger_search` | the item the release is for, which a preview reads once to name it (same five seconds, ahead of the checks, so a hung service can make this preview wait up to twice the budget; a confirm never reads it). If that read fails or runs out, the release name stands in and the id-based checks are listed under **Could not check** |

A series is matched on the TMDB id Sonarr itself holds, so Reclaimerr is asked without a media server in the stack; when Sonarr has none, the library is used to find one, and the preview says if that fails.

Whisparr is never checked, on any of these. It keeps its own scene id in the TVDB
field, so a Seerr match on it would be a different title that shares a number.
Lidarr is not checked either, on `trigger_search`, `grab_release` or
`delete_media`: the checks are written for films and series, and Seerr and
Reclaimerr hold no music. A magnet sent to a torrent client is not checked
either.

The checks share one five-second budget. A service that is slow or down is listed
under **Could not check** and the preview comes back without it. Warnings never
block a write: they are information for you to weigh, and the confirmation token
is the same with or without them. Requester names are never shown.

## `dry_run`

It describes the effect and issues no token, so it can never turn into a write. It works even with the tier switched off, and
tells you which key you would need to set.

## Below the level of a whole item

`set_monitoring` (safe: nothing is deleted and Sonarr can undo it) turns
monitoring on or off for a whole series, one season, or specific episodes: give
`season` or `episodes`, never both, and giving neither targets the whole series.

`trigger_search` takes the same `season` and `episodes` pair, refusing both
together: on Sonarr they select `SeasonSearch` or `EpisodeSearch` instead of
`SeriesSearch`. A season the series does not have, or an episode id that does
not resolve, is refused (naming the seasons that do exist) rather than
posted, because Sonarr accepts a command matching nothing and reports success.
Radarr has no seasons, so `season` and `episodes` are refused there outright.

On Lidarr, `id` is the artist and `albums` names specific albums of it, which
sends `AlbumSearch` instead of `ArtistSearch`; an album the artist does not have
is refused, as an episode is. `season` and `episodes` are refused there. The
preview says what Lidarr will actually grab:

- A whole-artist search still asks every indexer, but grabs only releases of a
  monitored album, so with none monitored it grabs nothing. A discography
  release counts as every album it spans (all of them when it names no years),
  so it passes while any of those is monitored and brings the unmonitored ones
  along.
- A search skips Lidarr's monitored check, so a named album is grabbed even when
  it is not monitored. That check is also where the artist's own flag is read,
  so an unmonitored artist, whose albums Lidarr leaves out of its automatic
  searches, is still grabbed for, and the preview says so.
- For a complete album with tracks on disk, a search grabs only an upgrade.
  When a track is missing, Lidarr skips its upgrade and cutoff checks, so any
  quality the profile allows can be grabbed: it fills the missing tracks, and
  the import still replaces a track on disk only with a better one.

`delete_episode_files` (destructive) deletes the files for one season or
specific episodes. There is no whole-series form, because that is what
`delete_media` already does.

On Lidarr, `delete_media` deletes a whole artist, every album with it, with
Lidarr's own `deleteFiles` and `addImportListExclusion`. It cannot delete one
album, and its `id` is an artist id, never an album id.

### Unmonitor before you delete

If a season's or episode's files are deleted while it is still monitored, Sonarr
treats them as missing and re-downloads exactly what you just deleted. 

`delete_episode_files`'s preview warns when the target is still monitored, and
says nothing when it is not. It reads the episodes' own monitored flags, not Sonarr's
per-season summary of them, which `set_monitoring`'s episode form can leave
behind.

On a series long enough that the episode list is truncated, the preview says the
monitoring state could not be established.

### Both tools refuse rather than write into the dark

Given an episode id it cannot resolve (wrong, or past the 500-episode cap)
either tool refuses outright rather than silently dropping it. `set_monitoring`
refuses a season the series does not have, naming the seasons it does.



When a file holds more than one episode, which Sonarr routinely does for a
double episode, `delete_episode_files` names every episode the delete would take
with it, not just the one you asked for.

Episode ids for both tools come from `get_media_details`.

### Lidarr: the artist flag is not the album flag

On Lidarr, `set_monitoring` takes `level`, because an album id and an artist id
are different namespaces and Lidarr cannot tell them apart.

`level: "album"` writes one album's own flag, and takes `id` from the `albums` of
a `get_media_details` read on the artist. The artist's policy is `update_media`:
`id` is an artist row's `acquisition.id`, or omitted for every artist, and
`monitored`, `monitor_new_items` or both are written. That needed no new tool,
since `update_media` already sets one artist.

Three things the preview says:

- **The artist flag is not the album flag.** Changing an artist's `monitored`
  or `monitorNewItems` leaves its albums' flags as they were. An album's own
  flag decides whether that album is wanted, and `set_monitoring` with `level: "album"` is how it is set.
  While its artist is unmonitored, though, Lidarr's wanted lists, calendar,
  RSS sync and missing and cutoff searches skip every album of that artist,
  so `get_wanted` and `get_calendar` leave them out until the artist is
  monitored again.
- **`monitor_new_items` decides the future.** It is `all`, `new` or `none`, and
  `none` is the only value under which the wanted list cannot grow by itself.
  An artist added later carries Lidarr's own default, which this tool does not
  read or set. With `monitored` or `monitor_new_items` on an `id`, or with no
  `id`, `update_media` takes no other setting in the same call, since the
  policy is written for the whole set the preview named.
- **The write names the artists the preview showed.** The confirmation token is
  signed over the resolved id list, so an artist added between the preview and
  the confirmation changes the signature and the old token is refused.

`arr://lidarr/monitoring` reports the same distribution without a write.

## Not yet run against a live service

Every path below has tests, but no recorded response or confirmed run against a
real service. A bug report here is likely its first real
exercise. Where the tool has its own section, the same path carries an
`**Unverified live**` line in [tools.md](tools.md).

| Tool | Service | What | Why |
| --- | --- | --- | --- |
| `get_playback` | `plex` | Reading a non-zero `viewOffset` as resume and the rest as next-up, in `/library/onDeck`; the play webhook dropping someone else's play, and a play on another server the account owns | Plex marks neither kind, and nobody has checked the split against a live server with an in-progress item; the read itself is captured. Only the owner's own plays on one server were posted to the webhook, so its drop rests on Plex's `user`, `owner` and `Server.uuid` |
| `pause_downloads` | `qbittorrent` | Pause, resume and the speed limit, on both the v4 and v5 verbs, and the `arr-mcp-paused` tag | No qBittorrent on the maintainer's stack; written from the WebUI API description |
| `pause_downloads` | `transmission` | The whole-client pause and resume by the `arr-mcp-paused` label, and the alternative speed mode read | Written from the RPC spec; no label has been written on the live Transmission |
| `pause_downloads` | `deluge` | Resuming one torrent in error, one being moved, one Deluge's queue holds back, or one at its stop ratio | None came up on the test Deluges; read from Deluge's source |
| `grab_release` | `qbittorrent` | A magnet link sent to the client | No qBittorrent on the maintainer's stack |
| `recheck_torrents` | `qbittorrent` | The recheck and the watch after it | Written from the WebUI API source; not yet run against a live 5.3 |
| `add_torrent` | `qbittorrent` | Adding from a magnet, a URL and an uploaded file | Written from the WebUI API source; not yet run against a live 5.3 |
| `set_torrent_location` | `qbittorrent` | Pointing a torrent at a new path, with and without moving its data | Written from the WebUI API source; not yet run against a live 5.3 |
| `rename_torrent_file` | `qbittorrent` | Renaming a file inside a torrent | Written from the WebUI API source; not yet run against a live 5.3 |
| `set_torrent_category` | `qbittorrent` | Changing a category, and reading whether the change relocates the torrent | Written from the WebUI API source; not yet run against a live 5.3 |
| `reannounce_torrent` | `qbittorrent` | The reannounce | Written from the WebUI API source; not yet run against a live 5.3 |
| `add_nzb` | `sabnzbd` | Adding from a URL and from an uploaded file | Written from SABnzbd's source; not yet run against a live instance |
| `get_client_settings` | `sabnzbd` | Reading `misc` settings (`pre_check` included) and allowlisted server config from `section=servers` | Written from SABnzbd's source; not yet run against a live instance (`mode=server_stats` is covered by a recorded fixture) |
| `update_client_settings` | `sabnzbd` | Writing allowlisted `misc` settings (`pre_check` included) and reading them back | Written from SABnzbd's source; not yet run against a live instance |
| `get_history` | `sabnzbd` | The `downloadLog` breakdown from `stage_log` | Built from SABnzbd's source and unit mocks; no live history fixture captured yet |
| `get_queue` | `qbittorrent` | The torrent list, the seed limits and `by_tracker`; only login and health have met a real server | No qBittorrent on the maintainer's stack; the fixtures were written from the WebUI API description |
| `get_queue` | `deluge` | The `error` and `moving` states, a torrent Deluge's queue holds back under a session pause, and a ratio limit in `seeding`, such as the one the *arrs set with a "Stop seed at ratio" of 1 | None came up on the test Deluges: their default ratio limit is off, and the one *arr that uses them, a test Radarr, has grabbed nothing; read from Deluge's and the *arrs' source |
| `get_history` | `maintainerr` | The `protected` row, from an exclusion added to a collection | The captured log held no exclusion; tested on a constructed log line |
| `get_stack_health` | `maintainerr` | Members of a season or episode collection, and the exclusion count on a non-empty list | The live instance has one movie and one show collection and no exclusions |
| `get_queue` | `grimmory` | A file waiting in the Bookdrop | The live Bookdrop was empty at capture; the row is tested on a constructed file |
| `get_stack_health` | `grimmory` | The warning for books left in the Bookdrop over a day | Rests on the same constructed file |
| `get_stack_health` | `suggestarr` | Skipping the delivery-queue read for a key that is not an administrator | Only an administrator key has met a live SuggestArr, so the 403 the gate assumes was never seen |
| `get_queue` | `cleanuparr` | Seeding rules for a Transmission or Deluge client | Only hand-written fixtures; the one tester runs qBittorrent |
| `grab_release` | `shelfmark` | The default grab, with no release named | Mock-only; the live Shelfmark has not been asked for one |
| `retry_download` | `shelfmark` | Retrying a failed book, or a Prowlarr row | Every failed row on the live Shelfmark is marked not retryable |
| `trigger_search` | `sonarr` | `SeasonSearch` and `EpisodeSearch` payloads | Posting one runs a real search on the stack, and Sonarr reports success for a command that matches nothing |
| `add_media` | `radarr` | Adopting an existing folder with `path` | Never posted to a live Radarr |
| `add_media` | `sonarr` | Adopting an existing folder with `path` | Never posted to a live Sonarr |
| `remove_queue_item` | `radarr` | The grab-record read behind `blocklist: true` | Never run against a live Radarr; read from its source |
| `remove_queue_item` | `sonarr` | The grab-record read behind `blocklist: true` | Never run against a live Sonarr; read from its source |
| `remove_queue_item` | `whisparr` | The grab-record read behind `blocklist: true` | Never run against a live Whisparr; read from its source |
| `mark_history_failed` | `radarr` | Marking a history event failed and reading `/api/v3/config/downloadclient` | Built from Radarr's OpenAPI spec and unit mocks; never run against a live Radarr |
| `mark_history_failed` | `sonarr` | Marking a history event failed and reading `/api/v3/config/downloadclient` | Built from Sonarr's OpenAPI spec and unit mocks; never run against a live Sonarr |
| `mark_history_failed` | `whisparr` | Marking a history event failed and reading `/api/v3/config/downloadclient` | Built from Whisparr's OpenAPI spec (matching Sonarr) and unit mocks; never run against a live Whisparr |
| `mark_history_failed` | `lidarr` | Marking a history event failed and reading `/api/v1/config/downloadclient` | Built from Lidarr's OpenAPI spec and unit mocks; never run against a live Lidarr |
| `manage_tag` | `radarr` | Creating, renaming and deleting tags (`POST`, `PUT`, `DELETE /api/v3/tag`) | `GET /api/v3/tag` and `GET /api/v3/tag/detail` are covered by recorded fixtures; mutations are built from Radarr's OpenAPI spec and unit mocks and have not run against a live Radarr |
| `manage_tag` | `sonarr` | Creating, renaming and deleting tags (`POST`, `PUT`, `DELETE /api/v3/tag`) | `GET /api/v3/tag` and `GET /api/v3/tag/detail` are covered by recorded fixtures; mutations are built from Sonarr's OpenAPI spec and unit mocks and have not run against a live Sonarr |
| `manage_tag` | `lidarr` | Creating, renaming and deleting tags (`POST`, `PUT`, `DELETE /api/v1/tag`) | `GET /api/v1/tag` and `GET /api/v1/tag/detail` are covered by recorded fixtures; mutations are built from Lidarr's OpenAPI spec and unit mocks and have not run against a live Lidarr |
| `update_media` | `radarr` | Creating missing tags with `create_missing_tags: true` | Built from Radarr's OpenAPI spec and unit mocks; never run against a live Radarr |
| `update_media` | `sonarr` | Creating missing tags with `create_missing_tags: true` | Built from Sonarr's OpenAPI spec and unit mocks; never run against a live Sonarr |
| `update_media` | `lidarr` | Creating missing tags with `create_missing_tags: true` | Built from Lidarr's OpenAPI spec and unit mocks; never run against a live Lidarr |
| `remove_queue_item` | `shelfmark` | Cancelling a Prowlarr row | Mock-only; the live Shelfmark has not been asked to cancel one |
| `remove_queue_item` | `grimmory` | Discarding a Bookdrop file | Mock-only; no discard response was ever captured |
| `remove_queue_item` | `qbittorrent` | Removing a torrent, with or without its files | No qBittorrent on the maintainer's stack |
| `get_stack_health` | `whisparr` | The `commands` list and the `logs`, read through Sonarr's helpers | No Whisparr on the maintainer's stack; its API spec matches Sonarr's for these, so they are inherited, not captured |
| `get_history` | `whisparr` | History rows, read through Sonarr's helper | No Whisparr on the maintainer's stack; inherited from Sonarr's spec, not captured |
| `diagnose_media` | `whisparr` | The item's history behind the Cleanuparr and Reclaimerr checks | No Whisparr on the maintainer's stack; inherited from Sonarr's spec, not captured |
| `retry_download` | `whisparr` | The check for a replacement grab, which traces the download through Sonarr's helper | No Whisparr on the maintainer's stack; inherited from Sonarr's spec, not captured |
| `delete_media` | `grimmory` | Deleting a book | The test response is a hand-made mock; no live book has been deleted |
| `delete_media` | `seerr` | Blocklisting with `seerr_blocklist` | The blocklist call is confirmed live through `blocklist_media`; the delete-then-blocklist path was not run, since it deletes a film |
| `fix_profile` | `sonarr` | The profile write | Sonarr's profile list is recorded read-only; the `PUT` was captured only on Radarr, so on Sonarr it is unproven live |
| `fix_profile` | `whisparr` | The profile read and write | No Whisparr on the maintainer's stack; shares the code and path with Radarr, whose exchange was captured, but was not captured itself |
| `fix_profile` | `lidarr` | The profile write | The profile read is proven on Lidarr 3.1.6; the `PUT` shares Radarr's code and path but was not sent, and the live instance has no custom formats to give a floor finding |
| `blocklist_media` | `sonarr` | Adding and removing an import exclusion | The list read is checked against a live Sonarr 4.0; the writes were not run |
| `blocklist_media` | `lidarr` | Import exclusions | No Lidarr on the maintainer's stack; written from Lidarr's spec |
| `set_watched` | `grimmory` | Marking a book read or unread | The test response is a hand-made mock; no live book has been changed |
| `import_download` | `grimmory` | Approving one Bookdrop file (`id`) | Built from Grimmory's OpenAPI spec and mocks; the first real approval is its test |
| `get_history` | `grimmory` | The `BOOK_UPLOADED` audit row | No upload has been captured, so the shape follows Grimmory's API description |
| `get_history` | `shelfmark` | The `failed` and `stopped` rows | The live Shelfmark has had no failed or cancelled download; tested on captured bodies with those answers constructed |
| `get_history` | `radarr` | `customFormats` and `customFormatScore` on history rows | No live Radarr history capture with custom format scores; written from `specs/radarr.json` and unit tests |
| `get_history` | `sonarr` | `customFormats` and `customFormatScore` on history rows | No live Sonarr history capture with custom format scores; written from `specs/sonarr.json` and unit tests |
| `get_media_details` | `radarr` | `/api/v3/moviefile/{id}` fallback read for `customFormats` and `customFormatScore` | Captured Radarr movie fixtures omit custom format fields on embedded `movieFile`, and no live `/moviefile/{id}` capture exists; written from `specs/radarr.json` |
| `get_instance_options` | `whisparr` | Full quality profile details and custom format conditions via `readProfileDiagnostics` | No Whisparr quality profile or custom format capture; shares code with Radarr and Sonarr |
| `get_profile_issues` | `radarr` | Static `cf_downgrade_risk` and recent history `cf_score_downgrade` scan | Written from `specs/radarr.json` and unit tests; not yet run against a live Radarr with score-driven downgrades |
| `get_profile_issues` | `sonarr` | Static `cf_downgrade_risk` and recent history `cf_score_downgrade` scan | Written from `specs/sonarr.json` and unit tests; not yet run against a live Sonarr with score-driven downgrades |
| `get_profile_issues` | `whisparr` | Static `cf_downgrade_risk` analysis | Written from `specs/whisparr.json` and unit tests; no live Whisparr capture |

## The audit trail

Every attempt (applied, previewed, refused, dry run, or failed mid-flight) is
recorded in `config/audit.db` beside your `config.yaml`, with the resolved
target and the arguments.

If that file cannot be written, writes are refused rather than proceeding
unrecorded. Reads are unaffected.

The config UI's **Writes** page reads the same trail.

## Ids, never titles

Write tools take `service` and `id`, because titles are resolved fuzzily. Use
`get_media_details` or `get_library` to get an id first.

`add_media` takes an external id instead: TMDB for Radarr, TVDB for Sonarr and
Whisparr, all returned by `search_media` with `source: "discover"` under `ids`.

### `add_media` needs a quality profile and a root folder

If your service has exactly one of each, it uses them without asking. If it has
several and you name none, **it refuses and lists them** rather than picking:

> radarr has several quality profiles and none was named. Name one. Available:
> Any (id 1); HD-1080p (id 4); HD-2160p (id 5); … The wrong one is not obvious
> until the download finishes.

Lidarr needs a third choice, the metadata profile, which decides the album types
and release statuses an artist gets. `metadata_profile` names it; left out, the
root folder's own default is used when it names one, and otherwise the same
one-or-refuse rule applies, to every profile but `None`. Every Lidarr has that
reserved profile, and it gives an artist no albums, so it is used only when it
is named or is the root folder's default, and the preview then says so. Lidarr
adds by the artist's MusicBrainz id, from `search_media` with `source: "discover"`, and `external_id` is
checked for that shape, as it is checked to be a plain integer on Radarr, Sonarr
and Whisparr. `monitor` takes Lidarr's `first` and `latest` there, and
`monitor_new_items` the rule for albums found later. Sonarr takes
`monitor_new_items` too, as `all` or `none`, for the seasons it finds later.
`monitor: "none"` makes
Lidarr add the artist itself unmonitored too, so it is refused unless
`monitored: false` is given with it.

Lidarr's search on add (`search_now`) looks only for the monitored albums of a
monitored artist that are already released and missing a track, so the preview
says when it will look for nothing: an artist added unmonitored, `monitor:
"future"`, which leaves no released album monitored, no `monitor` with
`monitor_new_items: "none"`, which leaves no album monitored at all, or the
`None` metadata profile. An artist added unmonitored is skipped by RSS sync and
Lidarr's own searches, but `trigger_search` skips that check, as on an artist
already there, and the preview says so. On the `None` profile the preview says
instead that monitoring alone grabs nothing: the artist has no monitored album
until it gets another profile, whose albums `monitor_new_items` flags, or an
album added in Lidarr, which a refresh keeps. With `all` or `new` (which has no
album to compare with), a later profile change monitors every album it brings,
and Lidarr then searches the released ones while the artist is monitored (in
Lidarr newer than 3.2.0.5144, only those released in the last 180 days; when
that search runs is in [`update_media`](tools.md#update_media)). The preview says this too when
`monitor_new_items` is given.

`monitor_new_items` also sets the albums an artist is added with: Lidarr's first
refresh flags every album by that rule, and `monitor` then overrides it. So with
no `monitor`, `none` adds the artist with no album monitored and `new` with
every album monitored, and `future`, `missing` and `existing`, which set only
albums with files and released albums, leave an album with no files that is not
yet released or has no release date to the rule: `future` with `none` monitors
no album, now or later. Left out, the
rule is `all`; the root folder's own default applies only to an artist Lidarr
adds on import. The preview says each of these.

### With more than one instance, writes name one

Adding a film with two Radarrs configured and no `instance` is refused, and the
refusal lists the names rather than guessing.

```
add_media { service: "radarr", external_id: "550" }
```

> radarr has 2 instances configured, so "radarr" alone does not say which.
> Pass instance with one of: "4k", "hd". Guessing risks acting on the wrong
> library.

That means **adding a second instance changes how existing prompts behave**:
requests that used to be unambiguous start asking which instance you meant.
Writes refuse this way, and so do reads that act on one item of one instance,
such as `get_history` with an `id`. A read that covers a whole service asks
every instance of it instead.

## Managing someone else's request

`respond_to_request` and `delete_request` act on a Seerr request that belongs to
somebody. If that somebody is not the configured `default_user`, the write is
refused unless `services.seerr.allow_other_users` is `true`:

> request 31 belongs to another user. Set services.seerr.allow_other_users:
> true to manage requests other people made. This also exposes their request
> history to get_requests.

Whose request it is goes by Seerr user id, never by display name. Users choose
their own display names, so another account could take the configured one. For
the same reason, a `default_user` that matches more than one Seerr user is
refused rather than guessed between.

This is the same gate `get_requests` applies to reading them. 

## Unmonitoring a season always asks

`set_monitoring` previews and asks for confirmation on every season and episode
write, even one that looks like it would change nothing. Only the whole-series
form reports "no change was made" without asking.

Sonarr's per-season `monitored` flag is an aggregate over the episode flags, and
this tool's own episode form writes those flags without touching the aggregate:
so a season can report itself unmonitored while its episodes are still
monitored. 
