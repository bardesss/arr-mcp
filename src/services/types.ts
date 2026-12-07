import type { ServiceId } from '../config/schema.ts';
import type { CleanuparrRule, RuleAction, TorrentFacts, UnmatchedReason } from '../core/cleanuparrRules.ts';
import type { EpisodeRecord, ItemLocks, MovieRecord } from '../core/episodeMismatch.ts';
import type { Display } from '../core/display.ts';
import type { IndexInput, LibraryKind } from '../core/resolver.ts';
import { ServiceError, type ServiceErrorKind } from '../core/errors.ts';
import { assertVersionSupported } from './versions.ts';

/** A diagnosis, not a boolean: true/false tells nobody what to fix. */
export type ConnectionDiagnosis = {
    ok: boolean;
    service: string;
    latency_ms: number;
    version?: string;
    error?: { kind: ServiceErrorKind; detail: string; remedy?: string };
};

export interface ServiceAdapter {
    /** `radarr`, or `radarr/4k` when named. The identity everything
     *  human-facing uses: audit rows, log filters, errors, merged output. */
    readonly id: string;
    /**
     * What kind of service this is. **Capability dispatch keys on this, never
     * on `id`**, which is the whole reason the two are separate: with two
     * Radarrs, `id === 'radarr'` stops being a question with one answer.
     */
    readonly type: ServiceId;
    /** The instance name, absent when there is only one. */
    readonly instance?: string | undefined;
    /** Normalized backend endpoint (`origin + basePath`), shared by instances pointing at the same server and across config reloads. */
    readonly backendKey?: string;
    testConnection(): Promise<ConnectionDiagnosis>;
    getVersion(): Promise<string>;
    /** Drop any cached whole-library read. Internal cache plumbing rather than
     *  a tool capability, so an optional method rather than a `has*` guard. */
    invalidateLibrary?(): void;
}

/** `service` is on every row because get_stack_health merges up to nine services
 *  into one list, and a failure that does not say who reported it is not
 *  actionable. */
export type DiskSpace = {
    service: string;
    /** Optional: omitted below `detail: full`, where paths are the longest
     *  strings in the response and rarely what the question was about. */
    path?: string;
    label: string;
    freeSpace: number;
    /** Optional: Transmission and Deluge report free space without a total. */
    totalSpace?: number;
};

export type HealthCheck = { service: string; source: string; type: string; message: string };

/** Library scan staleness. */
export type ScanState = { service: string; lastCompleted?: string; running?: boolean };

export interface DiskSpaceCapable {
    getDiskSpace(): Promise<DiskSpace[]>;
}
export interface HealthCheckCapable {
    getFailedHealthChecks(): Promise<HealthCheck[]>;
}
export interface ScanStateCapable {
    getScanState(): Promise<ScanState>;
}

/** Jellyfin and Seerr only: the two multi-user services. */
export type ServiceUser = { id: string; name: string };

export interface UserDirectoryCapable {
    listUsers(): Promise<ServiceUser[]>;
    /** The credential belongs to exactly one account, which `listUsers` names.
     *  Plex: a local token cannot act as anyone else, so with no user named
     *  there is nobody else it could mean. */
    readonly tokenOwnerOnly?: boolean;
}

export const hasUserDirectory = (a: ServiceAdapter): a is ServiceAdapter & UserDirectoryCapable =>
    typeof (a as Partial<UserDirectoryCapable>).listUsers === 'function';

export const hasDiskSpace = (a: ServiceAdapter): a is ServiceAdapter & DiskSpaceCapable =>
    typeof (a as Partial<DiskSpaceCapable>).getDiskSpace === 'function';

export const hasHealthChecks = (a: ServiceAdapter): a is ServiceAdapter & HealthCheckCapable =>
    typeof (a as Partial<HealthCheckCapable>).getFailedHealthChecks === 'function';

export const hasScanState = (a: ServiceAdapter): a is ServiceAdapter & ScanStateCapable =>
    typeof (a as Partial<ScanStateCapable>).getScanState === 'function';

/**
 * A recent warning or error from a service's own log, with identical lines
 * folded into one: a client that fails every two seconds writes the same
 * message hundreds of times, and the count is the fact, not the repetition.
 */
export type LogEntry = {
    service: string;
    level: string;
    logger: string;
    message: string;
    /** The type only: the service already appends the exception's message to `message`. */
    exceptionType?: string;
    /** Within the lines read, not the whole log. */
    count: number;
    /** Within the lines read, not the whole log. */
    firstSeen: string;
    lastSeen: string;
};

/** The folded rows, and how much of the log they were folded from. */
export type RecentLogs = {
    entries: LogEntry[];
    read: number;
    total: number;
    /** `false` when an *arr's log database is turned off, so its API serves no log lines. Absent otherwise. */
    logDbEnabled?: false;
};

export interface LogCapable {
    getRecentLogs(): Promise<RecentLogs>;
}

export const hasLogs = (a: ServiceAdapter): a is ServiceAdapter & LogCapable =>
    typeof (a as Partial<LogCapable>).getRecentLogs === 'function';

// --- read-tool capabilities ---

export type IndexerSummary = {
    service: string;
    id: number;
    name: string;
    enabled: boolean;
    protocol: string;
    priority: number;
    disabledUntil?: string;
    lastFailure?: string;
    queries?: number;
    grabs?: number;
    rejectedQueries?: number;
    rejectedGrabs?: number;
};

/** A query an indexer refused, with the reason it gave. `service` is the
 *  Prowlarr that reported it: a merged list cannot be read without it. */
/** `indexerId` is Prowlarr's, for counting: two indexers can share a name. get_indexers leaves it out. */
export type IndexerRejection = { service: string; indexer: string; indexerId?: number; at: string; reason: string; query?: string };

export interface IndexerCapable {
    getIndexers(): Promise<IndexerSummary[]>;
    /** Resolves empty rather than throwing when the service exposes no history. */
    getRecentRejections(limit: number): Promise<IndexerRejection[]>;
}

export const hasIndexers = (a: ServiceAdapter): a is ServiceAdapter & IndexerCapable =>
    typeof (a as Partial<IndexerCapable>).getIndexers === 'function';

/** Prowlarr's own sync levels. "Add and Remove Only" in its UI is `addOnly`. */
export type IndexerSyncLevel = 'disabled' | 'addOnly' | 'fullSync';

/** One app Prowlarr syncs to, and whether this indexer reaches it at all. */
export type IndexerSyncApp = {
    name: string;
    implementation: string;
    syncLevel: IndexerSyncLevel;
    /** Tag ids. Empty takes every indexer; otherwise only ones sharing a tag. */
    tags: number[];
    /** The categories it syncs, anime included. Undefined when the app does not say. */
    categories?: number[];
};

/**
 * Whether Prowlarr syncs an indexer to an app, and if not, why: the app's
 * tags must be empty or share one with the indexer, and the indexer must
 * cover at least one of the app's sync categories. Unknown categories on
 * either side are taken as a match, which is what Prowlarr's UI assumes too.
 */
export const reachOf = (
    app: IndexerSyncApp,
    tags: readonly number[],
    categories: readonly number[] | undefined
): 'yes' | 'tags' | 'categories' => {
    if (app.tags.length > 0 && !app.tags.some(t => tags.includes(t))) return 'tags';
    if (app.categories !== undefined && categories !== undefined && !app.categories.some(c => categories.includes(c))) {
        return 'categories';
    }
    return 'yes';
};

/** The four torrent seeding knobs Prowlarr's bulk edit takes. Absent on usenet. */
export type IndexerSeeding = {
    minimumSeeders?: number;
    seedRatio?: number;
    seedTime?: number;
    packSeedTime?: number;
};

/** What `editIndexer` may change. Nothing here carries a credential. */
export type IndexerSettings = IndexerSeeding & {
    priority?: number;
    appProfileId?: number;
    tags?: number[];
};

export type IndexerSyncView = {
    indexer: {
        id: number;
        name: string;
        enabled: boolean;
        protocol: string;
        priority: number;
        appProfileId: number;
        tags: number[];
        seeding: IndexerSeeding;
        categories?: number[];
    };
    apps: IndexerSyncApp[];
    /** Whether this Prowlarr has the bulk endpoint disable, enable and edit use (1.8+). */
    bulkEdit: boolean;
};

/** One entry in Prowlarr's catalogue of indexers it knows how to add. */
export type IndexerDefinition = {
    definitionName: string;
    name: string;
    privacy: string;
    protocol: string;
    /** Public, and no field that takes a password, cookie or captcha. */
    credentialFree: boolean;
    categories?: number[];
};

/** The names a person uses for the ids `editIndexer` takes. */
export type IndexerLookups = {
    appProfiles: { id: number; name: string }[];
    tags: { id: number; label: string }[];
};

export interface IndexerWriteCapable {
    /** Undefined when no indexer has that id. */
    readIndexerSync(id: number): Promise<IndexerSyncView | undefined>;
    setIndexerEnabled(id: number, enabled: boolean): Promise<void>;
    editIndexer(id: number, settings: IndexerSettings): Promise<void>;
    deleteIndexer(id: number): Promise<void>;
    readIndexerLookups(): Promise<IndexerLookups>;
    /** Every definition, with existing indexers' definition names, for duplicate checks. */
    readIndexerDefinitions(): Promise<{ definitions: IndexerDefinition[]; configured: { id: number; definitionName: string }[] }>;
    /** Adds a credential-free definition and returns the new indexer id. */
    addIndexer(definitionName: string, settings: IndexerSettings): Promise<number>;
    /** Apps Prowlarr syncs to, for an indexer that does not exist yet. */
    readIndexerApps(): Promise<IndexerSyncApp[]>;
    syncIndexers(): Promise<CommandHandle>;
}

export const hasIndexerWrites = (a: ServiceAdapter): a is ServiceAdapter & IndexerWriteCapable =>
    typeof (a as Partial<IndexerWriteCapable>).setIndexerEnabled === 'function';

export type ArrQualityRef = {
    id?: number;
    name: string;
    source?: string;
    resolution?: number;
    modifier?: string;
};

/** One entry in a quality profile's ordered `items` list (a single quality or a named group).
 *  The *arr API orders items lowest priority first, highest priority last. */
export type ArrQualityProfileItem = {
    id?: number;
    name?: string;
    allowed: boolean;
    quality?: ArrQualityRef;
    items: ArrQualityProfileItem[];
};

type ArrFormatItem = { name: string; score: number };
export type ArrQualityProfile = {
    id?: number;
    name: string;
    upgradeAllowed?: boolean;
    cutoff?: number;
    minFormatScore: number;
    cutoffFormatScore?: number;
    minUpgradeFormatScore?: number;
    items?: ArrQualityProfileItem[];
    formatItems: ArrFormatItem[];
};
type ArrFormatSpecification = {
    name?: string;
    implementation: string;
    negate: boolean;
    required: boolean;
    fields: Array<{ name: string; value: unknown }>;
};
export type ArrCustomFormat = { name: string; specifications: ArrFormatSpecification[] };
/** One instance's own language table. Ids are not shared across instances:
 *  a live Radarr and Sonarr disagree on them, so this must be read fresh
 *  from each adapter, never cached across services. */
export type ArrLanguage = { id: number; name: string };

/** Everything `get_profile_issues` reads from one Radarr, Sonarr or Whisparr:
 *  its quality profiles, its custom formats, and its own language table. */
export type ProfileDiagnosticsData = {
    profiles: ArrQualityProfile[];
    formats: ArrCustomFormat[];
    languages: ArrLanguage[];
};

export interface ProfileDiagnosticsCapable {
    readProfileDiagnostics(): Promise<ProfileDiagnosticsData>;
}

export const hasProfileDiagnostics = (a: ServiceAdapter): a is ServiceAdapter & ProfileDiagnosticsCapable =>
    typeof (a as Partial<ProfileDiagnosticsCapable>).readProfileDiagnostics === 'function';

/** A quality profile exactly as the *arr sends it. `fix_profile` sends it back with one field changed, so nothing else may be dropped. */
export type ArrQualityProfileRecord = { id: number; name: string; minFormatScore: number } & Record<string, unknown>;

export interface ProfileFixCapable {
    readQualityProfile(id: number): Promise<ArrQualityProfileRecord>;
    updateQualityProfile(profile: ArrQualityProfileRecord): Promise<void>;
}

export const hasProfileFix = (a: ServiceAdapter): a is ServiceAdapter & ProfileFixCapable =>
    typeof (a as Partial<ProfileFixCapable>).updateQualityProfile === 'function';

export type MissingLanguage = { name: string; code2: string; forced: boolean; hearingImpaired: boolean };

export type SubtitleGap = {
    service: string;
    kind: 'movie' | 'episode';
    id: number;
    /** Episodes only. Bazarr's episode subtitle endpoint needs it; get_subtitles strips it. */
    seriesId?: number;
    title: string;
    episodeTitle?: string;
    season?: number;
    episode?: number;
    releaseName?: string;
    missing: MissingLanguage[];
};

/**
 * A subtitle gap says what is missing; this says whether Bazarr is currently
 * able to do anything about it.
 */
export type SubtitleProvider = {
    service: string;
    name: string;
    healthy: boolean;
    /** The provider's own words, present only when unhealthy. */
    status?: string;
    retryAt?: string;
};

/** One title, as `diagnose_media` asks about it: a film by its Radarr id, a series by its Sonarr id. */
export type SubtitleItem = { kind: 'movie'; id: number } | { kind: 'series'; seriesId: number };

export interface SubtitleCapable {
    getMissingSubtitles(): Promise<SubtitleGap[]>;
    /** The gaps of one title, without reading every wanted subtitle in the library. */
    getMissingSubtitlesFor(item: SubtitleItem): Promise<SubtitleGap[]>;
    getProviders(): Promise<SubtitleProvider[]>;
}

export const hasSubtitles = (a: ServiceAdapter): a is ServiceAdapter & SubtitleCapable =>
    typeof (a as Partial<SubtitleCapable>).getMissingSubtitles === 'function';

export type SubtitleSearchTarget = {
    kind: 'movie' | 'episode';
    id: number;
    /** Required for an episode. */
    seriesId?: number;
    /** Two-letter code, as `SubtitleGap.missing[].code2` reports it. */
    language: string;
    forced: boolean;
    hearingImpaired: boolean;
};

export interface SubtitleSearchCapable {
    /** Asks for one language for one item. Queued upstream, so it resolves before any subtitle exists. */
    triggerSubtitleSearch(target: SubtitleSearchTarget): Promise<void>;
    /** One item Bazarr tracks, missing anything or not, by the id a search
     *  takes: a film's Radarr id or an episode's Sonarr id. Undefined when
     *  Bazarr has no such item. */
    readSubtitleItem(kind: 'movie' | 'episode', id: number): Promise<SubtitleGap | undefined>;
}

export const hasSubtitleSearch = (a: ServiceAdapter): a is ServiceAdapter & SubtitleSearchCapable =>
    typeof (a as Partial<SubtitleSearchCapable>).triggerSubtitleSearch === 'function';

/**
 * What else holds a download in its client, beside its own status. `queue`:
 * the client's whole queue is paused, which a resume ends. On SABnzbd,
 * `postProcessing`: the wait its "Pause Downloading During Post-Processing"
 * switch adds, which a resume does not end. On NZBGet, `postPaused`: its
 * post-processing is paused, which holds a download waiting for it or in it;
 * `queueAndPostPaused`: both hold a repair, the queue the repair files it
 * asked for.
 */
export type QueueHold = 'queue' | 'postProcessing' | 'postPaused' | 'queueAndPostPaused';

/**
 * What a queue row or a pause state can name as holding it: a `QueueHold`, or
 * on Deluge `scheduler`, an hour its Scheduler plugin's Schedule marks Paused.
 * The plugin pauses the session then, and would pause a resume again the next
 * time it runs in a Paused hour, so this server refuses one.
 */
export type ClientHold = QueueHold | 'scheduler';

/** `heldBy` to spread into a row or a pause state, when something holds it. */
export const withHold = <H extends ClientHold>(hold: H | undefined): { heldBy?: H } => (hold === undefined ? {} : { heldBy: hold });

export type QueueItem = {
    service: string;
    id: string;
    title: string;
    status: string;
    protocol?: string;
    sizeBytes?: number;
    remainingBytes?: number;
    etaSeconds?: number;
    /** The download's message, from the client or the *arr: why it is in trouble, or a note on it. `get_queue` shows it only at `detail: "full"`. */
    errorMessage?: string;
    /** The *arr's id for the movie, series or artist this row was grabbed for, as a string. Absent on an orphan and on a download client's row. */
    mediaId?: string;
    /** No movie, series or artist behind it. Not the same as safe to remove. */
    orphaned?: boolean;
    /** Internal, Lidarr only: the row names an artist but no album, so Lidarr cannot ignore the download. Never returned by a tool. */
    noAlbum?: true;
    /** Internal, SABnzbd, NZBGet and Deluge rows only: what holds it in the client, as `ClientHold` says. Never returned by a tool. */
    heldBy?: ClientHold;
    /** `trackedDownloadState`; `importBlocked` is the stuck one. */
    importState?: string;
    /** The download client's own id for this grab: what `import_download`'s
     *  `import` action is addressed with. */
    downloadId?: string;
    /** On an *arr row below `detail: "full"`: the download client whose own row of this grab `get_queue` folded into it. */
    client?: string;
    /** Why Radarr, Sonarr, Whisparr or Lidarr will not import it, one line per reason. */
    statusMessages?: string[];
    /** ISO 8601, when the item arrived. Grimmory's Bookdrop rows only. */
    addedAt?: string;
    /** Torrent clients only. Absent when the client did not say; `null` at `detail: "full"` when qBittorrent has no metadata yet. */
    private?: boolean | null;
    /** qBittorrent, at `detail: "full"`: share ratio, also for a torrent that is not seeding. */
    ratio?: number;
    /** qBittorrent, at `detail: "full"`: total time seeded, also for a torrent that is not seeding. */
    seedingSeconds?: number;
    /** qBittorrent, at `detail: "full"`: the files, capped at `TORRENT_FILES_SHOWN`. Names are fenced. */
    files?: TorrentFileRow[];
    /** How many files the cap on `files` left out. */
    filesOmitted?: number;
    /** qBittorrent, at `detail: "full"`: each tracker by hostname only, never its URL or message. */
    trackers?: TorrentTrackerRow[];
    /** Torrent clients only, and only once the download has finished. */
    seeding?: SeedingState;
    /** Torrent clients only, at `detail: "full"`: what Cleanuparr's rules match on. Not fenced, like rule categories. */
    category?: string;
    tags?: string[];
    savePath?: string;
    /** Cleanuparr's strikes on this download, one per kind since that kind's last reset, at `detail: "full"`. Real ones first, then the highest count. */
    strikes?: Omit<Strike, 'kind'>[];
    /** Cleanuparr reached its strike limit on this download, and removes it on its next run. */
    markedForRemoval?: true;
    /** Internal: what Cleanuparr's rules match on. Never returned by a tool. */
    torrent?: TorrentFacts;
};

/**
 * Where a finished torrent stands against the limit that applies to it.
 * Limits are the client's effective ones: absent means none applies.
 * `ratio` is absent when it is infinite or not known yet. The flags are only
 * ever `true`, like `orphaned`, so 500 rows stay inside the budget.
 */
export type SeedingState = {
    ratio?: number;
    seedingSeconds?: number;
    ratioLimit?: number;
    seedingLimitSeconds?: number;
    /** The torrent overrides the client default, possibly with "no limit". */
    ownLimit?: true;
    overLimit?: true;
    /** qBittorrent skips share limits for force-started torrents. */
    forced?: true;
    /** Set when `overLimit` was judged against a Cleanuparr rule instead of the client's limit. */
    limitSource?: 'cleanuparr';
    cleanuparr?: CleanuparrVerdict;
};

type CleanuparrVerdict =
    | {
          rule: string;
          action: RuleAction;
          ratioLimit?: number;
          seedingLimitSeconds?: number;
          minSeedSeconds?: number;
          dryRun?: true;
          notEnforced?: true;
          uncertain?: string;
          /**
           * When `action` falls due: the next Download Cleaner run once the
           * torrent is past the rule, or the moment it will reach the rule's
           * seed time. Only for a certain, scheduled rule the clock can reach.
           */
          dueAt?: string;
      }
    | { skipped: string }
    /** No rule covers it, and the first filter that ruled every rule out. */
    | { unmatched: UnmatchedReason };

/** A torrent client's default seed limits. Absent means none. */
export type ClientSeedLimits = {
    service: string;
    ratioLimit?: number;
    seedingLimitSeconds?: number;
    /** What the client does when a torrent reaches the limit. */
    action: 'stop' | 'remove' | 'remove with content' | 'super seeding' | 'unknown';
};

export interface SeedLimitsCapable {
    getSeedLimits(): Promise<ClientSeedLimits>;
}

export const hasSeedLimits = (a: ServiceAdapter): a is ServiceAdapter & SeedLimitsCapable =>
    typeof (a as Partial<SeedLimitsCapable>).getSeedLimits === 'function';

export type CleanuparrRuleSet = {
    /** Cleanuparr's name for the client. */
    client: string;
    clientType: string;
    /** `host:port` Cleanuparr reaches it on, matched against `TorrentEndpoint.endpoint`. */
    endpoint?: string;
    rules: CleanuparrRule[];
    /** The Download Cleaner's per-client modules. Absent when Cleanuparr did not report them. */
    unlinked?: UnlinkedModule;
    deadTorrents?: DeadTorrentModule;
    orphanedFiles?: OrphanedFilesModule;
    /** Internal: the orphan scan's paths unfenced, for comparing with save paths. Never returned by a tool. */
    orphanScan?: { scanDirectories: string[]; orphanedDirectory: string };
};

/** Moves a finished torrent with no hardlinks out of `categories` into `target`, a category or, with `useTag`, a tag. */
type UnlinkedModule =
    | { enabled: false }
    | { enabled: true; categories: string[]; target: string; useTag?: true; ignoredRootDirs?: string[] };

/** Moves a finished torrent reporting no seeders on `maxStrikes` runs in a row out of `categories` into `target`. */
type DeadTorrentModule =
    | { enabled: false }
    | { enabled: true; categories: string[]; target: string; useTag?: true; maxStrikes: number };

/**
 * Moves each entry directly inside a scan directory that no torrent claims, is
 * not excluded and is older than `minFileAgeHours` into `orphanedDirectory`.
 * Absent `purgeAfterHours` means that directory is never purged.
 */
type OrphanedFilesModule =
    | { enabled: false }
    | {
          enabled: true;
          scanDirectories: string[];
          orphanedDirectory: string;
          excludePatterns: string[];
          minFileAgeHours: number;
          purgeAfterHours?: number;
      };

export type CleanuparrSeeding = {
    sets: CleanuparrRuleSet[];
    dryRun: boolean;
    /** The Download Cleaner job is scheduled. Unscheduled rules are never applied. */
    enforced: boolean;
    /** When the scheduled Download Cleaner runs next, from its job. Absent when it is not scheduled or did not say. */
    nextRunAt?: string;
    ignored: string[];
};

/** One kind of strike against a download: `reason` reads `dead torrent`, `kind` is Cleanuparr's `DeadTorrent`. */
export type Strike = { count: number; reason: string; kind: string; lastAt: string; dryRun?: true };

/** One download's standing strikes, as Cleanuparr itself counts them. */
export type DownloadStrikes = {
    /** The torrent hash or usenet id, lower-cased: what a queue row is joined on. */
    downloadId: string;
    /** Real strikes first, then the highest count. */
    strikes: Strike[];
    /** The strike limit is reached, and Cleanuparr removes it on its next run. */
    markedForRemoval: boolean;
};

export interface CleanuparrCapable {
    getSeedingRules(): Promise<CleanuparrSeeding>;
    readStrikes(): Promise<DownloadStrikes[]>;
}

export const hasCleanuparr = (a: ServiceAdapter): a is ServiceAdapter & CleanuparrCapable =>
    typeof (a as Partial<CleanuparrCapable>).getSeedingRules === 'function';

/** What a removal does to a private torrent: never judged, removed but left seeding, or deleted from the client. */
export type PrivateTorrentHandling = 'skipped' | 'kept_in_client' | 'deleted_from_client';

/** One strike kind, or one stall or slow rule, and what Cleanuparr does when its count is reached. */
export type CleanuparrStrikeLimit = {
    strike: 'FailedImport' | 'DownloadingMetadata' | 'Errored' | 'Stalled' | 'Slow';
    /** A stall or slow rule's name, fenced. */
    rule?: string;
    maxStrikes: number;
    /** `change_category` keeps the torrent in the client under another category; `remove` takes it out of the *arr queue. */
    atLimit: 'remove' | 'change_category';
    /** Which torrents the strike is counted on. */
    appliesTo: 'public' | 'private' | 'both';
    /** Absent when `appliesTo` is `public`. */
    privateTorrents?: Exclude<PrivateTorrentHandling, 'skipped'>;
    /** Completion range a rule applies within, when it is narrower than 0 to 100%. */
    completion?: string;
    /** Slow rules: the speed below which a strike is counted. */
    minSpeed?: string;
    /** Slow rules: the hours a download may take before a strike is counted. */
    maxTimeHours?: number;
    /** Failed imports: whether the arr's messages must match (`include`) or must not match (`exclude`) the patterns. */
    patterns?: { mode: 'include' | 'exclude'; count: number };
    /** Failed imports: Cleanuparr tries to import a blocked download before it strikes it. */
    forceImport?: boolean;
};

export type CleanuparrQueueCleaner = {
    enabled: boolean;
    /** The job is on its schedule, from `/api/jobs`. Absent when the job list could not be read. */
    scheduled?: boolean;
    schedule: string;
    strikes: CleanuparrStrikeLimit[];
    /** A removal always blocklists the release in the *arr. A search follows only when Seeker search is on. */
    onRemoval: { blocklisted: true; searchesAgain?: boolean };
    /** Downloads the arr cannot map to a film or episode are judged too. */
    processNoContentId: boolean;
    ignoredCount: number;
};

export type CleanuparrMalwareBlocker = {
    enabled: boolean;
    scheduled?: boolean;
    schedule: string;
    /** Per *arr, only the enabled ones. A URL is reduced to its host, a local file to `file`. */
    blocklists: { arr: string; type: 'blacklist' | 'whitelist'; source: string }[];
    /** Blocked files are skipped in the client; the download is removed when every file is blocked, or any. */
    removesWhen: 'all_files_blocked' | 'any_file_blocked';
    privateTorrents: PrivateTorrentHandling;
    processNoContentId: boolean;
    ignoredCount: number;
};

export type CleanuparrRemovals = {
    queueCleaner?: CleanuparrQueueCleaner;
    malwareBlocker?: CleanuparrMalwareBlocker;
    /** Settings that delete what a user likely wants kept, and sources that could not be read. */
    notes: string[];
};

export interface CleanuparrRemovalCapable {
    getRemovalRules(): Promise<CleanuparrRemovals>;
}

export const hasCleanuparrRemovals = (a: ServiceAdapter): a is ServiceAdapter & CleanuparrRemovalCapable =>
    typeof (a as Partial<CleanuparrRemovalCapable>).getRemovalRules === 'function';

export interface TorrentEndpoint {
    /** `host:port` of the client, for matching Cleanuparr's record of it. */
    readonly endpoint: string;
}

export const hasTorrentEndpoint = (a: ServiceAdapter): a is ServiceAdapter & TorrentEndpoint =>
    typeof (a as Partial<TorrentEndpoint>).endpoint === 'string';

/**
 * Where a cleanup candidate stands. `scheduled` waits for its date, `eligible`
 * is past it and goes at the next run of the deletion task, `disabled` has no
 * rule that deletes on its own, `postponed` and `canceled` were held back.
 */
export type CleanupState = 'disabled' | 'scheduled' | 'eligible' | 'postponed' | 'canceled';

/** Something a cleanup rule matched, which may be deleted or moved. Reclaimerr's candidate. */
export type CleanupCandidate = {
    id: string;
    kind: 'movie' | 'series';
    /** movie, version, series, season or episode. */
    scope: string;
    /** Fenced. Carries `S01` or `S01E02` for a season or an episode. */
    title: string;
    year?: number;
    tmdbId?: number;
    seasonNumber?: number;
    episodeNumber?: number;
    /** The cleanup rules that matched it, by name, fenced. */
    rules: string[];
    reason?: string;
    operation: 'delete' | 'move';
    state: CleanupState;
    /** When automatic deletion may act on it. In the past for `eligible`. */
    eligibleAt?: string;
    postponedUntil?: string;
    /** What stops it being acted on, fenced. */
    blockers?: string[];
    deleteAttempts?: number;
    lastDeleteError?: string;
};

export type CleanupProtection = {
    kind: 'movie' | 'series';
    scope: string;
    title: string;
    tmdbId?: number;
    seasonNumber?: number;
    episodeNumber?: number;
    permanent: boolean;
    expiresAt?: string;
    reason?: string;
};

/** A deletion or move the cleanup service carried out. */
export type CleanupRemoval = {
    at: string;
    kind: 'movie' | 'series';
    scope: string;
    title: string;
    tmdbId?: number;
    seasonNumber?: number;
    episodeNumber?: number;
    operation: 'delete' | 'move';
    rules: string[];
    reason?: string;
};

export type CleanupRule = { id: string; name: string; kind: string; outcome: string; enabled: boolean };

/** The whole picture, for `get_stack_health`. Absent parts were not readable with the token's scopes. */
export type CleanupOverview = {
    service: string;
    /** Whether the deletion task runs at all. Without it nothing is deleted on its own. */
    autoDelete?: { enabled: boolean; nextAt?: string };
    totals?: { candidates: number; reclaimableBytes: number; reclaimedBytes: number; reclaimedItems: number };
    rules?: CleanupRule[];
    /** Soonest first: eligible, then scheduled, then the ones held back. */
    candidates?: Window<CleanupCandidate>;
    /**
     * Eligible or scheduled, counted over every candidate, not only the ones `candidates` returns.
     * `capped`: even those ran past the pages read, so `count` is a floor and `firstAt` may not be the soonest.
     */
    going?: { count: number; firstAt?: string; capped?: true };
    protections?: number;
    /**
     * The read hit its page cap, so this is a partial answer. On Reclaimerr the
     * candidate list itself is cut: `items` past the ones set to go cover only
     * the ones read. On Maintainerr every member is listed and what is missing
     * is the titles of the ones past the cap.
     */
    capped?: true;
};

/** One title's standing, for `get_media_details` and `diagnose_media`. */
export type CleanupStatus = {
    service: string;
    candidates: CleanupCandidate[];
    protections: CleanupProtection[];
    /** Newest first. */
    removals: CleanupRemoval[];
};

export interface CleanupCapable {
    readCleanupOverview(want: number): Promise<CleanupOverview>;
    readCleanupStatus(kind: 'movie' | 'series', tmdbId: number): Promise<CleanupStatus>;
}

/** Module-local: every reader wants `cleanupSource`, which decides between two of these. */
const hasCleanup = (a: ServiceAdapter): a is ServiceAdapter & CleanupCapable =>
    typeof (a as Partial<CleanupCapable>).readCleanupStatus === 'function';

/**
 * Which cleanup service answers, when a stack runs more than one. Reclaimerr
 * first: its `readCleanupStatus` carries protections and removals, and
 * Maintainerr's cannot (it keys an exclusion by media-server id and logs a
 * removal by title alone), so preferring Reclaimerr never drops a field that
 * was there before. `get_history` is unaffected and reads every one of them.
 *
 * Stated here rather than left to `find`, which took whichever adapter came
 * first and so decided it by `listInstances`' alphabetical order: once
 * Maintainerr joined Reclaimerr as `CleanupCapable`, that silently handed the
 * slot to Maintainerr on a stack running both.
 */
const CLEANUP_PREFERENCE: readonly ServiceId[] = ['reclaimerr', 'maintainerr'];

export const cleanupSource = (adapters: readonly ServiceAdapter[]): (ServiceAdapter & CleanupCapable) | undefined => {
    const sources = adapters.filter(hasCleanup);
    const preferred = CLEANUP_PREFERENCE.map(type => sources.find(a => a.type === type)).find(a => a !== undefined);
    return preferred ?? sources[0];
};

/**
 * Why an automation service (SuggestArr) filed a request. `similar`: TMDB
 * recommended it from a title someone watched, `sourceTmdbId`, of the same
 * kind. The other reasons are SuggestArr's job types with no watched title.
 */
export type RequestOrigin = {
    service: string;
    requestedAt: string;
    reason: 'similar' | 'discover' | 'list_import' | 'trakt' | 'ai' | 'unknown';
    sourceTmdbId?: number;
};

/** One automation job and the limits that cap what one run of it requests. */
export type AutomationJob = {
    id: string;
    name: string; // fenced
    /** SuggestArr's job type: recommendation, discover, trakt_recommendations or list_import. */
    type: string;
    enabled: boolean;
    /** `daily`, or a cron expression. */
    schedule: string;
    mediaType: string;
    /** Titles one run may consider. */
    maxResults?: number;
    /** Requests per watched title: films and series. Absent when the job takes SuggestArr's global setting, which its API does not expose. */
    maxSimilarMovie?: number;
    maxSimilarTv?: number;
    /** Per media user in `requestLimitWindowHours`; absent when the guardrail is off. */
    maxRequestsPerUser?: number;
    requestLimitWindowHours?: number;
    /** The newest run. `at` is the service's local time, which it writes with no offset. */
    lastRun?: { status: string; at: string; requested: number; error?: string };
};

export type AutomationOverview = {
    service: string;
    /** Enabled jobs first, cut to `want`; `total` counts every job. */
    jobs: Window<AutomationJob>;
    /** Counted over every job, not only the ones `jobs` returns. */
    enabled: { count: number; lastRunFailed: number };
    requests?: { today: number; thisWeek: number; thisMonth: number; total: number };
};

export interface RequestAutomationCapable {
    readAutomationOverview(want: number): Promise<AutomationOverview>;
    /** The newest request this service filed for the title, or `undefined` when it filed none. */
    readRequestOrigin(kind: 'movie' | 'series', tmdbId: number): Promise<RequestOrigin | undefined>;
}

export const hasRequestAutomation = (a: ServiceAdapter): a is ServiceAdapter & RequestAutomationCapable =>
    typeof (a as Partial<RequestAutomationCapable>).readRequestOrigin === 'function';

/**
 * A torrent indexer's seed criteria. An *arr hands these to the client with
 * each grab, overriding the client default; absent means the default applies.
 * Prowlarr's are pushed into each app's copy when it syncs.
 */
export type IndexerSeedCriteria = {
    service: string;
    indexer: string;
    /** Prowlarr only: public, private or semiPrivate. */
    privacy?: string;
    seedRatio?: number;
    seedTimeSeconds?: number;
    /** Sonarr's season packs, Lidarr's discographies, and Prowlarr's packs. */
    packSeedTimeSeconds?: number;
};

export interface SeedCriteriaCapable {
    getSeedCriteria(): Promise<IndexerSeedCriteria[]>;
}

export const hasSeedCriteria = (a: ServiceAdapter): a is ServiceAdapter & SeedCriteriaCapable =>
    typeof (a as Partial<SeedCriteriaCapable>).getSeedCriteria === 'function';

export interface QueueCapable {
    getQueue(): Promise<QueueItem[]>;
    /**
     * What the queue's rows are downloads of, set by the *arrs. Absent on a
     * download client, whose rows can be anything. Lets a caller that only
     * wants films and series leave Lidarr's queue out without naming it.
     * `book` is Shelfmark's: what it downloads are books, the kind Grimmory's
     * library rows carry.
     */
    readonly queueKind?: LibraryKind;
}

export const hasQueue = (a: ServiceAdapter): a is ServiceAdapter & QueueCapable =>
    typeof (a as Partial<QueueCapable>).getQueue === 'function';

/** `subtitle` is Bazarr's: a downloaded subtitle is not an `imported` grab,
 *  and calling it one would put it in the answer to "what did Radarr import
 *  last night". `retagged` is Lidarr's: a file whose embedded tags were
 *  rewritten, which changes its contents, not its name, so it is not
 *  `renamed`. Placed after `subtitle`, as agreed in #399. */
export const HISTORY_EVENT_TYPES = [
    'grabbed',
    'imported',
    'failed',
    'deleted',
    'renamed',
    'added',
    'ignored',
    'subtitle',
    'retagged',
    'unknown',
    'strike',
    'stopped',
    'recovered',
    'recategorised',
    'scheduled',
    'protected',
    'metadata',
    'scanned',
    'requested'
] as const;
export type HistoryEventType = (typeof HISTORY_EVENT_TYPES)[number];

/**
 * What happened to a grab after it left the queue: the answer `get_queue`
 * cannot give once an item has failed, imported or been deleted, and
 * `trigger_search` cannot give at all, since it only hands back a command
 * handle.
 */
export type HistoryEntry = {
    service: string;
    id: string;
    at: string; // ISO
    event: HistoryEventType;
    /** Upstream's own spelling, e.g. `downloadFolderImported`. Always set by
     *  the adapter, so an event this server does not yet recognise is not
     *  silently hidden: optional here only because get_history trims it
     *  below `detail: full`. */
    rawEvent?: string;
    title: string; // fenced
    /** The movie, series or artist id: hand it to get_media_details or trigger_search. */
    mediaId?: string;
    /** Webhook rows only. A re-added title gets a new `mediaId`, and these stay. */
    externalIds?: { tmdb?: number; tvdb?: number; imdb?: string; mbid?: string };
    /** Sonarr only. Kept separate from `mediaId`, which always names the series. */
    episodeId?: string;
    indexer?: string; // fenced
    quality?: string;
    /** Matched custom format names, fenced; present when the *arr reported them. */
    customFormats?: string[];
    /** Custom format score for this event; present when the *arr reported a numeric score (including 0). */
    customFormatScore?: number;
    /** Internal: structured quality metadata from *arr history for downgrade detection. Never returned by get_history. */
    qualityInfo?: { id?: number; name?: string; source?: string; resolution?: number; modifier?: string };
    reason?: string; // fenced
    /** SABnzbd only: fenced and URL-scrubbed Download/Servers stage lines from `stage_log`. Trimmed below `detail: full`. */
    downloadLog?: string[];
    /** Internal: index in `downloadLog` where `Servers` lines begin so `get_history` preserves provider breakdown under page budgeting. Never returned by get_history. */
    downloadLogServersStart?: number;
    /** `grabbed` only. Not fenced: an opaque id, not prose, and future
     *  release-grab tooling needs it verbatim. */
    guid?: string;
    indexerId?: number;
    /** The download client's id for the grab. On Radarr, Sonarr and Cleanuparr rows it is lowercased, which is
     *  what links a Cleanuparr event to an *arr grab. On a download client's own row it is the id `get_queue`
     *  and the *arrs use, which is what `import_download`'s `postprocess` takes. Not fenced, for the same reason as `guid`. */
    downloadId?: string;
    /** Cleanuparr only. */
    strikeCount?: number;
    /** Cleanuparr only: the kind of strike counted or reset, e.g. `DeadTorrent`. Cleanuparr counts each kind apart. */
    strikeType?: string;
    /** Cleanuparr only: logged under dry run, nothing was done. */
    dryRun?: true;
    /** Cleanuparr `recategorised` only. Category names, not prose, so not fenced. */
    oldCategory?: string;
    newCategory?: string;
    /** Cleanuparr only: the download client the event names, fenced. */
    downloadClient?: string;
    /** Cleanuparr only: that client has since been deleted from Cleanuparr. */
    clientRemoved?: true;
};

/** The first rows of a longer list, and how long that list is. */
export type Window<T> = {
    items: T[];
    total: number;
    /** `total` is a ceiling, not a count: a locally filtered read stopped before the end. */
    atMost?: true;
};

export type HistoryQuery = {
    id?: string;
    since?: string;
    eventType?: HistoryEventType;
    /** How many of the newest rows the caller needs. Omitted means all. */
    want?: number;
};

export interface HistoryCapable {
    /**
     * An array is the whole history, and the caller filters it by `eventType`.
     * A window is already filtered, newest first, and holds at least the first
     * `want` rows of `total`.
     */
    readHistory(opts: HistoryQuery): Promise<HistoryEntry[] | Window<HistoryEntry>>;
}

export const hasHistory = (a: ServiceAdapter): a is ServiceAdapter & HistoryCapable =>
    typeof (a as Partial<HistoryCapable>).readHistory === 'function';

/**
 * An *arr's Redownload Failed settings from `/config/downloadclient`.
 * Absent fields mean the setting could not be read or was not a boolean.
 */
export type RedownloadFailedConfig = {
    autoRedownloadFailed?: boolean;
    autoRedownloadFailedFromInteractiveSearch?: boolean;
};

/**
 * Resolution of one history event id for `mark_history_failed`.
 *
 * The tool targets a `grabbed` history record so the preview can verify the
 * grab exists, name the release, and disclose pack scope across all grabbed
 * rows sharing the same `downloadId`. Passing an `imported` event resolves the
 * matching `grabbed` record via `downloadId`; every other case reports why it
 * cannot proceed safely.
 */
export type HistoryFailLookup =
    | { found: false; searched?: number; total?: number }
    | {
          found: true;
          status: 'ready';
          requested: HistoryEntry;
          grab: HistoryEntry;
          alreadyFailed: boolean;
          /** Every `grabbed` history id sharing this downloadId (sorted numerically). */
          affectedGrabIds: string[];
          /** True on a direct `grabbed` call when the downloadId scan could not confirm pack scope. */
          packScopeUnknown: boolean;
      }
    | { found: true; status: 'not_grabbed'; requested: HistoryEntry }
    | { found: true; status: 'no_download_id'; requested: HistoryEntry }
    | { found: true; status: 'no_grab'; requested: HistoryEntry }
    | { found: true; status: 'incomplete_download_scan'; requested: HistoryEntry; searched: number; total?: number }
    | { found: true; status: 'media_mismatch'; requested: HistoryEntry; candidates: HistoryEntry[] }
    | { found: true; status: 'part_mismatch'; requested: HistoryEntry; candidates: HistoryEntry[] }
    | { found: true; status: 'grab_after_import'; requested: HistoryEntry; candidates: HistoryEntry[] }
    | { found: true; status: 'ambiguous'; requested: HistoryEntry; candidates: HistoryEntry[] };

export interface HistoryFailCapable {
    findHistoryForFail(id: string): Promise<HistoryFailLookup>;
    readRedownloadFailedConfig(): Promise<RedownloadFailedConfig>;
    markHistoryFailed(id: string): Promise<void>;
}

export const hasHistoryFail = (a: ServiceAdapter): a is ServiceAdapter & HistoryFailCapable =>
    typeof (a as Partial<HistoryFailCapable>).markHistoryFailed === 'function';

export type WantedScope = 'missing' | 'upgradable';

/**
 * Episode- and movie-level detail `get_library`'s aggregate season counts
 * cannot give: which titles are actually missing, or which already have a
 * file but not yet the quality the profile wants.
 *
 * Radarr's wanted rows are movies, so `season`/`episode`/`episodeTitle` stay
 * unset. Sonarr's are episodes: `id` still names the **series** (the one
 * `trigger_search` and `get_media_details` take), never the episode, and
 * `title` names the show while `episodeTitle` names the episode.
 */
export type WantedItem = {
    service: string;
    /**
     * The thing `id` names, which is what `get_media_details` takes: a Sonarr
     * row is `series` though it lists an episode, and a Lidarr row is `artist`
     * though it lists an album, which `albumId` and `albumTitle` name.
     */
    kind: LibraryKind;
    id: string;
    title: string; // fenced
    season?: number;
    episode?: number;
    episodeTitle?: string; // fenced
    /** Lidarr only: the album's own id, which `set_monitoring` takes with `level: "album"`. */
    albumId?: string;
    albumTitle?: string; // fenced
    airDate?: string;
    monitored: boolean;
};

export interface WantedCapable {
    /** At least the first `want` rows of the list, or all of it when omitted. */
    readWanted(scope: WantedScope, want?: number): Promise<Window<WantedItem>>;
}

export const hasWanted = (a: ServiceAdapter): a is ServiceAdapter & WantedCapable =>
    typeof (a as Partial<WantedCapable>).readWanted === 'function';

/**
 * One row from an interactive release search: what `trigger_search` cannot
 * show, since it only hands back a queued command.
 *
 * A real capture found *every* release rejected on both a Radarr and a
 * Sonarr search: 2 of 2 and 516 of 516, both times because the library
 * already held an equal-or-better file. That is the ordinary case, not a
 * failure: a tool that dropped rejected rows would have answered empty on
 * both, so this returns every release, marked, with the reasons upstream
 * gave.
 */
export type ReleaseCandidate = {
    service: string;
    /** With `indexerId`, what a future grab tool binds to. Often a URL, not
     *  an opaque token: never treat it as one. Always set by the adapter;
     *  optional here only so get_releases can trim it below `detail: full`,
     *  the same reason HistoryEntry's `guid` is optional. */
    guid?: string;
    indexerId?: number;
    indexer: string; // fenced
    title: string; // fenced: uploader-chosen
    sizeBytes?: number;
    /** Torrent-only. Absent on a usenet release, which has no seeder count:
     *  never defaulted to 0, which would read as "nobody has this". */
    seeders?: number;
    /** Shelfmark's, where the source counts them. Absent when it does not, never defaulted to 0. */
    downloads?: number;
    age?: number;
    quality?: string;
    language?: string;
    protocol?: string;
    rejected: boolean;
    /** Fenced. Always set by the adapter; optional here only so get_releases
     *  can trim it below `detail: full`: `rejected` alone survives at
     *  `minimal`, without the (often several) reasons attached. */
    rejections?: string[];
};

/** The item a release search is for, and the part of it to search: see `findReleases`. */
export type ReleaseScope = { id: string; season?: number; episode?: string; album?: string };

export interface ReleaseSearchCapable {
    /** `season` and `episode` (an episode id) are Sonarr-only and mutually
     *  exclusive; a Radarr adapter refuses rather than ignoring them. `album`
     *  (one album id of the artist `id`) is Lidarr-only: the others refuse it,
     *  and Lidarr refuses `season` and `episode`. Slow upstream: see
     *  `RELEASE_SEARCH_TIMEOUT_MS`. */
    findReleases(opts: ReleaseScope): Promise<ReleaseCandidate[]>;
}

export const hasReleaseSearch = (a: ServiceAdapter): a is ServiceAdapter & ReleaseSearchCapable =>
    typeof (a as Partial<ReleaseSearchCapable>).findReleases === 'function';

/**
 * Taking one specific release from that list.
 *
 * Separate from `ReleaseSearchCapable` because it is a write: the two always
 * arrive together on the *arrs, but a service that could only list releases
 * would still be a legitimate implementation of the read half.
 */
export interface ReleaseGrabCapable {
    /** `guid` and `indexerId` come from a `ReleaseCandidate` verbatim; nothing
     *  else identifies a release. */
    grabRelease(opts: { guid: string; indexerId: number }): Promise<void>;
    /** `findReleases` ranks its list, so `grab_release` may take the first when no
     *  release is named. Shelfmark's, by downloads. An *arr's list is unranked. */
    readonly grabsFirstReleaseByDefault?: boolean;
}

export const hasReleaseGrab = (a: ServiceAdapter): a is ServiceAdapter & ReleaseGrabCapable =>
    typeof (a as Partial<ReleaseGrabCapable>).grabRelease === 'function';

/**
 * Reading a series' episodes as *files plus metadata*, which is what
 * `fix_metadata` compares. Distinct from `listEpisodeItems`, which answers
 * about watch state and deliberately does not ask the server for file paths.
 */
export interface MetadataInspectCapable {
    /** Every episode of one series, with the file path the server has for it
     *  where it has one. */
    readEpisodeMetadata(user: ServiceUser, seriesItemId: string): Promise<EpisodeRecord[]>;

    /** Every film in one call, or just one when `itemId` is given. Films need
     *  no per-title read the way episodes need a per-series one, but a caller
     *  repairing a single film should not pull the whole library to find it. */
    readMovieMetadata(user: ServiceUser, itemId?: string): Promise<MovieRecord[]>;

    /** Locked fields per item, for servers whose list reads leave them out.
     *  Absent where the reads above already carry them. */
    readLockedFields?(itemIds: readonly string[]): Promise<Map<string, string[]>>;

    /** How the server's own UI clears a lock, in its own labels, for a remedy to quote. */
    readonly unlockHow: string;
}

export const hasMetadataInspect = (a: ServiceAdapter): a is ServiceAdapter & MetadataInspectCapable =>
    typeof (a as Partial<MetadataInspectCapable>).readEpisodeMetadata === 'function';

/**
 * Rewriting that metadata from the provider.
 *
 * Split from `MetadataInspectCapable` for the same reason the release pair is
 * split, and here the split is load-bearing rather than tidy: the Plex adapter
 * is read-only and is expected to implement the inspect half alone (#203), so
 * a media server that can find the problem but not repair it is a real
 * configuration, not a hypothetical one.
 */
export interface MetadataRepairCapable {
    /**
     * Re-match the item to a provider and replace its metadata wholesale.
     * Irreversible: the previous metadata is not recoverable, which is why
     * every caller is `destructive` tier.
     */
    /** `settled` is true when the server finished the work before answering,
     *  so a caller reading straight afterwards is reading a final result rather
     *  than a snapshot mid-refresh. `matchedTo` is what the server matched the
     *  item to, fenced, when it reports one. */
    repairMetadata(
        itemId: string,
        opts: { tvdbId?: number; tmdbId?: number }
    ): Promise<{ settled: boolean; matchedTo?: { name: string; year?: string } }>;

    /**
     * What a repair that pins a provider id would take from the item's locks,
     * on a server whose identify does not respect them. `parts` are the
     * records `MetadataInspectCapable` read for the item, so a film costs no
     * request; a series costs two, for its own locks and its episodes'. Empty,
     * without a request, where the server's identify keeps every lock.
     */
    identifyLockLoss?(item: { itemId: string; kind: 'movie' | 'series' }, parts: readonly { id: string; locks?: ItemLocks }[]): Promise<LockLoss>;

    /** True where that identify clears the locks it meets, so `fix_metadata` refuses a locked item. */
    readonly identifyClearsLocks?: boolean;
}

/**
 * The item's own locks (`item` for the whole-item lock, else the field's
 * name) and the episodes under it locked as a whole (`name` fenced); or
 * `unread` when the server did not report its locks, so no loss can be ruled
 * out.
 */
export type LockLoss =
    | { own: readonly string[]; wholeLockedEpisodes: readonly { id: string; name: string; season?: number; episode?: number }[] }
    | { unread: true };

/**
 * One audio file whose embedded tags differ from Lidarr's metadata, as
 * Lidarr's retag preview lists it. `field` is Lidarr's own name for the tag;
 * the values come from the file and from Lidarr's metadata, and are fenced.
 */
export type RetagFile = {
    trackFileId: number;
    /** The album the file is on; absent when Lidarr sent none. */
    albumId?: number;
    path: string;
    changes: { field: string; oldValue: string; newValue: string }[];
};

/**
 * How a `RetagFiles` run ended: the status it settled on, or, once it was
 * queued, why arr-mcp stopped waiting for it. It may still run then.
 */
export type RetagRun = { settled: true; status: string; message?: string } | { settled: false; commandId?: number; reason: string };

/**
 * A write whose last change has already been sent to the service, with the
 * wait for it to finish separated out so the write harness can hand the
 * instance's lane on first (#30).
 */
export type SentWrite<T> = {
    wait: () => Promise<T>;
    /** Releases any post-wait read-back guard once the caller finishes its verification read. */
    release?: () => void;
};

/**
 * Rewriting a music file's embedded tags from Lidarr's metadata, which is
 * how `fix_metadata` repairs music: the media server reads its music
 * metadata from those tags.
 */
export interface TagRepairCapable {
    /** Only the files whose tags differ: the artist's, or one album's when `albumId` is given. */
    previewRetag(artistId: string, albumId?: number): Promise<RetagFile[]>;
    /** Lidarr's "Tag Audio Files with Metadata" (`writeAudioTags`) and "Scrub Existing Tags" settings; `undefined` when Lidarr did not say. */
    readTagSettings(): Promise<{ scrubAudioTags: boolean | undefined; writeAudioTags: string }>;
    /** Runs Lidarr's `RetagFiles` on those files and waits for it to settle. */
    retagFiles(artistId: string, trackFileIds: readonly number[]): Promise<RetagRun>;
    /** Posts Lidarr's `RetagFiles` and returns a `wait` for the rest, so the instance's lane is free while it runs. */
    startRetagFiles?(artistId: string, trackFileIds: readonly number[]): Promise<SentWrite<RetagRun>>;
}

export const hasTagRepair = (a: ServiceAdapter): a is ServiceAdapter & TagRepairCapable =>
    typeof (a as Partial<TagRepairCapable>).retagFiles === 'function';

export const hasMetadataRepair = (a: ServiceAdapter): a is ServiceAdapter & MetadataRepairCapable =>
    typeof (a as Partial<MetadataRepairCapable>).repairMetadata === 'function';

/**
 * One release Radarr, Sonarr, Whisparr or Lidarr has decided not to grab again.
 *
 * The answer to "why does this keep getting skipped": `reason` is the *arr's
 * own message, usually relayed from the download client. Fenced, like every
 * other indexer- or client-supplied string.
 */
export type BlocklistEntry = {
    service: string;
    id: string;
    title: string; // fenced
    indexer?: string; // fenced
    at: string; // ISO
    reason?: string; // fenced
    protocol?: string;
    /** The movie, series or artist it belongs to: hand it to
     *  get_media_details. Never the episode, on Sonarr, for the same reason
     *  WantedItem.id is not. */
    mediaId?: string;
};

export interface BlocklistCapable {
    /** The newest `want` entries (all of them without it), and how many there are. */
    readBlocklist(want?: number): Promise<Window<BlocklistEntry>>;
    /** One entry by id, or `undefined`. Stops reading once it has seen it. */
    findBlocklistItem(id: string): Promise<BlocklistEntry | undefined>;
    removeBlocklistItem(id: string): Promise<void>;
}

export const hasBlocklist = (a: ServiceAdapter): a is ServiceAdapter & BlocklistCapable =>
    typeof (a as Partial<BlocklistCapable>).readBlocklist === 'function' &&
    typeof (a as Partial<BlocklistCapable>).findBlocklistItem === 'function';

export type CalendarEntry = {
    service: string;
    /** `album` is Lidarr's: `id` and `title` are the album's, and `artist` names who made it. */
    kind: 'movie' | 'episode' | 'album';
    id: number;
    title: string;
    seriesTitle?: string;
    /** Lidarr only, fenced: the album's artist, as `seriesTitle` is an episode's series. */
    artist?: string;
    season?: number;
    episode?: number;
    /** ISO 8601. When the item becomes available, whatever the service calls it. */
    date: string;
    /** No `monitored` beside it: an *arr calendar lists only monitored items unless sent `unmonitored=true`, which this never sends. */
    hasFile: boolean;
};

export interface CalendarCapable {
    getCalendar(range: { start: Date; end: Date }): Promise<CalendarEntry[]>;
}

export const hasCalendar = (a: ServiceAdapter): a is ServiceAdapter & CalendarCapable =>
    typeof (a as Partial<CalendarCapable>).getCalendar === 'function';

export type PlaybackEntry = {
    service: string;
    kind: 'now_playing' | 'resume' | 'next_up' | 'watched' | 'partially_watched';
    /**
     * Only on history rows, and only where the server can tell them apart.
     * `marked_played` is the item's played flag; `activity_log` is a play the
     * server logged without setting that flag: an offline client syncing
     * back, typically. Both answer "did they watch it".
     */
    source?: 'marked_played' | 'activity_log';
    /**
     * An `activity_log` play whose item has since left the library. Whether it
     * was ever marked played is unknowable then: a cleanup tool deleting
     * played items is the usual reason it is gone.
     */
    removedFromLibrary?: true;
    itemId: string;
    title: string;
    seriesTitle?: string;
    season?: number;
    episode?: number;
    user: string;
    positionSeconds?: number;
    runtimeSeconds?: number;
    percentComplete?: number;
    lastPlayed?: string;
    device?: string;
    /**
     * A film history row's release year, for the play-history store only:
     * Plex keeps it on a row whose item is deleted, when nothing else is left
     * to match the film on. `get_playback` never returns it.
     */
    releaseYear?: number;
};

/** `failed`: Seerr could not hand the approved request to Radarr or Sonarr. `completed`: it was fulfilled. */
export type RequestStatus = 'pending' | 'approved' | 'declined' | 'failed' | 'completed';

export type MediaRequest = {
    service: string;
    id: number;
    status: RequestStatus | 'unknown';
    mediaType: 'movie' | 'tv' | 'unknown';
    tmdbId?: number;
    tvdbId?: number;
    title?: string;
    requestedBy: string;
    /** The requester's user id. Ownership checks use this, never the name, which users choose themselves. */
    requestedById?: string;
    requestedAt?: string;
};

export interface RequestCapable {
    getRequests(opts: { user?: ServiceUser; status?: RequestStatus }): Promise<MediaRequest[]>;
}

export const hasRequests = (a: ServiceAdapter): a is ServiceAdapter & RequestCapable =>
    typeof (a as Partial<RequestCapable>).getRequests === 'function';

/** What one title's requests look like: the title when Seerr names it, and every request made for it. */
export type TitleRequests = {
    /** `seasons`: a series' season numbers, specials included, when Seerr lists them. */
    media?: { title: string; year?: number; seasons?: number[] };
    /** `seasons`: the season numbers a series request asked for, when Seerr lists them. */
    requests: (MediaRequest & { seasons?: number[] })[];
};

export interface RequestLookupCapable {
    /** One request by id; `undefined` when there is none or the id is not a number. */
    getRequest(id: string): Promise<MediaRequest | undefined>;
    getMediaRequests(mediaType: 'movie' | 'tv', tmdbId: number): Promise<TitleRequests>;
}

export const hasRequestLookup = (a: ServiceAdapter): a is ServiceAdapter & RequestLookupCapable =>
    typeof (a as Partial<RequestLookupCapable>).getMediaRequests === 'function';

/**
 * What a household has reported as broken: the other half of Seerr that
 * `get_requests` never surfaced. Seerr numbers both the kind and the state,
 * and a model handed `issueType: 2` cannot say what is wrong, so both are
 * mapped to words here.
 */
export type MediaIssue = {
    service: string;
    id: string;
    /** video | audio | subtitle | other */
    kind: string;
    /** open | resolved */
    status: string;
    createdAt?: string;
    /** The media it is about, when Seerr knows a title for it. */
    title?: string;
    /** `movie` | `tv`, when the issue payload names the media with an id to look it up by. */
    mediaType?: 'movie' | 'tv';
    /** TMDB id from the issue payload, when present. */
    tmdbId?: number;
    /** TVDB id from the issue payload; absent for movies (Seerr sends null). */
    tvdbId?: number;
    reportedBy?: string;
    /** The newest comments, fenced and capped: an issue can carry dozens. */
    comments: string[];
};

export interface IssueCapable {
    getIssues(opts: { limit: number }): Promise<MediaIssue[]>;
}

export type EpisodeSummary = {
    id: number;
    season: number;
    episode: number;
    title: string;
    airDate?: string;
    hasFile: boolean;
    monitored: boolean;
    /** 0 or absent when the episode has no file: Sonarr uses zero, not absence. */
    episodeFileId?: number;
    /** The audio languages on the file, as the service read them off it, e.g.
     *  `jpn/eng`. Absent when there is no file, or when the service has no
     *  media info for one. */
    audioLanguages?: string;
    quality?: string;
    /** Matched custom format names on the episode file, fenced. */
    customFormats?: string[];
    /** Custom format score of the episode file. */
    customFormatScore?: number;
};

/**
 * One season's *monitoring* state, from a single service.
 *
 * Deliberately not `SeasonSummary` from `core/resolver.ts`: that type is the
 * cross-service merged shape carrying watch counts and TVDB denominators, and
 * this is one service's own answer about one flag. Sharing a name would invite
 * merging them, and the service layer must not depend on the resolver.
 */
type SeasonMonitoring = { season: number; monitored: boolean };

export type MediaDetails = {
    service: string;
    kind: 'movie' | 'series' | 'item' | 'artist' | 'book';
    id: string;
    title: string;
    year?: number;
    overview?: string;
    monitored?: boolean;
    /** The service's own status word: see `MergedItem.acquisition.status`. */
    status?: string;
    hasFile?: boolean;
    /** Movies only: a series has no one file. The series answer is per
     *  episode, on `episodes[].audioLanguages`. */
    audioLanguages?: string;
    sizeBytes?: number;
    quality?: string;
    /** Assigned quality profile id on *arr items. */
    qualityProfileId?: number;
    /** Assigned quality profile name on *arr items, fenced. */
    qualityProfile?: string;
    /** Movies only: matched custom format names on the movie file, fenced. */
    customFormats?: string[];
    /** Movies only: custom format score of the movie file. */
    customFormatScore?: number;
    path?: string;
    /** An *arr's tag labels for the item, fenced; empty when it has none, absent when the tag list could not be read. */
    tags?: string[];
    ids: { tmdb?: number; tvdb?: number; imdb?: string; mbid?: string };
    /** Flattened from each service's nested shape to `source → value`. */
    ratings?: Record<string, number>;
    episodes?: EpisodeSummary[];
    episodeCount?: number;
    episodesTruncated?: boolean;
    /** Artists only. The albums under the artist, and the count of them. */
    albums?: AlbumSummary[];
    albumCount?: number;
    albumsTruncated?: boolean;
    /** Series only. Sonarr's per-season monitoring, as reported by Sonarr. */
    seasons?: SeasonMonitoring[];
    /** What a poster card shows; stripped from every tool's answer (`core/display.ts`). */
    display?: Display;
    /** Books only (Grimmory). Every free-text field here is fenced. */
    book?: {
        authors: string[];
        series?: string;
        seriesNumber?: number;
        library: string;
        formats: { format: string; fileName: string; sizeBytes?: number }[];
        isbn13?: string;
        asin?: string;
        matchScore?: number;
        addedOn?: string;
    };
};

/**
 * One album under an artist, as `get_media_details` reports it.
 *
 * `id` is Lidarr's album id, which is what `set_monitoring` takes with `level:
 * "album"`. That is the whole point of reading an artist this way: the library
 * lists artists, so the album ids a write needs are one call down.
 */
export type AlbumSummary = {
    id: string;
    title: string;
    year?: number;
    albumType?: string;
    monitored: boolean;
    hasFile: boolean;
    mbid?: string;
};

export interface MediaDetailCapable {
    getMediaDetails(id: string, opts: { includeEpisodes: boolean; episodeLimit: number }): Promise<MediaDetails>;
}

export const hasMediaDetails = (a: ServiceAdapter): a is ServiceAdapter & MediaDetailCapable =>
    typeof (a as Partial<MediaDetailCapable>).getMediaDetails === 'function';

export type SearchSource = 'library' | 'discover' | 'indexers';

export type SearchHit = {
    service: string;
    source: SearchSource;
    /** `artist` is Lidarr's, and it appears for `source: 'library'` only. */
    kind: 'movie' | 'series' | 'item' | 'release' | 'artist' | 'book';
    id: string;
    title: string;
    year?: number;
    ids: { tmdb?: number; tvdb?: number; imdb?: string; mbid?: string };
    /**
     * Ratings by source, on each source's native scale: same shape as
     * `MediaDetails.ratings`, which this is the not-yet-owned counterpart to.
     *
     * Nothing an *arr's lookup endpoint returns populates this: their search
     * payloads are shaped for *adding* a title, not describing one. It exists
     * for the IMDb dataset, which fills it for a hit carrying an imdb id.
     */
    ratings?: Record<string, number>;
    hasFile?: boolean;
    monitored?: boolean;
    indexer?: string;
    sizeBytes?: number;
    seeders?: number;
    publishDate?: string;
    /** What a poster card shows; stripped from every tool's answer (`core/display.ts`). */
    display?: Display;
};

export interface SearchCapable {
    /** Returns [] for a source this service cannot serve, rather than throwing. */
    search(query: string, source: SearchSource): Promise<SearchHit[]>;
}

export const hasSearch = (a: ServiceAdapter): a is ServiceAdapter & SearchCapable =>
    typeof (a as Partial<SearchCapable>).search === 'function';

// --- write capabilities ---

/**
 * What the *arrs hand back when told to do something: a queued command, not a
 * result. The search itself runs asynchronously, which is why `trigger_search`
 * reports "asked Radarr to search" rather than "found a release": claiming the
 * latter would be a confident lie about work that has not happened yet.
 */
/**
 * `detail` is for the write that is not one command but several, where some
 * of them failed: Plex scans a library by refreshing each section, and six
 * sections with one 404 is neither a success nor an error. The caller states
 * it rather than reporting whichever half it picked. Left unset by every
 * service whose command really is one command.
 */
export type CommandHandle = {
    service: string;
    /** Absent when the service gave none to follow: Plex, Jellyfin and Emby
     *  never do, and an *arr that answers without one has still queued the
     *  work. */
    commandId?: number;
    name: string;
    status?: string;
    detail?: string;
};

/**
 * `season` and `episodeIds` are mutually exclusive: the tool refuses both
 * rather than picking one, so this type never has to define a precedence.
 * Films have no seasons, so Radarr's `triggerSearch` never sees one.
 */
/**
 * A queued task as it stands now: the follow-up `trigger_search` and
 * `trigger_scan` never had. `status` is the service's own word: `queued`,
 * `started`, `completed`, `failed`, `aborted`.
 *
 * Only the tasks this server can start are reported; a service's own
 * per-minute housekeeping is not something anyone is following up.
 */
export type CommandStatus = {
    service: string;
    commandId: number;
    name: string;
    status: string;
    queuedAt?: string;
    startedAt?: string;
    endedAt?: string;
};

export interface CommandStatusCapable {
    /** Running or queued now, plus anything finished in the last few minutes. */
    listCommands(): Promise<CommandStatus[]>;
}

export const hasCommandStatus = (a: ServiceAdapter): a is ServiceAdapter & CommandStatusCapable =>
    typeof (a as Partial<CommandStatusCapable>).listCommands === 'function';

export type SearchTarget = {
    /** One season. Omit with `episodes` to target the whole series. */
    season?: number;
    /** Specific episodes, as integer strings. */
    episodes?: string[];
    /** Lidarr only: specific albums of the artist, as integer strings. Omit to
     *  search the whole artist. */
    albums?: string[];
};

export interface SearchTriggerCapable {
    /** Asks the service to look for releases for one item it already tracks,
     *  or a season or set of episodes of it when `target` narrows the scope. */
    triggerSearch(id: string, target?: SearchTarget): Promise<CommandHandle>;
}

export const hasSearchTrigger = (a: ServiceAdapter): a is ServiceAdapter & SearchTriggerCapable =>
    typeof (a as Partial<SearchTriggerCapable>).triggerSearch === 'function';

/**
 * Starting the library scan whose staleness `getScanState` reports.
 *
 * The two go together deliberately: `diagnose_media` names a stale scan as the usual
 * reason something downloaded is still not playable, and until 1.0 nothing
 * could act on that: its best answer ended "now go and do it yourself". Every
 * service whose scan state can be read can now also be asked to start one,
 * Plex included; Prowlarr is the odd one out, syncing indexers rather than
 * reading a library.
 */
export interface LibraryScanCapable {
    /** Queues a rescan and returns; it does not wait for the scan to finish. */
    startLibraryScan(): Promise<CommandHandle>;
}

export const hasLibraryScan = (a: ServiceAdapter): a is ServiceAdapter & LibraryScanCapable =>
    typeof (a as Partial<LibraryScanCapable>).startLibraryScan === 'function';

/** One Grimmory library, as `trigger_scan` needs it. */
export type BookLibrary = {
    id: string;
    /** The name as Grimmory holds it: raw, for matching only. Never print it. */
    name: string;
    /** The name fenced as untrusted, for anything a model reads. */
    label: string;
    /** A library with `watch` on is rescanned by Grimmory's own file watcher. */
    watch: boolean;
    /** The ids of its folders, which a Bookdrop import names one of. */
    pathIds: string[];
};

/** One file waiting in Grimmory's Bookdrop, for approving it (#532). */
export type BookdropFile = {
    id: string;
    /** The file name, fenced. */
    label: string;
    /** The metadata Grimmory read from the file itself, sent back as it is. Absent until Grimmory has read it. */
    original?: Record<string, unknown>;
    /** Fenced title, authors, publisher and series from `original`, for the preview. */
    shown: string[];
};

/**
 * Grimmory's rescans: one library, or the Bookdrop folder. Separate from
 * `LibraryScanCapable` because there is no single "scan everything" call: a
 * whole-instance rescan is one refresh per library.
 */
export interface BookLibraryScanCapable {
    listBookLibraries(): Promise<BookLibrary[]>;
    /** Queues a rescan of one library and returns. */
    refreshBookLibrary(id: string): Promise<void>;
    /** Asks Grimmory to look in the Bookdrop folder again. */
    rescanBookdrop(): Promise<void>;
    /** One pending Bookdrop file, or undefined when nothing by that id waits. */
    readBookdropFile(id: string): Promise<BookdropFile | undefined>;
    /** Imports one Bookdrop file into a library folder with the metadata given. Returns the new book's id when it can be told. */
    finalizeBookdropFile(f: { fileId: string; libraryId: string; pathId: string; metadata: Record<string, unknown>; title: string }): Promise<{ bookId?: string }>;
}

export const hasBookLibraryScan = (a: ServiceAdapter): a is ServiceAdapter & BookLibraryScanCapable =>
    typeof (a as Partial<BookLibraryScanCapable>).refreshBookLibrary === 'function';

/**
 * The per-item half of the same idea: reconcile one thing with what is on
 * disk, rather than the whole library. Separate from `LibraryScanCapable`
 * because a media server has the whole-library scan and neither of these.
 */
export interface LibraryMaintenanceCapable {
    /** Rescan one item's folder and re-read its metadata. */
    refreshItem(id: string): Promise<CommandHandle>;
    /** Rename that item's files to the service's own naming scheme. */
    renameItem(id: string): Promise<CommandHandle>;
}

export const hasLibraryMaintenance = (a: ServiceAdapter): a is ServiceAdapter & LibraryMaintenanceCapable =>
    typeof (a as Partial<LibraryMaintenanceCapable>).refreshItem === 'function';

/**
 * One file a finished download left behind, and what the service makes of it.
 *
 * `rejections` non-empty means the service will not take this file: it is
 * excluded from the import and named in the preview, rather than sent anyway.
 */
export type ImportCandidate = {
    /** Raw, because it is posted back. */
    path: string;
    /** Fenced, because it reaches model context. */
    display: string;
    sizeBytes?: number;
    /** What the service matched it to, when it matched anything. */
    matchedTitle?: string;
    /** The movie, series or artist id it matched. Absent means nothing to import into. */
    matchedId?: number;
    /** Sonarr only: the episodes this file was placed in. */
    episodeIds?: number[];
    /** Sonarr only: those episodes as `S01E02`, when the service named them. */
    episodeLabels?: string[];
    rejections: string[];
    /** Placed by a caller's mapping and re-judged by the service, not its own match. */
    mapped?: true;
};

/** What a person says one file in a download is. `path` is as the preview
 *  names it, or absolute. Radarr takes `movieId`, Lidarr `albumId`; Sonarr
 *  takes the rest. */
export type ImportMapping = {
    path: string;
    movieId?: number;
    seriesId?: number;
    season?: number;
    episodes?: number[];
    albumId?: number;
};

export interface ManualImportCapable {
    listImportCandidates(downloadId: string, mapping?: ImportMapping[]): Promise<ImportCandidate[]>;
    runManualImport(
        downloadId: string,
        mapping?: ImportMapping[],
        paths?: string[],
        expectedTargets?: readonly { path: string; matchedId: number }[]
    ): Promise<CommandHandle>;
}

export const hasManualImport = (a: ServiceAdapter): a is ServiceAdapter & ManualImportCapable =>
    typeof (a as Partial<ManualImportCapable>).runManualImport === 'function';

/** A finished download still in a download client's history, as
 *  `import_download`'s `postprocess` previews it. Every string is fenced. */
export type PostProcessTarget = {
    /** The client's own history id, which the rerun is addressed to. */
    historyId: string;
    /** When it was filed into history, so a confirmation cannot apply to a
     *  rerun or refile that happened after the preview. */
    historyTime?: number;
    title: string;
    /** The client's own status for it, e.g. `SUCCESS/UNPACK`. */
    status: string;
    /** The folder post-processing runs in, which has to still exist. Absent
     *  when the client does not say. */
    folder?: string;
    /** Where the finished download was moved afterwards, when that differs. */
    finalFolder?: string;
    /** The post-processing scripts enabled for this download; empty when none are. */
    scripts: string[];
};

/** Where a rerun stood once the client showed it had run: still in the
 *  queue, back in history with the status it finished on, or already gone
 *  from both. */
export type PostProcessOutcome =
    | { target: PostProcessTarget; state: 'running'; status: string }
    | { target: PostProcessTarget; state: 'finished'; event: HistoryEventType; status: string }
    /** It ran and is now in neither the queue nor history: an *arr
     *  usually imported it and removed it from the client's history. */
    | { target: PostProcessTarget; state: 'removed' };

/** Post-processing run again on a finished download: NZBGet's
 *  "post-process again". */
export interface PostProcessCapable {
    /** Refuses a download that is already being processed. */
    findPostProcessTarget(downloadId: string): Promise<PostProcessTarget>;
    /** Runs it on exactly the history item the preview showed, and refuses if
     *  the id now resolves to another. Resolves only once the client shows the
     *  rerun ran; a rerun it accepted and then refused, or showed no sign of
     *  running, is an error. */
    runPostProcess(downloadId: string, historyId: string): Promise<PostProcessOutcome>;
}

export const hasPostProcess = (a: ServiceAdapter): a is ServiceAdapter & PostProcessCapable =>
    typeof (a as Partial<PostProcessCapable>).runPostProcess === 'function';

/** What a retry will send, decided by the preview and bound into the token. */
export type RetryMethod = 'unlock' | 'retry' | 'postprocess' | 'retry-failed' | 'requeue';

/** The failed job as the preview saw it. It is resolved again on confirm, so
 *  a job that changed in between is refused instead of sent the wrong write;
 *  `downloadId` is carried because the *arrs know a job by it, not by the
 *  client's own id. */
export type RetryTarget = {
    id: string; // the client's id, as given
    title: string; // fenced
    where: 'queue' | 'history';
    status: string; // fenced, the client's own word
    reason?: string; // fenced failure message / stage summary
    downloadId?: string; // what an *arr knows it by (nzo_id, or NZBGet drone ?? NZBID)
    method: RetryMethod;
};

/** Where the job stood once the client showed it acted: the proof a client's
 *  `true` cannot give. `id` is separate from the target's because a SABnzbd
 *  retry re-queues the job under a new one. */
export type RetryOutcome = {
    target: RetryTarget;
    id: string; // the id from now on (SABnzbd `retry` gives a new one)
    state: 'downloading' | 'processing' | 'finished';
    status: string; // fenced
    event?: HistoryEventType; // when state is 'finished'
    /**
     * What holds a job in the queue besides its own pause (`QueueHold`): one
     * downloading, the client's paused queue or SABnzbd's wait for
     * post-processing, which ends by itself; an NZBGet one in post-processing,
     * a paused queue holding the repair files it asked for, paused
     * post-processing, or both.
     */
    heldBy?: QueueHold;
    /** Where post-processing has a job being processed, in words, when the client says (NZBGet: "queued for post-processing"). */
    stage?: string;
    /** A job in the queue that the client pauses itself, which needs its own resume. */
    pausedItself?: true;
};

/**
 * What to do for a job a client's paused queue holds. "If it stays paused"
 * covers SABnzbd's wait for post-processing, which ends by itself.
 */
export const RESUME_HELD_QUEUE = 'resume the queue with pause_downloads (`action: "resume"` without an `id`) if it stays paused.';

/** SABnzbd's switch that pauses its queue while it post-processes. */
export const SAB_WAIT_SWITCH = '"Pause Downloading During Post-Processing"';

/** SABnzbd's wait for post-processing, in the words every tool that names it uses (`sabWaiting`). */
export const sabWaits = (client: string): string => `${client} pauses its queue while it post-processes (${SAB_WAIT_SWITCH})`;

/** An hour Deluge's Scheduler marks Paused, in the words pause_downloads and diagnose_media use (`ClientHold`). */
export const schedulerHolds = (client: string): string =>
    `${client}'s Scheduler plugin pauses its whole session this hour, as its Schedule says, until the plugin next runs in an hour the Schedule marks Normal or Throttled, or this hour is changed there, or the plugin is turned off`;

/**
 * What holds an NZBGet download in post-processing, as pause_downloads and
 * retry_download word it: a paused queue holding the repair files it asked
 * for, which `resume` says how to end, and paused post-processing.
 */
export const NZBGET_POST_HOLDS = {
    queue: (client: string, resume: string): string => `${client}'s whole queue is paused, which holds the repair files it asked for: resume that ${resume}.`,
    postPaused: (client: string): string => `${client}'s post-processing is paused: resume that in ${client}.`
};

export interface RetryCapable {
    /** Refuses anything that did not fail. `hasPassword` only decides whether an encrypted queue job is a target. */
    findRetryTarget(id: string, opts: { hasPassword: boolean }): Promise<RetryTarget>;
    /** Sends `method` to `id` and watches until the client shows it acted. */
    runRetry(id: string, opts: { method: RetryMethod; password?: string }): Promise<RetryOutcome>;
}

export const hasRetry = (a: ServiceAdapter): a is ServiceAdapter & RetryCapable =>
    typeof (a as Partial<RetryCapable>).runRetry === 'function';

/** What one *arr recorded about a download id. A retry cannot see whether an
 *  *arr already gave up on the job and grabbed something else; this is how
 *  the preview warns of a second copy before it is fetched. */
export type DownloadTrace = {
    service: string; // the *arr's adapter id
    title: string; // fenced sourceTitle of the original grab
    failedAt?: string; // ISO, from its downloadFailed record
    replacement?: { title: string; grabbedAt: string; imported: boolean }; // newest later grab for the same media
};

export interface DownloadTraceCapable {
    /** `undefined` when this *arr never grabbed that download id. */
    traceDownload(downloadId: string): Promise<DownloadTrace | undefined>;
}

export const hasDownloadTrace = (a: ServiceAdapter): a is ServiceAdapter & DownloadTraceCapable =>
    typeof (a as Partial<DownloadTraceCapable>).traceDownload === 'function';

/** One file already in the library, and the episode a person says it really is.
 *  `path` is relative to the series folder, as Sonarr names it, or absolute. */
export type EpisodeReassignment = { path: string; season: number; episode: number };

export type EpisodeRemapPlan = {
    /** Only the files whose episode changes. `display` is fenced. */
    moves: { display: string; from: string; to: string }[];
    /** Episodes a moved file leaves behind that nothing in the list takes. */
    emptied: string[];
    /**
     * Whether the moved files form a true cycle: each wants the name another
     * one in the set holds, so no rename in it has a free destination and the
     * filenames need a second step the confirm token should not claim to cover.
     *
     * Predicted here rather than discovered afterwards, because it decides
     * what the preview can promise.
     */
    rotation: boolean;
    /** Some moved file wants a name another moving file holds, but the set is
     *  not a cycle: the ones with a free name rename first, and running rename
     *  again finishes the rest. */
    chain: boolean;
};

/**
 * What a remap did, once the rename that follows it has been tried.
 *
 * The rename is part of the remap rather than a separate call: it needs the
 * file ids Sonarr assigns during the remap, which are not the ids anything
 * held before it.
 */
export type EpisodeRemapOutcome = {
    remap: CommandHandle;
    /** Files whose name now matches the episode they were moved to. */
    renamed: number;
    /** Files left with their old name because the name they want is still on
     *  disk, held by another file in the same rotation. */
    blocked: { path: string; wants: string }[];
    /**
     * Files imported while the temporary naming format was live, and so named
     * by it. Only a rotation opens that window, and only the service's own
     * per-minute import can walk into it: reported rather than prevented,
     * because preventing it would mean waiting for a queue that is never
     * empty.
     */
    caughtInWindow?: string[];
};

/**
 * Rewrites which episode an already-imported file belongs to, for the mislabel
 * every automatic signal agrees with. Sonarr only: see `planArrEpisodeRemap`.
 */
export interface EpisodeRemapCapable {
    planEpisodeRemap(seriesId: string, reassignments: EpisodeReassignment[]): Promise<EpisodeRemapPlan>;
    runEpisodeRemap(seriesId: string, reassignments: EpisodeReassignment[]): Promise<EpisodeRemapOutcome>;
    /** Runs the remap through posting the final `RenameFiles` and returns a `wait` for it to settle. */
    startEpisodeRemap?(seriesId: string, reassignments: EpisodeReassignment[]): Promise<SentWrite<EpisodeRemapOutcome>>;
}

export const hasEpisodeRemap = (a: ServiceAdapter): a is ServiceAdapter & EpisodeRemapCapable =>
    typeof (a as Partial<EpisodeRemapCapable>).runEpisodeRemap === 'function';

/**
 * Both flags default to the *least* destructive reading at every layer: the
 * tool schema, the adapter signature and the service call, so a caller that
 * forgets one deletes less than they asked for rather than more.
 */
export type DeleteMediaOptions = {
    /** Delete the files from disk, not just the entry from the *arr's database. */
    deleteFiles: boolean;
    /** Also add an import exclusion, so it is never re-imported automatically. */
    addImportExclusion: boolean;
};

export interface MediaDeleteCapable {
    deleteMedia(id: string, opts: DeleteMediaOptions): Promise<void>;
}

export type BookDeletion = {
    /** Whether Grimmory reports the book as deleted. */
    deleted: boolean;
    /** The book is gone but Grimmory could not delete its files from disk. */
    filesLeft: boolean;
};

/** Deletes a book and, always, its files: Grimmory has no keep-files option. */
export interface BookDeleteCapable {
    deleteBook(id: string): Promise<BookDeletion>;
}

export const hasBookDelete = (a: ServiceAdapter): a is ServiceAdapter & BookDeleteCapable =>
    typeof (a as Partial<BookDeleteCapable>).deleteBook === 'function';

export const hasMediaDelete = (a: ServiceAdapter): a is ServiceAdapter & MediaDeleteCapable =>
    typeof (a as Partial<MediaDeleteCapable>).deleteMedia === 'function';

/**
 * Monitoring is `safe` tier, not `destructive`: nothing is lost and the service
 * itself can undo it (`permissions.ts:9-10` names this exact case).
 *
 * `season` and `episodeIds` are mutually exclusive: the tool refuses both
 * rather than picking one, so this type never has to define a precedence.
 */
export type MonitoringTarget = {
    monitored: boolean;
    /** One season. Omit with `episodeIds` to target the whole series. */
    season?: number;
    /** Specific episodes, as integer strings. */
    episodeIds?: string[];
};

export interface MonitoringCapable {
    setMonitoring(id: string, opts: MonitoringTarget): Promise<void>;
}

export const hasMonitoring = (a: ServiceAdapter): a is ServiceAdapter & MonitoringCapable =>
    typeof (a as Partial<MonitoringCapable>).setMonitoring === 'function';

/**
 * What one item currently reports for its own monitoring, read back so a
 * monitoring write previews against what the service holds instead of issuing a
 * PUT into the dark, and so a bad id fails here rather than as a silent success.
 *
 * Sonarr and Whisparr already answer this through `MediaDetailsCapable`. Lidarr
 * albums cannot: `get_media_details` walks the film and series chain and
 * refuses an album on purpose, so an album needs a narrower read that returns
 * the two facts `set_monitoring` actually consumes and nothing else.
 */
export type MonitorState = { label: string; monitored: boolean; artistId?: number };

export interface MonitorStateCapable {
    getMonitorState(id: string): Promise<MonitorState>;
    /**
     * Refuses a season or an episode list on an item this service monitors
     * whole.
     *
     * Two callers need the same rule. `set_monitoring` calls it during `plan`,
     * before a confirmation token is issued, so a caller never approves a write
     * that can only fail. `setMonitoring` calls it again, so a direct caller
     * meets the rule too. The message lives in the adapter that owns it.
     */
    refusePartialSelection(selection: {
        readonly season?: number | undefined;
        readonly episodeIds?: readonly string[] | undefined;
    }): void;
}

export const hasMonitorState = (a: ServiceAdapter): a is ServiceAdapter & MonitorStateCapable =>
    typeof (a as Partial<MonitorStateCapable>).getMonitorState === 'function' &&
    // Both members, as `hasArtistMonitor` does: the tool calls the guard, not
    // just the read, and a double that claims only the read would otherwise
    // reach a `TypeError` at plan time instead of a clean "cannot describe its
    // own items" refusal.
    typeof (a as Partial<MonitorStateCapable>).refusePartialSelection === 'function';

/** Lidarr's `NewItemMonitorTypes`. `none` is the only value that does not grow
 *  the wanted list on its own as Lidarr discovers new albums. */
export type ArtistMonitorNewItems = 'all' | 'none' | 'new';

/**
 * An artist's standing monitoring policy: the half of Lidarr's monitoring that
 * decides the *future* rather than the present.
 *
 * `monitored` is each artist's own flag. It does not stand in for the albums
 * under it: a live library held an artist reading `monitored: false` with an
 * album beneath it still `monitored: true`. `monitorNewItems` is the rule Lidarr
 * applies to albums it discovers later, so a library is not stable while any
 * artist carries anything other than `none`: unmonitoring albums under such an
 * artist is a treadmill.
 */
export type ArtistMonitorPolicy = {
    artistId: string;
    artistName: string;
    monitored: boolean;
    /** `unknown` when Lidarr reported a value outside its own enum, or none at
     *  all. Reported rather than defaulted to `none`: a policy that cannot be
     *  read is not a policy that is off. */
    monitorNewItems: ArtistMonitorNewItems | 'unknown';
};

export interface ArtistMonitorCapable {
    listArtistMonitorPolicies(): Promise<ArtistMonitorPolicy[]>;
    setArtistMonitorPolicy(
        artistIds: string[],
        policy: { monitored?: boolean; monitorNewItems?: ArtistMonitorNewItems }
    ): Promise<void>;
}

export const hasArtistMonitor = (a: ServiceAdapter): a is ServiceAdapter & ArtistMonitorCapable =>
    typeof (a as Partial<ArtistMonitorCapable>).listArtistMonitorPolicies === 'function' &&
    typeof (a as Partial<ArtistMonitorCapable>).setArtistMonitorPolicy === 'function';

/** One file on disk. `sizeBytes` is omitted when Sonarr did not report one:
 *  a preview saying "0 bytes" would read as "nothing to lose". */
export type EpisodeFile = {
    id: number;
    season: number;
    sizeBytes?: number;
    quality?: string;
    customFormats?: string[];
    customFormatScore?: number;
};

export interface EpisodeFileCapable {
    listEpisodeFiles(seriesId: string): Promise<EpisodeFile[]>;
    deleteEpisodeFiles(fileIds: number[]): Promise<void>;
}

export const hasEpisodeFiles = (a: ServiceAdapter): a is ServiceAdapter & EpisodeFileCapable =>
    typeof (a as Partial<EpisodeFileCapable>).listEpisodeFiles === 'function';

export type RemoveQueueOptions = {
    /** Also tell the download client to drop it, and delete its files. */
    removeFromClient: boolean;
    /**
     * Blocklist the release so the *arr will not grab it again. Meaningless on
     * SABnzbd and Transmission, which have no blocklist of their own: the
     * adapters there ignore it, and `remove_queue_item` says so in the preview
     * rather than silently accepting a flag that does nothing.
     */
    blocklist: boolean;
};

export interface QueueRemoveCapable {
    removeQueueItem(id: string, opts: RemoveQueueOptions): Promise<void>;
    /** True when this service can actually honour `blocklist`. */
    readonly supportsBlocklist: boolean;
    /** Radarr, Sonarr, Whisparr and Lidarr, the four that set `supportsBlocklist`: whether the service has the
     *  `grabbed` record for this download id that blocklisting a download goes through. */
    grabRecorded?(downloadId: string): Promise<boolean>;
    /** Shelfmark's: it can only stop what is queued or running, so a failed row has nothing to
     *  remove and `removeFromClient: false` cannot be honoured. `remove_queue_item` refuses both. */
    readonly cancelOnly?: boolean;
    /** Removing deletes the file itself, so `removeFromClient: false` cannot be honoured. Grimmory's Bookdrop. */
    readonly discardsFile?: boolean;
}

export const hasQueueRemove = (a: ServiceAdapter): a is ServiceAdapter & QueueRemoveCapable =>
    typeof (a as Partial<QueueRemoveCapable>).removeQueueItem === 'function';

/**
 * What a client reports about its own paused state, and what that state is
 * *of*, "the SABnzbd queue", "2 torrents", so a preview can say it. `heldBy`,
 * on a one-item read from SABnzbd, NZBGet or Deluge, is what else holds that
 * item, so resuming the item alone does not start it, and is left out for a
 * Deluge torrent in error at its stop ratio, which resuming that would not
 * start either; on SABnzbd's whole queue, the wait for post-processing it
 * shows, with `paused` true only where a pause by hand shows beside it.
 * `postProcessing`, on a one-item read from NZBGet, is a download in
 * post-processing, whose repair files NZBGet pauses and unpauses itself: where
 * it is, in words, and whether NZBGet's post-processing is paused; `heldBy` is
 * then a paused queue holding repair files a repair asked for.
 *
 * A field a client adds for its own quirks follows one rule: a flag, or one of
 * a few fixed values, where the tool can word the sentence for every client
 * (`endsOnRestart`, `scheduler` and `heldBy` here, `scheduled` and
 * `sessionChange` on `SpeedLimit`), and a string where the client knows
 * something the tool should not (`resumeNoop` and `resumeNote`, written by the
 * adapter: a torrent's stop ratio, its error, a move under way).
 */
export type PauseState = {
    paused: boolean;
    scope: string;
    heldBy?: Extract<ClientHold, 'queue' | 'postProcessing' | 'scheduler'>;
    postProcessing?: { stage: string; paused: boolean };
    /**
     * qBittorrent's and Transmission's whole-client read. Neither has a
     * client-wide pause, so a pause stops the running torrents and marks them
     * with `PAUSE_MARK`, and resume starts the marked ones only; `paused` is
     * "some are marked". Deluge has one, its session pause, and leaves this
     * unset. `mark` names the marker in the client's own word. The ids are
     * what a pause or resume acts on, so a confirm token can bind to them.
     */
    torrents?: { running: number; stopped: number; marked: number; mark: string; runningIds: string[]; markedIds: string[] };
    /** Whole-client: the client's daemon does not save its pause, so a restart of the daemon ends the pause. Deluge's session pause. */
    endsOnRestart?: true;
    /** One item: why resuming it does nothing, worded to follow "<scope> on <client>". Deluge's. */
    resumeNoop?: string;
    /**
     * A sentence on what a resume restarts or leaves as it was, in place of the
     * bandwidth line; the line then opens "Resumes", naming the call. Deluge's:
     * for the session, the torrents paused on their own; for one torrent, an
     * error a resume may not clear, or a move that hides what holds it.
     */
    resumeNote?: string;
    /**
     * Whole client: the client's own timetable is on, and for this hour it
     * stops the client or runs it, which it puts back whenever it runs in an
     * hour marked the same. Deluge's, from its Scheduler plugin.
     */
    scheduler?: 'stop' | 'run';
};

/** The qBittorrent tag or Transmission label a whole-client pause leaves on what
 *  it stopped. It lives in the client, so it survives an arr-mcp restart. */
export const PAUSE_MARK = 'arr-mcp-paused';

/**
 * Stopping and restarting a download client.
 *
 * Only the download clients have it; the *arrs do not. Pausing SABnzbd does
 * not stop Radarr grabbing; it stops the grabs being *downloaded*, and
 * `pause_downloads` says so rather than letting "paused" read as "nothing is
 * happening".
 */
export interface PauseCapable {
    /** `id` narrows to one queue item; omitted means the whole client. */
    readPauseState(id?: string): Promise<PauseState>;
    /** `only`, on a torrent client's whole-client call, is the `runningIds` or
     *  `markedIds` the preview read: it acts on those and nothing that started
     *  or was marked since. Ignored by a client with a real pause. A sentence
     *  comes back when the change landed but clearing the mark after a resume
     *  did not: the torrents run, and the result says so rather than failing. */
    setPaused(paused: boolean, id?: string, only?: readonly string[]): Promise<string | void>;
}

export const hasPause = (a: ServiceAdapter): a is ServiceAdapter & PauseCapable =>
    typeof (a as Partial<PauseCapable>).setPaused === 'function';

/**
 * The download cap, always **KiB/s (1024 bytes) at this boundary** whatever
 * the client speaks on the wire: SABnzbd wants a `K`-suffixed string (a bare
 * number there is a *percentage*), Transmission counts in its own
 * `speed-bytes` (1000 by default), qBittorrent wants bytes/s. Converting inside
 * each adapter is what stops one wrong unit throttling a stack to nothing.
 *
 * An absent `kbps` means no cap is set: not a cap of zero, which on these
 * clients means "unlimited" anyway and would read as "stopped".
 *
 * `alternative` says the cap is Transmission's alternative ("turtle") speed,
 * which overrides the normal limit for as long as it is on, and `scheduled`
 * that it is the limit of an hour Deluge's Scheduler marks Throttled, in force
 * through every such hour. `sessionChange` says a new limit also resumes the
 * client's paused session, or pauses its running one: Deluge's Scheduler
 * applies a Normal or Paused hour again whenever the limit changes. All three
 * follow the rule in `PauseState`'s doc.
 */
export type SpeedLimit = { service: string; kbps?: number; alternative?: true; scheduled?: true; sessionChange?: 'resume' | 'pause' };

export interface SpeedLimitCapable {
    readSpeedLimit(): Promise<SpeedLimit>;
    /** `undefined` removes the cap. */
    setSpeedLimit(kbps: number | undefined): Promise<void>;
}

export const hasSpeedLimit = (a: ServiceAdapter): a is ServiceAdapter & SpeedLimitCapable =>
    typeof (a as Partial<SpeedLimitCapable>).setSpeedLimit === 'function';

/**
 * Adding a torrent straight to the client, bypassing the *arrs: the one
 * place a caller-supplied URI causes a download, which is why the tool
 * validates the scheme before anything reaches the client.
 *
 * `duplicate` is not a failure: a torrent the client already has is the state
 * the caller asked for.
 */
export type MagnetAdded = { id?: string; title?: string; duplicate: boolean };

export interface MagnetAddCapable {
    addMagnet(uri: string): Promise<MagnetAdded>;
}

/** How many files of one torrent `get_queue` lists. A season pack fits; a 5,000-file archive would not. */
export const TORRENT_FILES_SHOWN = 200;

type TorrentFileRow = { name: string; sizeBytes: number; progress: number };

/** Hostname only. A tracker's URL holds the passkey and its message can echo it, so neither is ever read into this. */
export type TorrentTrackerRow = { host: string; status: string };

/** What qBittorrent knows about one torrent, for `get_queue` and the torrent write previews. */
export type TorrentDetails = {
    id: string;
    /** Fenced. */
    title: string;
    status: string;
    /** qBittorrent's raw state, which the location and recheck rules read. */
    state: string;
    savePath?: string;
    /** The incomplete-downloads folder this torrent is set to use. */
    downloadPath?: string;
    /** Where its files are right now. */
    contentPath?: string;
    hasMetadata: boolean;
    /** Whether it has ever finished: a finished torrent whose data went missing reads as having everything left. */
    finishedOnce: boolean;
    /** Its own share limits, before any category or client default applies. */
    share: TorrentShareRule;
    /** `null` when the torrent has no metadata yet, so nobody can say. */
    private: boolean | null;
    ratio?: number;
    seedingSeconds?: number;
    category: string;
    autoManaged: boolean;
    /** Bytes of wanted data still missing. */
    remainingBytes?: number;
    /** Bytes of this torrent's data on disk, as far as qBittorrent knows. */
    completedBytes?: number;
    sizeBytes?: number;
    progress?: number;
    /** Raw names, for matching a rename. `files` on a queue row carries them fenced. */
    fileNames: string[];
    files: TorrentFileRow[];
    trackers: TorrentTrackerRow[];
    /** SHA-256 of the full tracker URLs, for a confirm token to bind. Never the URLs, which can carry a passkey.
     *  `null` unless the answer was a list whose every row is a DHT, PeX or LSD pseudo-tracker or a tracker URL:
     *  `trackers` leaves out a row it cannot read, so only this says whether that list is the whole of it. */
    trackerDigest: string | null;
};

/** Share limits as qBittorrent stores them: -2 and `Default` inherit, -1 means no limit. */
export type TorrentShareRule = { action: string; mode: string; ratio: number; seedingMinutes: number; inactiveMinutes: number };

/** A qBittorrent category, as the torrent tools need to reason about it. */
export type TorrentCategory = {
    /** As configured: may be empty or relative. */
    savePath: string;
    /** Its incomplete-downloads folder: a path, `false` for none, or `null` to inherit. */
    downloadPath: string | false | null;
    share: TorrentShareRule;
};

/** What a category inherits from once its parents run out. */
export type TorrentClientDefaults = { incompleteEnabled: boolean; incompletePath: string; addsStopped: boolean; /** `MetadataReceived` or `FilesChecked` when a new torrent stops at that point. */ stopCondition: string; share: TorrentShareRule };

/** What a torrent is added from. The source reaches only the adapter's request and is never echoed. */
export type TorrentSource = { kind: 'url'; url: string } | { kind: 'file'; bytes: Buffer; filename: string };

export type TorrentAdded = { accepted: true; pending: boolean };

/** One row of `recheck_torrents`' watch. */
export type TorrentCheckState = { id: string; /** Fenced. */ title: string; state: string; checking: boolean; complete: boolean; stopped: boolean; hasMetadata: boolean; /** The incomplete-downloads folder it is set to use. */ downloadPath?: string; savePath?: string; /** Where its files are right now. */ contentPath?: string; category: string; private: boolean | null; share: TorrentShareRule };

export interface TorrentManageCapable {
    /** Roots a location may sit under, from `allowed_paths`. */
    readonly allowedPaths: readonly string[];
    /** From `protect_private_torrents` and `protect_all_torrents`. */
    readonly deleteProtection: { readonly private: boolean; readonly all: boolean };
    getTorrentDetails(id: string): Promise<TorrentDetails>;
    torrentCheckStates(ids: readonly string[]): Promise<TorrentCheckState[]>;
    /** A torrent's trackers alone, as `getTorrentDetails` reports them. */
    torrentTrackers(id: string): Promise<Pick<TorrentDetails, 'trackers' | 'trackerDigest'>>;
    /** The file paths of one torrent, relative to where it is stored. */
    torrentFileNames(id: string): Promise<string[]>;
    recheckTorrents(ids: readonly string[]): Promise<void>;
    /**
     * `stillWanted` is asked once more before replaying after auth recovery
     * (403 and a fresh login) and before a qBittorrent older than 5 is sent
     * the older verb, since neither started anything. Answers false when that
     * stood the start down.
     */
    startTorrents(ids: readonly string[], stillWanted?: () => boolean): Promise<boolean>;
    /** Stops torrents directly without tagging them, for undoing a start overtaken in flight. */
    stopTorrents(ids: readonly string[]): Promise<void>;
    torrentCategories(): Promise<Map<string, TorrentCategory>>;
    torrentClientDefaults(): Promise<TorrentClientDefaults>;
    defaultSavePath(): Promise<string>;
    /** Whether a category change relocates an automatically managed torrent. */
    categoryChangeRelocates(): Promise<boolean>;
    hasTorrent(hash: string): Promise<boolean>;
    addTorrent(source: TorrentSource, opts: { category?: string; savePath: string }): Promise<TorrentAdded>;
    setTorrentLocation(id: string, location: string): Promise<void>;
    renameTorrentFile(id: string, oldPath: string, newPath: string): Promise<void>;
    setTorrentCategory(id: string, category: string): Promise<void>;
    reannounceTorrent(id: string): Promise<void>;
}

export const hasTorrentManage = (a: ServiceAdapter): a is ServiceAdapter & TorrentManageCapable =>
    typeof (a as Partial<TorrentManageCapable>).getTorrentDetails === 'function';

/** One download client an *arr sends to, with only the fields a category warning needs. */
export type ArrDownloadClient = { name: string; implementation: string; enabled: boolean; categories: string[] };

interface DownloadClientListCapable {
    getDownloadClients(): Promise<ArrDownloadClient[]>;
}

export const hasDownloadClientList = (a: ServiceAdapter): a is ServiceAdapter & DownloadClientListCapable =>
    typeof (a as Partial<DownloadClientListCapable>).getDownloadClients === 'function';

/** What an NZB is added from. The source reaches only the adapter's request and is never echoed. */
export type NzbSource = { kind: 'url'; url: string } | { kind: 'file'; bytes: Buffer; filename: string };

/** SABnzbd's own keywords, and the only settings `update_client_settings` can reach. */
export type SabClientSettings = {
    fail_hopeless_jobs: boolean | null;
    pre_check: boolean | null;
    unwanted_extensions: string[] | null;
    action_on_unwanted_extensions: 'off' | 'pause' | 'abort' | null;
    cleanup_list: string[] | null;
    history_retention_option: string | null;
    history_retention_number: number | null;
};

/** Read beside the settings because it decides what `unwanted_extensions` means. Never written. */
export type SabClientSettingsRead = SabClientSettings & { unwanted_extensions_mode: 'blacklist' | 'whitelist' | null };

export type SabSettingChange = { [K in keyof SabClientSettings]?: NonNullable<SabClientSettings[K]> };

/** Aggregated article counters summed from SABnzbd's per-day YYYY-MM-DD maps. */
export type SabArticleWindowStats = {
    total: number;
    last_30_days: number;
    last_7_days: number;
};

/** Compact per-server usage from `mode=server_stats` (never raw per-day maps). */
export type SabServerStats = {
    total: number | null;
    month: number | null;
    week: number | null;
    day: number | null;
    articles_tried?: SabArticleWindowStats;
    articles_success?: SabArticleWindowStats;
    articles_failed?: SabArticleWindowStats;
};

/** Allowlisted non-secret server configuration from `mode=get_config&section=servers`, joined with compact stats. */
export type SabServerConfig = {
    name: string;
    displayname: string | null;
    host: string | null;
    port: number | null;
    ssl: boolean | null;
    enable: boolean | null;
    priority: number | null;
    connections: number | null;
    optional: boolean | null;
    retention: number | null;
    expire_date: string | null;
    quota: string | null;
    stats?: SabServerStats;
};

export type SabClientServersResult = {
    servers: SabServerConfig[];
    statsUnavailable?: true;
};

export interface NzbAddCapable {
    nzbCategories(): Promise<string[]>;
    addNzb(source: NzbSource, opts: { category?: string }): Promise<{ ids: string[] }>;
    getClientSettings(): Promise<SabClientSettingsRead>;
    getClientServers(): Promise<SabClientServersResult>;
    updateClientSettings(changes: SabSettingChange): Promise<void>;
}

export const hasNzbAdd = (a: ServiceAdapter): a is ServiceAdapter & NzbAddCapable =>
    typeof (a as Partial<NzbAddCapable>).addNzb === 'function';

export const hasMagnetAdd = (a: ServiceAdapter): a is ServiceAdapter & MagnetAddCapable =>
    typeof (a as Partial<MagnetAddCapable>).addMagnet === 'function';

/**
 * `name` raw and `display` fenced, for the same reason `RootFolder` splits its
 * path, and discovered the same way, by a match that could never succeed.
 * `add_media` matches a requested profile against `name`; comparing against
 * the fenced form meant an exact-name match was structurally impossible, so
 * every name request fell through to substring matching, which is ambiguous
 * exactly where precision matters most.
 */
export type QualityProfile = { id: number; name: string; display: string };

/**
 * Two forms of the same string, deliberately.
 *
 * `path` is exactly what the service reported and is what gets posted back:
 * a fenced string is not a directory, and sending one would create a library
 * folder literally named `<<untrusted:radarr.path>>/movies<</>>`.
 * `display` is the fenced form for prose that reaches model context. Keeping
 * both is what stops anyone having to un-fence a value, which `fenceText` is
 * deliberately not reversible for.
 */
export type RootFolder = {
    path: string;
    display: string;
    freeSpaceBytes?: number;
    /**
     * Folder names inside this root that the service maps to no item, fenced:
     * these are read, never posted back, so unlike `path` there is no raw half.
     *
     * A fact rather than a verdict. It can be a mapping the service lost, a
     * folder someone dropped in by hand, or a delete that kept the files, and
     * nothing in the response separates those. Absent rather than empty when
     * the root is fully mapped, so "nothing unmapped" and "the service did not
     * say" stay distinguishable.
     */
    unmappedFolders?: string[];
    /** Lidarr only: the metadata profile this root folder names as its
     *  default, which `add_media` uses when none is named. */
    defaultMetadataProfileId?: number;
};

/** What an external id resolves to, and whether the service already has it. */
export type AddCandidate = {
    title: string;
    year?: number;
    /** The service's own id when it is already in the library. Radarr and
     *  Sonarr both report `id: 0` on a lookup for something not yet added,
     *  which is how "already there" is told apart from "new". */
    existingId?: number;
    /** Every id the lookup reported; a `0` ("none") is left out. */
    ids: { tmdb?: number; tvdb?: number };
};

/** Raw `label` for matching, fenced `display` for prose: the same split
 *  `QualityProfile` makes, for the same reason. */
export type Tag = { id: number; label: string; display: string };

/** Per-category reference counts from `GET /tag/detail` across Radarr, Sonarr and Lidarr. */
export type TagUsage = {
    movies: number;
    series: number;
    artists: number;
    indexers: number;
    notifications: number;
    delayProfiles: number;
    importLists: number;
    releaseProfiles: number;
    excludedReleaseProfiles: number;
    downloadClients: number;
    autoTags: number;
    other: number;
    total: number;
};

/** One tag with its reference counts from `GET /tag/detail`. */
export type TagDetail = Tag & { usage: TagUsage };

/**
 * Tag lifecycle operations (`POST /tag`, `PUT /tag/{id}`, `DELETE /tag/{id}`,
 * `GET /tag/detail`) shared by Radarr, Sonarr and Lidarr (`arrTags.ts`).
 */
export interface TagManageCapable {
    listTags(): Promise<Tag[]>;
    listTagDetails(): Promise<TagDetail[]>;
    createTag(label: string): Promise<Tag>;
    renameTag(id: number, label: string): Promise<Tag>;
    deleteTag(id: number): Promise<void>;
}

export const hasTagManagement = (a: ServiceAdapter): a is ServiceAdapter & TagManageCapable =>
    typeof (a as Partial<TagManageCapable>).listTags === 'function' &&
    typeof (a as Partial<TagManageCapable>).createTag === 'function' &&
    typeof (a as Partial<TagManageCapable>).renameTag === 'function' &&
    typeof (a as Partial<TagManageCapable>).deleteTag === 'function' &&
    typeof (a as Partial<TagManageCapable>).listTagDetails === 'function';

export type AddMediaOptions = {
    externalId: string;
    qualityProfileId: number;
    rootFolderPath: string;
    monitored: boolean;
    searchNow: boolean;
    /** Sonarr's `MonitorTypes`, which seasons to monitor on add, or
     *  Lidarr's, which albums. The service computes the flags itself, which
     *  is why this is passed through rather than turned into a list here. */
    monitor?: string;
    /** Radarr's `MovieStatusType` threshold. Defaults to `released`. */
    minimumAvailability?: string;
    /** Sonarr's `SeriesTypes`: the numbering scheme. */
    seriesType?: string;
    tagIds?: number[];
    /** Lidarr only, and required there: its second profile, which decides
     *  which album types and release statuses an artist gets at all. */
    metadataProfileId?: number;
    /** Lidarr's standing rule for albums it discovers later, or Sonarr's for
     *  seasons (`all` or `none`). */
    monitorNewItems?: ArtistMonitorNewItems;
    /** An existing folder under `rootFolderPath` to adopt instead of creating one (#535). Not on Lidarr. */
    path?: string;
};

export interface MediaAddCapable {
    listQualityProfiles(): Promise<QualityProfile[]>;
    listRootFolders(): Promise<RootFolder[]>;
    /** The tags the instance already has. Nothing here ever creates one: an
     *  unknown label is a refusal listing these. */
    listTags(): Promise<Tag[]>;
    /** Resolves the external id: TMDB for Radarr, TVDB for Sonarr, the
     *  MusicBrainz artist id for Lidarr. */
    lookupForAdd(externalId: string): Promise<AddCandidate>;
    addMedia(opts: AddMediaOptions): Promise<{ id: number; title: string }>;
}

export const hasMediaAdd = (a: ServiceAdapter): a is ServiceAdapter & MediaAddCapable =>
    typeof (a as Partial<MediaAddCapable>).addMedia === 'function';

/** One import list exclusion, by the *arr's own row id (`arrExclusions.ts`). */
export type ImportExclusion = { id: number };

/**
 * Radarr, Sonarr and Lidarr: titles their own import lists will not add again.
 * Keyed on the same external id `lookupForAdd` takes.
 */
export interface ImportExclusionCapable {
    findImportExclusion(externalId: string): Promise<ImportExclusion | undefined>;
    addImportExclusion(externalId: string, label: { title: string; year?: number }): Promise<void>;
    removeImportExclusion(exclusionId: number): Promise<void>;
}

export const hasImportExclusions = (a: ServiceAdapter): a is ServiceAdapter & ImportExclusionCapable & MediaAddCapable =>
    typeof (a as Partial<ImportExclusionCapable>).findImportExclusion === 'function' && hasMediaAdd(a);

/**
 * Lidarr's second profile type, beside the quality profile: it decides which
 * album types and release statuses an artist gets at all. The same shape as a
 * quality profile, so `chooseOne` resolves a name or id against it the same way.
 */
export interface MetadataProfileCapable {
    listMetadataProfiles(): Promise<QualityProfile[]>;
}

export const hasMetadataProfiles = (a: ServiceAdapter): a is ServiceAdapter & MetadataProfileCapable =>
    typeof (a as Partial<MetadataProfileCapable>).listMetadataProfiles === 'function';

/**
 * Changing something already in the library. Every field is optional and
 * **absent means leave it alone**: Radarr and Sonarr both replace the whole
 * resource on PUT, so the adapter merges into what the service currently
 * holds rather than posting these values on their own. Lidarr's Artist Editor
 * sets only the fields it is sent, so its adapter sends just these.
 */
export type MediaUpdateOptions = {
    qualityProfileId?: number;
    rootFolderPath?: string;
    monitored?: boolean;
    minimumAvailability?: string;
    seriesType?: string;
    tagIds?: number[];
    /** Lidarr only: its second profile, beside the quality profile. */
    metadataProfileId?: number;
    /** Sonarr only: whether seasons it finds later are monitored (`all` or
     *  `none`). Lidarr's rule goes through `ArtistMonitorCapable`. */
    monitorNewItems?: ArtistMonitorNewItems;
    /** Whether the service moves the files to the new root folder. Read only
     *  when `rootFolderPath` is set. */
    moveFiles: boolean;
};

/** What the service holds right now: the preview's "from" half, and what
 *  makes a no-op detectable before anything is written. */
export type MediaUpdateState = {
    title: string;
    year?: number;
    monitored: boolean;
    qualityProfileId?: number;
    path?: string;
    tagIds: number[];
    minimumAvailability?: string;
    seriesType?: string;
    /** Lidarr only. */
    metadataProfileId?: number;
    /** Lidarr: the artist's rule for albums a refresh adds. Sonarr 4: the
     *  series' rule for seasons a refresh adds. */
    monitorNewItems?: ArtistMonitorNewItems;
};

export interface MediaUpdateCapable {
    readForUpdate(id: string): Promise<MediaUpdateState>;
    updateMedia(id: string, opts: MediaUpdateOptions): Promise<MediaUpdateState>;
}

export const hasMediaUpdate = (a: ServiceAdapter): a is ServiceAdapter & MediaUpdateCapable =>
    typeof (a as Partial<MediaUpdateCapable>).updateMedia === 'function';

/**
 * The reversible verdicts on a request. Deliberately not including "delete":
 * approving, declining and retrying move a request between states it can be
 * moved back out of, and deleting destroys the record. That difference is a
 * permission tier, so it is also a different capability method and a different
 * tool. `retry` is Seerr's own route for a failed request: it sets it approved
 * and sends it to Radarr or Sonarr again, and answers 409 for any other status.
 */
export type RequestVerdict = 'approve' | 'decline' | 'retry';

export interface RequestManageCapable {
    /** Returns the request as it stands afterwards, so the caller can report
     *  what it became rather than what it asked for. */
    respondToRequest(id: string, verdict: RequestVerdict): Promise<MediaRequest>;
    deleteRequest(id: string): Promise<void>;
    /**
     * A human title for a request.
     *
     * Seerr's `/api/v1/request` payload carries **no title at all**: ids and
     * service metadata only, confirmed against a live 3.4.1. So a preview built
     * from the request alone says "request 19", which nobody can meaningfully
     * approve.
     *
     * Resolves undefined rather than throwing: a failed title lookup must not
     * block someone deleting a request. `strict` throws instead, for creating
     * one, where a failed lookup almost always means the id is wrong.
     */
    describeRequestMedia(
        request: MediaRequest,
        opts?: { strict?: boolean }
    ): Promise<{ title: string; year?: number } | undefined>;
}

export const hasRequestManage = (a: ServiceAdapter): a is ServiceAdapter & RequestManageCapable =>
    typeof (a as Partial<RequestManageCapable>).respondToRequest === 'function';

/**
 * `seasons` is `'all'` rather than omitted for a whole series, because a live
 * Seerr answers HTTP 500 for a tv request carrying no `seasons` at all: the
 * absent case is not "every season", it is a malformed request.
 *
 * Separate from `RequestManageCapable` for the same reason approving and
 * deleting are separate: creating a request is a different permission question
 * from ruling on one, and it is the only one that spends somebody's quota.
 */
export type CreateRequestOptions = {
    mediaType: 'movie' | 'tv';
    /** TMDB id. Seerr resolves the TVDB id itself, confirmed live. */
    mediaId: number;
    seasons?: number[] | 'all';
    /** Whose quota and approval trail this lands in. */
    userId?: number;
};

export interface RequestCreateCapable {
    /** Returns the request as created, so the caller reports what exists rather
     *  than what it asked for. */
    createRequest(opts: CreateRequestOptions): Promise<MediaRequest>;
}

export const hasRequestCreate = (a: ServiceAdapter): a is ServiceAdapter & RequestCreateCapable =>
    typeof (a as Partial<RequestCreateCapable>).createRequest === 'function';

/**
 * A whole-library read, shaped for the identity resolver rather than for a
 * tool. The resolver joins three of these into one index; nothing else consumes it.
 */
export interface LibraryCapable {
    listLibrary(): Promise<IndexInput[]>;
}

export const hasLibrary = (a: ServiceAdapter): a is ServiceAdapter & LibraryCapable =>
    typeof (a as Partial<LibraryCapable>).listLibrary === 'function';

/** One book `get_metadata_issues` flags. `title` is fenced; `id` is what `fix_metadata` takes after `grimmory:`. */
export type BookMetadataIssue = {
    id: string;
    /** fenced */
    title: string;
    /** Grimmory's own 0-100 score of how well the metadata matches; absent on some books. */
    matchScore?: number;
    /** An ISBN or a catalogue id is on the book. */
    hasIdentifier: boolean;
    /** Why the book is listed: "low match score (N)", with " and no ISBN or catalogue id" when it has neither. */
    reason: string;
    /** Every metadata field is locked, so no refresh changes anything. Known only where the list row says so. */
    allLocked: boolean;
};

/**
 * A book library's metadata sweep. The adapter decides what is worth reading
 * per book; `threshold` is the match score below which a book is listed.
 * `scanned` is every book looked at, listed or not.
 */
export interface BookMetadataIssueCapable {
    listBookMetadataIssues(threshold: number): Promise<{ issues: BookMetadataIssue[]; scanned: number; skipped?: number }>;
}

export const hasBookMetadataIssues = (a: ServiceAdapter): a is ServiceAdapter & BookMetadataIssueCapable =>
    typeof (a as Partial<BookMetadataIssueCapable>).listBookMetadataIssues === 'function';

/** The metadata of a book that `fix_metadata` and `update_book` read, compare and write. Values are raw, never fenced. */
export type BookFields = {
    title?: string;
    subtitle?: string;
    authors?: string[];
    publisher?: string;
    publishedDate?: string;
    seriesName?: string;
    seriesNumber?: number;
    isbn13?: string;
    isbn10?: string;
    asin?: string;
    language?: string;
    pageCount?: number;
    categories?: string[];
    goodreadsId?: string;
    googleId?: string;
    hardcoverId?: string;
    openlibraryId?: string;
};
export type BookField = keyof BookFields;

/** One book's metadata as it is now, with the fields locked against change. */
export type BookMetadataState = {
    id: string;
    /** fenced */
    label: string;
    /** raw */
    fields: BookFields;
    locked: BookField[];
    /** Every field is locked, so no write changes anything. */
    allLocked: boolean;
};

/** One provider's answer to a metadata lookup. */
export type BookCandidate = {
    provider?: string;
    /** raw */
    fields: BookFields;
};

/** What a metadata lookup searches by: an ISBN, else a title and author. */
export type BookSearch = { isbn?: string; title?: string; author?: string };

/**
 * A book library whose metadata can be looked up from its providers and
 * written back. The server skips a locked field on its own; callers still
 * leave locked fields out so a preview never promises a change that will not land.
 */
export interface BookMetadataCapable {
    readBookMetadata(id: string): Promise<BookMetadataState>;
    findBookCandidates(id: string, search: BookSearch): Promise<BookCandidate[]>;
    /** Sets the given fields and clears the `clear` ones; anything absent is left alone. */
    writeBookMetadata(id: string, fields: BookFields, clear?: BookField[]): Promise<void>;
    setBookFieldLocks(id: string, fields: BookField[], lock: boolean): Promise<void>;
}

export const hasBookMetadata = (a: ServiceAdapter): a is ServiceAdapter & BookMetadataCapable =>
    typeof (a as Partial<BookMetadataCapable>).writeBookMetadata === 'function';

/**
 * A media server's music half.
 *
 * Separate from `UserLibraryCapable` so one failing read degrades by name in a
 * library build. Films and series must not disappear because a music library
 * was slow or broken, and `musicGathered` cannot name a half it cannot isolate.
 */
interface UserMusicCapable {
    listUserMusic(user: ServiceUser): Promise<IndexInput[]>;
}

export const hasUserMusic = (a: ServiceAdapter): a is ServiceAdapter & UserMusicCapable =>
    typeof (a as Partial<UserMusicCapable>).listUserMusic === 'function';

/**
 * Separate from LibraryCapable because Jellyfin's half is per-user:
 * watch state does not exist without a user, and a shared signature would let
 * a caller forget to supply one.
 */
export interface UserLibraryCapable {
    listUserLibrary(user: ServiceUser): Promise<IndexInput[]>;
}

export const hasUserLibrary = (a: ServiceAdapter): a is ServiceAdapter & UserLibraryCapable =>
    typeof (a as Partial<UserLibraryCapable>).listUserLibrary === 'function';

/**
 * What a tool says when nothing implements `UserLibraryCapable`.
 *
 * An unconfigured service is not a degraded one, so `degraded` stays empty, and an empty `degraded` beside a zero count reads as an answer about the
 * library rather than a gap in what was asked. This is the sentence that tells
 * the two apart.
 */
export const NO_MEDIA_SERVER_NOTE =
    'No media server is configured, so there is no watch state to read: this is a blind spot, not an empty library. Add `services.jellyfin`, `services.emby` or `services.plex` in config.yaml.';

/**
 * The three per-user reads a media server answers. Jellyfin has had these
 * since it was written; naming them is what lets `get_playback` and `diagnose_media`
 * stop knowing which media server they are talking to.
 */
export interface PlaybackCapable {
    getPlayback(user: ServiceUser): Promise<PlaybackEntry[]>;
    getNextUp(user: ServiceUser): Promise<PlaybackEntry[]>;
    /**
     * `full` reads the whole history instead of the newest rows, for the
     * play-history store's one catch-up. A server whose history read is
     * already bounded some other way ignores it. `onTruncated` is called when
     * a full read stopped at a backstop, so what came back is not everything.
     */
    getWatchHistory(user: ServiceUser, opts?: { full?: boolean; onTruncated?: () => void }): Promise<PlaybackEntry[]>;
}

/**
 * All three, not one: an adapter with `getNextUp` alone would pass a single
 * check and then fail at the call `get_playback` actually makes.
 */
export const hasPlayback = (a: ServiceAdapter): a is ServiceAdapter & PlaybackCapable => {
    const p = a as Partial<PlaybackCapable>;
    return (
        typeof p.getPlayback === 'function' &&
        typeof p.getNextUp === 'function' &&
        typeof p.getWatchHistory === 'function'
    );
};

/** What the media-server half of this stack is, as a type. */
export type MediaServerAdapter = ServiceAdapter &
    UserDirectoryCapable &
    UserLibraryCapable &
    PlaybackCapable;

/**
 * Separate from `UserLibraryCapable` so it can fail on its own. `LibraryLoader`
 * registers this as its own `gather` source, which is what lets an episode-read
 * failure degrade `jellyfin:seasons` while film watch state survives.
 */
export interface UserSeasonsCapable {
    listUserSeasons(user: ServiceUser): Promise<IndexInput[]>;
}

export const hasUserSeasons = (a: ServiceAdapter): a is ServiceAdapter & UserSeasonsCapable =>
    typeof (a as Partial<UserSeasonsCapable>).listUserSeasons === 'function';

/** One thing whose watch state can be set, named well enough to appear in a
 *  preview. `title` is fenced. */
export type WatchTarget = {
    id: string;
    title: string;
    /** `folder`: anything with children other than a series (a season, collection or library). */
    kind: 'movie' | 'series' | 'episode' | 'item' | 'folder';
    watched: boolean;
    season?: number;
    episode?: number;
    /** A season folder's series, so a refusal can name the id to use instead. */
    seriesId?: string;
};

/**
 * Marking things watched and unwatched, per user.
 *
 * The ids are Jellyfin's own item ids, which deliberately never enter the
 * library index (`listUserLibrary` carries external ids only). So a target can
 * only have come from `get_playback` or a Jellyfin search hit, and an id from
 * anywhere else has to be refused legibly rather than 404'd.
 */
export interface WatchStateCapable {
    /** Jellyfin or Emby, as previews and remedies name it. */
    readonly name: string;
    /** Refuses an id that is not shaped like this server's item id, before
     *  any network call. */
    readWatchTarget(user: ServiceUser, itemId: string): Promise<WatchTarget>;
    /** Episodes of one series, optionally one season. */
    listEpisodeItems(user: ServiceUser, seriesItemId: string, season?: number): Promise<WatchTarget[]>;
    setWatched(user: ServiceUser, itemId: string, watched: boolean): Promise<void>;
}

export const hasWatchState = (a: ServiceAdapter): a is ServiceAdapter & WatchStateCapable =>
    typeof (a as Partial<WatchStateCapable>).setWatched === 'function';

/** A book's read state for the account arr-mcp logs in as. */
export type BookReadState = {
    id: string;
    /** fenced */
    title: string;
    /** READ, READING, UNREAD, or UNSET when the book carries none. */
    readStatus: string;
};

/**
 * Read status on a book library, which `set_watched` treats as watched. Only
 * the one account the adapter signs in as is visible, so there is no user.
 */
export interface BookReadStatusCapable {
    readBookReadStatus(id: string): Promise<BookReadState>;
    setBookReadStatus(id: string, status: 'READ' | 'UNREAD'): Promise<void>;
}

export const hasBookReadStatus = (a: ServiceAdapter): a is ServiceAdapter & BookReadStatusCapable =>
    typeof (a as Partial<BookReadStatusCapable>).setBookReadStatus === 'function';

/** The slice of a discover list a caller wants, as `offset` and `limit` in rows. */
export type DiscoverWindow = { offset: number; limit: number };
/** `cut`: the read stopped at its page budget before the window was full. */
export type DiscoverPage = Window<SearchHit> & { cut?: true };

export interface DiscoverCapable {
    discover(
        opts: {
            mediaType: 'movie' | 'tv';
            genre?: string;
            year?: number;
            minRating?: number;
        },
        window?: DiscoverWindow
    ): Promise<DiscoverPage>;
}

/**
 * Every adapter's testConnection is the same twenty lines around a different
 * probe. Sharing them means "returns a diagnosis, never throws" is one
 * implementation to test rather than eight to audit.
 */
export async function diagnoseConnection(
    id: string,
    type: ServiceId,
    probe: () => Promise<string | undefined>
): Promise<ConnectionDiagnosis> {
    const started = performance.now();
    try {
        const version = await probe();
        // a connection test distinguishes version-too-old from every other
        // failure. Checked here rather than in each adapter, so no adapter can
        // forget, and after the probe, so an unreachable service reports being
        // unreachable rather than being the wrong version.
        if (version !== undefined) assertVersionSupported(type, version);

        const diagnosis: ConnectionDiagnosis = {
            ok: true,
            service: id,
            latency_ms: Math.round(performance.now() - started)
        };
        if (version !== undefined) diagnosis.version = version;
        return diagnosis;
    } catch (err) {
        const se =
            err instanceof ServiceError
                ? err
                : new ServiceError('UpstreamError', id, (err as Error).message ?? 'unknown', { cause: err });
        const error: ConnectionDiagnosis['error'] = { kind: se.kind, detail: se.detail };
        if (se.remedy !== undefined) error.remedy = se.remedy;
        return { ok: false, service: id, latency_ms: Math.round(performance.now() - started), error };
    }
}
