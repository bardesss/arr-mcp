import { fenceText, stripDangerous } from '../core/fence.ts';
import type { ServiceHttp } from '../core/http.ts';
import { logger } from '../core/logger.ts';
import type { components as LidarrSchemas } from './generated/lidarr.ts';
import type { components as RadarrSchemas } from './generated/radarr.ts';
import type { components as SonarrSchemas } from './generated/sonarr.ts';
import type { components as WhisparrSchemas } from './generated/whisparr.ts';

/** What the *arr services write into `mediaInfo`: a slash-joined list of ISO
 *  names taken off the file itself, e.g. `jpn/eng`. */
export type RawMediaInfo = { audioLanguages?: string | null };

/** A custom format summary as Radarr, Sonarr, Whisparr and Lidarr return it on files and history rows. */
export type RawCustomFormatRef = { id?: number; name?: string | null };

// Compile-time check that every generated CustomFormatResource fits RawCustomFormatRef without casts.
type _CheckCustomFormat = [
    RadarrSchemas['schemas']['CustomFormatResource'],
    SonarrSchemas['schemas']['CustomFormatResource'],
    WhisparrSchemas['schemas']['CustomFormatResource'],
    LidarrSchemas['schemas']['CustomFormatResource']
] extends RawCustomFormatRef[]
    ? true
    : never;
const _checkCustomFormat: _CheckCustomFormat = true;
void _checkCustomFormat;

/** Long enough for a file carrying every dub anyone ships; short enough that
 *  one hostile container's language tag cannot cost the whole budget. */
const MAX_LENGTH = 200;

/**
 * Not fenced, unlike the free text beside it. This value exists to be matched
 * ("does it have an `eng` track") and a boundary marker wrapped around it
 * would make its one job harder than reading the release name it replaces. It
 * still comes off a file nobody vetted, so the code points `fenceText` strips
 * come out of here too.
 *
 * Deduplicated, because the *arrs write one entry per audio *track*: a live
 * Radarr answered `eng/eng/eng/eng/eng/eng` for a film with six English
 * tracks, which reads as six languages. Languages are what this field claims
 * to carry, and the track count is `audioStreamCount`'s job. First-seen order
 * is kept, so the primary track stays first.
 */
export function readAudioLanguages(info: RawMediaInfo | undefined): string | undefined {
    const raw = info?.audioLanguages;
    if (typeof raw !== 'string') return undefined;

    const seen = new Set(
        stripDangerous(raw)
            .split('/')
            .map(part => part.trim())
            .filter(part => part !== '')
    );

    const joined = [...seen].join('/').slice(0, MAX_LENGTH);
    return joined === '' ? undefined : joined;
}

/**
 * Maps upstream `customFormats` arrays to fenced names. Returns `undefined`
 * when the service omitted or nulled the field, and `[]` when it explicitly
 * reported an empty array, so "matched none" stays distinct from "not reported".
 */
export function readCustomFormats(
    formats: readonly RawCustomFormatRef[] | null | undefined,
    service: string
): string[] | undefined {
    if (!Array.isArray(formats)) return undefined;
    const list: readonly (RawCustomFormatRef | null | undefined)[] = formats;
    return list
        .filter((cf): cf is RawCustomFormatRef & { name: string } => typeof cf?.name === 'string' && cf.name !== '')
        .map(cf => fenceText(cf.name, { service, field: 'customFormat' }));
}

/** Finite numeric score (including 0), or `undefined` when absent. */
export function readCustomFormatScore(score: number | null | undefined): number | undefined {
    return typeof score === 'number' && Number.isFinite(score) ? score : undefined;
}

type EpisodeFileDetails = {
    audioLanguages?: string;
    quality?: string;
    customFormats?: string[];
    customFormatScore?: number;
};

type RawFile = {
    id?: number;
    mediaInfo?: RawMediaInfo | null;
    quality?: { quality?: { name?: string | null } | null } | null;
    customFormats?: RawCustomFormatRef[] | null;
    customFormatScore?: number | null;
};

type _CheckEpisodeFile = [
    SonarrSchemas['schemas']['EpisodeFileResource'],
    WhisparrSchemas['schemas']['EpisodeFileResource']
] extends RawFile[]
    ? true
    : never;
const _checkEpisodeFile: _CheckEpisodeFile = true;
void _checkEpisodeFile;

/**
 * `episodeFileId` -> file metadata (audio languages, quality, matched custom
 * formats and custom format score) for one series.
 *
 * One read of `/episodefile?seriesId=`: `/episode` carries none of these fields.
 * Degrades rather than throws so losing file details never turns a good episode
 * list into "no such series".
 */
export async function episodeFileDetailsById(
    http: ServiceHttp,
    service: string,
    seriesId: string
): Promise<Map<number, EpisodeFileDetails>> {
    const found = new Map<number, EpisodeFileDetails>();

    try {
        const files = await http.get<RawFile[]>(`${http.apiRoot}/episodefile?seriesId=${encodeURIComponent(seriesId)}`);
        if (!Array.isArray(files)) return found;

        for (const file of files) {
            if (typeof file.id !== 'number') continue;
            const audioLanguages = readAudioLanguages(file.mediaInfo ?? undefined);
            const quality = typeof file.quality?.quality?.name === 'string' && file.quality.quality.name !== ''
                ? file.quality.quality.name
                : undefined;
            const customFormats = readCustomFormats(file.customFormats, service);
            const customFormatScore = readCustomFormatScore(file.customFormatScore);
            if (
                audioLanguages === undefined &&
                quality === undefined &&
                customFormats === undefined &&
                customFormatScore === undefined
            ) {
                continue;
            }
            found.set(file.id, {
                ...(audioLanguages === undefined ? {} : { audioLanguages }),
                ...(quality === undefined ? {} : { quality }),
                ...(customFormats === undefined ? {} : { customFormats }),
                ...(customFormatScore === undefined ? {} : { customFormatScore })
            });
        }
    } catch (err) {
        logger.warn({ service, err }, 'episode file read failed; answering without file details');
    }

    return found;
}
