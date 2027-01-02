import type { ServiceId } from '../config/schema.ts';
import { ServiceError } from '../core/errors.ts';

/**
 * Minimum supported version per service.
 *
 * **These are judgement calls about which releases this project supports**, not
 * facts any capture can settle. They are set conservatively below the versions
 * on the stack this was developed against (Radarr 6.3.0, Sonarr 4.0.19,
 * Prowlarr 2.5.2, Bazarr 1.6.0, Jellyfin 10.11.11, Seerr 3.4.1, SABnzbd 5.0.4,
 * Transmission 4.1.3) at the point where the API surface we use stabilised.
 * NZBGet was added later. Its fixtures come from NZBGet 26.3, and its floor
 * was checked against the source at the floor tag and then run live on 21.0.
 *
 * Expect to argue with them. Raising one is a breaking change for somebody.
 */
export const MINIMUM_VERSIONS: Record<ServiceId, string> = {
    // v3 API and the diskspace/health/task endpoints as we read them.
    radarr: '4.0.0',
    sonarr: '4.0.0',
    // 2.0.0 is where Whisparr V2 started, on its own `v2` update channel in
    // February 2023, and the whole 2.x line is the Sonarr fork this adapter is
    // written against. The floor doubles as the V2/Eros boundary: Eros is 3.x
    // and answers on the same path with the same header, so anything below 2 or
    // at 3 and above is a different application rather than an old one.
    whisparr: '2.0.0',
    // 2.1.3 is the oldest release this adapter was exercised against: both
    // write endpoints were captured on 2.1.3.3927, the read fixtures come from
    // 3.1.6.5079, and a volunteer ran the reads and writes on 2.1.3.3927 and
    // 3.1.0.4875. 2.1.3 is also where `/history` stops ignoring `artistIds`,
    // which a per-artist history read will need. Nothing older was tested, and
    // a floor cannot exceed what a capture can prove.
    lidarr: '2.1.3',
    // v1 API; Prowlarr never had a v3.
    prowlarr: '1.0.0',
    // `{ data: … }` envelope on /api/system/status.
    bazarr: '1.4.0',
    // 10.9.0 moved the per-user reads to their modern forms, and three calls
    // here need them: `/Items/{itemId}`, `/UserPlayedItems/{itemId}` and
    // `/UserItems/Resume`. 10.8 answers none of the three, so it never fully
    // worked: this floor only stops it failing halfway through.
    jellyfin: '10.9.0',
    // 4.9.1.80 is the oldest Emby this adapter was exercised against: the
    // fixtures come from 4.10.2.0, and every read and write was run on
    // 4.9.1.80, 4.9.5.0 and 4.10.2.0, with captures from the two older ones
    // differing only in fields nothing reads. It is also the first stable
    // release whose activity log names the item a play was of: 4.8.11.0 logs
    // a stop as `VideoPlaybackStopped` or `AudioPlaybackStopped` with no
    // `ItemId`, which the history's log half cannot match to anything.
    emby: '4.9.1.80',
    // Seerr forked from Overseerr in February 2026; 1.0 is its first release.
    seerr: '1.0.0',
    // output=json on the query-parameter API.
    sabnzbd: '3.0.0',
    // v21.0's XmlRpc.cpp has every method and editqueue action used here. Its
    // status lacks TotalDiskSpace* and DownloadRateHi/Lo; the adapter omits
    // total space and falls back to DownloadRate. systemhealth is gated to 26.
    nzbget: '21.0.0',
    // RPC session handshake and download-dir-free-space.
    transmission: '3.0.0',
    // The v2 WebUI API, which 4.1.0 introduced and nothing before it has.
    qbittorrent: '4.1.0',
    // 2.0.3 is the oldest Deluge this adapter was exercised against: the
    // fixtures come from 2.2.0 and every call was run live on both. The calls
    // used here answer alike on the two. A queue read just after a pause or
    // resume can show the torrent as it was until Deluge has handled
    // libtorrent's alert, and for longer on 2.0.3, which polls the alerts every
    // 0.3 seconds where 2.2.0 waits on them, and updates its cached torrent
    // status only on a status request. Under a session pause it is 2.2.0 that
    // can lag longer, since libtorrent 1.2 and later raise no alert there for
    // one torrent's pause or resume. 2.0.3 is what Debian 12 and Ubuntu 22.04
    // still ship. Its version string
    // (2.0.3-2-201906121747-ubuntu18.04.1) parses to 2.0.3.
    deluge: '2.0.3',
    // Plex has not pinned a minimum; 1.0.0 is a placeholder. The one version
    // this has actually been verified against is 1.43.3.10896 (issue #180):
    // a single data point, not enough to raise the floor from.
    plex: '1.0.0',
    // 2.2.0 is the release this adapter's /api/v1 contract is written against,
    // and the tag the vendored spec is pinned to.
    profilarr: '2.2.0',
    // 2.10.x is the line this adapter's reads are written against (tag v2.10.9).
    // Minor releases may break the API by Cleanuparr's own policy.
    cleanuparr: '2.10.0',
    // 0.6.0 added `rules:read` and GET /api/v1/rules; candidates, events and
    // protections are older. Checked live on 0.6.5.
    reclaimerr: '0.6.0',
    // Written against tag v3.33.0 and captured live on 3.33.0. Its collection and
    // log routes serve its own UI and are not a compatibility contract by its
    // README, and a minor ships about every two weeks, so no older one is claimed.
    maintainerr: '3.33.0',
    // Written against tag v0.33.0 and checked live on 0.33.0 and 0.35.1. Pre-1.0, a
    // minor about every three weeks: minors may break the API.
    dispatcharr: '0.33.0',
    // 1.5.0 is the first release with GET /api/stats and the read-only key
    // (upstream #1419, 2026-10-03). Only an admin key can read the version, so
    // a read-only key connects with this floor unchecked; a server too old for
    // /api/stats is refused on the 404 instead.
    shelfmark: '1.5.0',
    // Written against tag v3.5.0 and captured live on v3.5.0 (2026-11-07).
    grimmory: '3.5.0',
    // 2.11.0 (2026-08-03) added the public /api/v1 and named API keys, the only routes this adapter
    // reads besides /api/health. Neither reports a version, so this floor goes unchecked on a live server.
    suggestarr: '2.11.0',
    // 2.7.0 (2026-10-07) added /api/v2/public/servers, the one route health and the version come from.
    tracearr: '2.7.0',
    // The one version this adapter has met. An older one may well work; nobody has tried it.
    tdarr: '2.86.01'
};

/**
 * Digits only; a build suffix such as Transmission's "(838877323f)" is dropped.
 * Only the start counts: Maintainerr and Seerr name a development build after
 * its commit ("development-1f0238c"), and a digit in that hash is no version.
 */
export function parseVersion(raw: string): number[] | undefined {
    const match = /^(\d+(?:\.\d+)*)/.exec(raw.trim().replace(/^v/i, ''));
    if (match?.[1] === undefined) return undefined;
    return match[1].split('.').map(Number);
}

/** Numeric per part: a string compare would put "10" below "9". */
export function compareVersions(a: number[], b: number[]): number {
    const length = Math.max(a.length, b.length);
    for (let i = 0; i < length; i += 1) {
        const diff = (a[i] ?? 0) - (b[i] ?? 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

/**
 * Connection tests distinguish version-too-old from DNS failure, connection
 * refused and a bad key. This is the only thing that produces
 * `VersionUnsupported`, which sat in the error taxonomy with nothing able to
 * reach it.
 */
export function assertVersionSupported(service: ServiceId, raw: string): void {
    const floor = MINIMUM_VERSIONS[service];
    const actual = parseVersion(raw);
    const minimum = parseVersion(floor);

    // An unparseable version is not evidence of an old one. Refusing to talk to
    // the service would be worse than the uncertainty, and its own reads will
    // fail loudly and specifically if the version really is too old.
    if (actual === undefined || minimum === undefined) return;

    if (compareVersions(actual, minimum) < 0) {
        throw new ServiceError('VersionUnsupported', service, `reports version ${actual.join('.')}`, {
            remedy: `arr-mcp needs ${service} ${floor} or newer. Upgrade the service, or pin an older arr-mcp.`
        });
    }
}
