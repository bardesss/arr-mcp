import type { ServiceId } from '../config/schema.ts';
import { raw, type SafeHtml } from './html.ts';

/**
 * One drawn mark per service, on a single grid at a single stroke weight.
 *
 * A set drawn as a set is the point: eight marks from eight sources arrive with
 * eight different weights, paddings and palettes, and a card grid is where that
 * shows. Stroke-only in `currentColor` also means one drawing serves both
 * themes instead of a light and a dark variant of each.
 *
 * Strings rather than files for the same reason as `assets.ts`: tsc does not
 * emit non-TypeScript, so a `public/` directory would vanish from the image.
 */

const draw = (paths: string): string =>
    `<svg class="svc-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
    `stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

/** Category first, identity second: the id is already next to the mark, so
 *  the drawing's job is to say "indexer" or "downloader" at a glance. */
export const ICONS: Record<ServiceId, string> = {
    sonarr: draw('<rect x="2" y="7" width="20" height="14" rx="2"/><path d="m17 2.5-5 4.5-5-4.5"/>'),
    radarr: draw('<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M7.5 3v18M16.5 3v18M3 12h18"/>'),
    // A clapperboard: the category is scenes, and the two rectangles already
    // taken, Sonarr's screen and Radarr's film frame, are both whole works.
    // The hinged bar is drawn open at the bottom so it does not double the
    // body's top edge at this stroke weight.
    whisparr: draw(
        '<rect x="2.5" y="9.5" width="19" height="11" rx="2"/>' +
            '<path d="M2.5 9.5v-4a1 1 0 0 1 1-1h17a1 1 0 0 1 1 1v4"/>' +
            '<path d="m8 4.5-3 5M14 4.5l-3 5M20 4.5l-3 5"/>'
    ),
    // A beamed pair of notes: audio is the category, and at 20px a note head is
    // the only audio glyph that survives. Not Lidarr's own mark, which is a brand.
    lidarr: draw(
        '<circle cx="7" cy="17" r="2.5"/><circle cx="17" cy="14.5" r="2.5"/>' +
            '<path d="M9.5 17V6M19.5 14.5V3.5"/><path d="m9.5 6 10-2.5"/>'
    ),
    prowlarr: draw('<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.5"/><path d="m12 12 6-6"/>'),
    // A bubble rather than a captions screen: the tail is the one thing here
    // that breaks a rectangle's outline, and Sonarr and Jellyfin are already
    // rectangles at the same 20px.
    bazarr: draw(
        '<path d="M4 5.5h16a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5h-8.5l-4 4v-4H4A1.5 1.5 0 0 1 2.5 15V7A1.5 1.5 0 0 1 4 5.5z"/>' +
            '<path d="M6.5 11.5h4M13.5 11.5h4"/>'
    ),
    jellyfin: draw('<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m10 8.5 6 3.5-6 3.5z"/>'),
    // A play button on a stand: a media server again, and Jellyfin's square and
    // Plex's tall shelf are taken, so the outline is the round one, with a line
    // under it for the box it runs on. Not Emby's own mark, which is a brand.
    emby: draw('<circle cx="12" cy="11" r="8"/><path d="m10 7.5 5 3.5-5 3.5z"/><path d="M8 21.5h8"/>'),
    // Jellyfin is a screen mid-playback; this one is the server behind it, a
    // library you browse (the two lines) over a title you play (the triangle),
    // split by one shelf. Not Plex's arc-and-triangle mark, which this avoids.
    plex: draw(
        '<rect x="4" y="3" width="16" height="18" rx="3"/><path d="M4 12h16"/>' +
            '<path d="M8 6.5h8M8 9h5"/><path d="m9 13.5 6 3-6 3z"/>'
    ),
    seerr: draw(
        '<path d="M6.5 6.5h11l3 7v4.5a1.5 1.5 0 0 1-1.5 1.5h-14A1.5 1.5 0 0 1 3.5 18v-4.5z"/>' +
            '<path d="M3.5 13.5H8l1.5 2.5h5l1.5-2.5h4.5"/><path d="M12 8.5v3M10.5 10h3"/>'
    ),
    sabnzbd: draw(
        // Arc endpoints kept at full precision: rounding them makes the radii
        // unreachable, and the renderer silently scales the curve to compensate.
        '<path d="M4.393 15.269A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.436 8.284"/>' +
            '<path d="M12 13v8"/><path d="m8 17 4 4 4-4"/>'
    ),
    nzbget: draw('<path d="M5 4h14v5H5zM5 15h14v5H5z"/><path d="M8 9v6M12 9v6M16 9v6"/>'),
    transmission: draw(
        '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>'
    ),
    // Transmission already holds the download tray, so this one says the other
    // half of what a torrent client does: the two directions at once.
    qbittorrent: draw(
        '<rect x="3" y="3" width="18" height="18" rx="3"/>' +
            '<path d="M9 7.5v9m0 0-2.5-2.5M9 16.5l2.5-2.5"/><path d="M15 16.5v-9m0 0-2.5 2.5M15 7.5l2.5 2.5"/>'
    ),
    // A drop, for the flood in Deluge's name, with a download arrow inside it.
    deluge: draw('<path d="M12 2.5c-3 4-6.5 7.5-6.5 11.5a6.5 6.5 0 0 0 13 0c0-4-3.5-7.5-6.5-11.5Z"/><path d="M12 9v7.5"/><path d="m9 13.5 3 3 3-3"/>'),
    // Sliders, not a chart: Profilarr's category is config management, and the
    // old mark (lines plus a jagged trend) read as analytics instead.
    profilarr: draw(
        '<path d="M4 7h16M4 12h16M4 17h16"/><circle cx="9" cy="7" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="8" cy="17" r="2"/>'
    ),
    // A broom: the category is cleanup.
    cleanuparr: draw('<path d="M19 3 11 11"/><path d="M8 10.5 13.5 16l-2 5.5c-3-.5-6.5-2.5-8.5-6.5Z"/><path d="m8.5 16 2-2"/>'),
    // A bin: rules decide what goes in it.
    reclaimerr: draw('<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m6 6 1 14h10l1-14"/><path d="M10 11v6M14 11v6"/>'),
    // An hourglass: cleanup that waits out a collection's days before it acts.
    maintainerr: draw('<path d="M6 3h12M6 21h12"/><path d="M7 3c0 5 5 6 5 9s-5 4-5 9M17 3c0 5-5 6-5 9s5 4 5 9"/>'),
    // A TV: the category is live TV.
    dispatcharr: draw('<rect x="3" y="6" width="18" height="12" rx="2"/><path d="m8 2 4 4 4-4"/>'),
    // An open book: the category is books.
    shelfmark: draw('<path d="M12 7c-2-2-5-2.5-9-2.5v14c4 0 7 .5 9 2.5 2-2 5-2.5 9-2.5v-14c-4 0-7 .5-9 2.5Z"/><path d="M12 7v14"/>'),
    // An open book on a shelf: the category is a book library.
    grimmory: draw('<path d="M12 4c-1.5-1.5-3.5-2-6.5-2v11c3 0 5 .5 6.5 2 1.5-1.5 3.5-2 6.5-2V2c-3 0-5 .5-6.5 2Z"/><path d="M12 4v11"/><path d="M3 18.5h18"/><path d="M5 22v-3.5M19 22v-3.5"/>'),
    suggestarr: draw('<path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z"/><path d="M19 15v4M17 17h4"/>'),
    tracearr: draw('<path d="M3 12h4l3-8 4 16 3-8h4"/>'),
    // A frame between two arrows: the category is a transcoder.
    tdarr: draw('<rect x="8" y="8" width="8" height="8" rx="1"/><path d="M4 12V6a2 2 0 0 1 2-2h11M14 1l3 3-3 3"/><path d="M20 12v6a2 2 0 0 1-2 2H7M10 23l-3-3 3-3"/>')
};

/**
 * The project's own mark: layers gathered into one node.
 *
 * Drawn on the same grid and weight as the eight above, because it sits next to
 * them. The filled node is the only solid shape in the set; it is the "one
 * endpoint" the three layers converge on.
 */
export const LOGO =
    `<svg class="logo" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
    `stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    '<path d="M13 5.75h8M13 12h8M13 18.25h8"/>' +
    '<path d="M6.7 11.1 12.6 6.1M6.7 12h5.9M6.7 12.9 12.6 17.9"/>' +
    '<circle cx="4.3" cy="12" r="1.85" fill="currentColor" stroke="none"/>' +
    '</svg>';

/**
 * The same mark as a standalone document, for the favicon and the README.
 *
 * Two things have to change at 16px. The converging strokes go, because at that
 * size they are a smudge rather than three lines, and the weight goes up from
 * 1.75 to 2.5. What survives is the silhouette: node, gap, layers.
 *
 * A literal colour rather than `currentColor`, which has nothing to inherit
 * from in a favicon or an `<img>`. This blue holds on both a white README and a
 * near-black one; the config UI's own accent does not, being tuned per theme.
 */
export const MARK_SVG =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#4c8dff" ` +
    `stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">` +
    '<path d="M13.5 6.5h7M13.5 12h7M13.5 17.5h7"/>' +
    '<path d="M8 12h2.5"/>' +
    '<circle cx="5" cy="12" r="2.6" fill="#4c8dff" stroke="none"/>' +
    '</svg>\n';

/** The sidebar's marks, on the same grid and weight as the services. */
const navDraw = (paths: string): string =>
    `<svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
    `stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

export const NAV_ICONS = {
    dashboard: navDraw(
        '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/>' +
            '<rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>'
    ),
    services: navDraw('<rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="13" width="18" height="7" rx="1.5"/><path d="M7 7.5h.01M7 16.5h.01"/>'),
    access: navDraw('<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3M14 9l2 2"/>'),
    logs: navDraw('<path d="M4 6h16M4 12h16M4 18h10"/>'),
    audit: navDraw('<path d="M12 3 4 6v6c0 4.5 3.4 8 8 9 4.6-1 8-4.5 8-9V6z"/><path d="m9 12 2 2 4-4"/>'),
    settings: navDraw(
        '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M4.2 6.5l2.6 1.5M17.2 16l2.6 1.5M4.2 17.5 6.8 16M17.2 8l2.6-1.5"/>'
    ),
    menu: navDraw('<path d="M4 7h16M4 12h16M4 17h16"/>'),
    close: navDraw('<path d="M6 6l12 12M18 6 6 18"/>')
} as const;

/** For an id the schema does not know: a service removed from config while its
 *  card is still on screen, or one added before this file catches up. */
const FALLBACK = draw(
    '<path d="M9 3v6M15 3v6"/><path d="M6 9h12v2.5a6 6 0 0 1-12 0z"/><path d="M12 17.5V21"/>'
);

/** Takes an instance id, so `radarr/4k` gets the Radarr mark. */
export function serviceIcon(id: string): SafeHtml {
    const type = id.split('/')[0] ?? '';
    return raw(ICONS[type as ServiceId] ?? FALLBACK);
}
