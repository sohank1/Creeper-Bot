import axios from "axios";
import cheerio from "cheerio";

export type FortniteSeasonSource = "api-fortnite" | "fortniteapi-export" | "fortnite-gg" | "olitracker";

export type FortniteSeasonContext = {
    id: string;
    chapter: number;
    season: string;
    displayName: string;
    /** The numeric key used by fortnite.gg's Season filter (for example 42). */
    seasonKey?: string;
    startsAt?: string;
    endsAt?: string;
    source: FortniteSeasonSource;
    validatedBy: FortniteSeasonSource[];
};

type SeasonCandidate = Omit<FortniteSeasonContext, "validatedBy"> & { source: FortniteSeasonSource };

export type FortniteGgHtmlFallback = (url: string) => Promise<string>;
export type FortniteGgHtmlValidator = (html: string) => boolean;

const FORTNITE_GG_COUNTDOWN_URL = "https://fortnite.gg/season-countdown";
const FORTNITE_GG_SPRITES_URL = "https://fortnite.gg/sprites";
export const FORTNITE_GG_LIVE_BR_SEASON_SELECTOR = '.sc-hist[data-mode="br"] .sc-group .sc-card.live[id^="s-br-"]';
const CACHE_TTL_MS = 15 * 60 * 1000;
const requestHeaders = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
};
let cachedContext: FortniteSeasonContext | null = null;
let cachedAt = 0;

function isCloudflareChallenge(error: any): boolean {
    const response = error?.response;
    const mitigation = String(response?.headers?.["cf-mitigated"] || response?.headers?.["CF-Mitigated"] || "").toLowerCase();
    const body = String(response?.data || "").toLowerCase();
    return response?.status === 403
        || mitigation === "challenge"
        || /cf-chl-|just a moment|verify you are human|are you human|challenge-platform/.test(body);
}

function isHtml(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function isChallengeHtml(html: string): boolean {
    return /<title[^>]*>\s*(?:Just a moment|Are you human\?)|cf-chl-|One More Step[\s\S]*security check/i.test(html);
}

/**
 * Fetch Fortnite.GG HTML through Axios first, then let the runtime provide a
 * browser fallback when Cloudflare requires JavaScript to clear its challenge.
 * Keeping this here gives season detection and the sprite detail scraper the
 * same source/fallback behavior.
 */
export async function fetchFortniteGgHtml(
    url: string,
    browserFallback?: FortniteGgHtmlFallback,
    timeoutMs = 15_000,
    validator: FortniteGgHtmlValidator = isHtml
): Promise<string> {
    try {
        const response = await axios.get(url, { timeout: timeoutMs, headers: requestHeaders });
        if (!isHtml(response.data) || isChallengeHtml(response.data) || !validator(response.data)) {
            const error: any = new Error(`Unexpected response while fetching ${url}`);
            error.response = response;
            throw error;
        }
        return response.data;
    } catch (error) {
        if (!browserFallback || !isCloudflareChallenge(error)) throw error;

        const browserHtml = await browserFallback(url);
        if (!isHtml(browserHtml) || isChallengeHtml(browserHtml) || !validator(browserHtml)) {
            throw new Error(`Browser fallback returned an unexpected response while fetching ${url}`);
        }
        return browserHtml;
    }
}

function seasonId(chapter: number, season: string) {
    return `chapter-${chapter}-season-${season.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

export function parseSeasonLabel(value: unknown): { chapter: number; season: string } | null {
    const label = String(value || "");
    const treasureHunters = label.match(/(?:Chapter|C)\s*([0-9]+)\s*[,:-]?\s*Season\s+Treasure\s+Hunters\b/i);
    if (treasureHunters && Number(treasureHunters[1]) === 7) return { chapter: 7, season: "MS" };
    const match = label.match(/(?:Chapter|C)\s*([0-9]+)\s*[,:-]?\s*(?:Season|S)\s*([A-Za-z0-9-]+)/i)
        || label.match(/^\s*C\s*([0-9]+)\s+(MS[0-9]*|REMIX|OG)\s*$/i);
    if (!match) return null;
    return { chapter: Number(match[1]), season: match[2] };
}

function normalizeSeason(value: string) {
    return value.replace(/^S/i, "").trim().toLowerCase();
}

export type FortniteGgCountdownData = {
    chapter: number;
    season: string;
    displayName: string;
    seasonKey?: string;
    endsAt?: string;
};

export function parseFortniteGgCountdownHtml(countdownHtml: string): FortniteGgCountdownData {
    const $ = cheerio.load(countdownHtml);
    const liveSeason = $(FORTNITE_GG_LIVE_BR_SEASON_SELECTOR);
    const seasonKey = liveSeason.length === 1 ? liveSeason.attr("id")?.match(/^s-br-(\d+)$/)?.[1] : undefined;
    const parsed = seasonKey
        ? parseSeasonLabel(`${liveSeason.closest(".sc-group").find("h3").first().text()} ${liveSeason.find("h4").first().text()}`)
        : parseSeasonLabel($("title").first().text());
    if (!parsed) throw new Error("Fortnite.GG countdown had no identifiable current Battle Royale season.");

    const target = $('.sc-hero[data-mode="br"] .sc-cd[data-end]').first().attr("data-end")
        || $("#big-countdown").first().attr("data-target");
    const targetNumber = target ? Number(target) : NaN;
    const timestamp = Number.isFinite(targetNumber) && targetNumber > 0
        ? targetNumber < 1_000_000_000_000 ? targetNumber * 1000 : targetNumber
        : NaN;
    const targetDate = Number.isFinite(timestamp) ? new Date(timestamp) : null;
    const endsAt = targetDate && Number.isFinite(targetDate.getTime()) ? targetDate.toISOString() : undefined;
    return {
        chapter: parsed.chapter,
        season: parsed.season,
        displayName: `Chapter ${parsed.chapter} Season ${parsed.season}`,
        ...(seasonKey ? { seasonKey } : {}),
        ...(endsAt ? { endsAt } : {})
    };
}

export function parseFortniteGgSeasonFilter(
    spritesHtml: string,
    currentSeason: { chapter: number; season: string; seasonKey?: string },
    fallbackContext?: FortniteSeasonContext
): { seasonKey: string; chapter: number; season: string } | undefined {
    const $ = cheerio.load(spritesHtml);
    let selectedOption: { seasonKey: string; chapter: number; season: string } | undefined;
    $("#sprites-season-filters [data-sprite-season], .filter-season [data-key='season'], .filter-season [data-season], .filter-season option, .filter-select-btn[data-key='season'], [data-filter='season'][data-val]").each((_, element) => {
        const optionLabel = parseSeasonLabel($(element).text());
        const chapter = Number($(element).attr("data-chapter")) || optionLabel?.chapter || currentSeason.chapter;
        const seasonKey = String(
            $(element).attr("data-val")
            || $(element).attr("data-value")
            || $(element).attr("value")
            || $(element).attr("data-season")
            || $(element).attr("data-sprite-season")
            || ""
        ).trim();
        const season = optionLabel?.season || normalizeSeason($(element).text());
        const matches = currentSeason.seasonKey
            ? seasonKey === currentSeason.seasonKey
            : chapter === currentSeason.chapter && normalizeSeason(season) === normalizeSeason(currentSeason.season);
        if (!selectedOption && seasonKey && matches) {
            selectedOption = currentSeason.seasonKey
                ? { seasonKey, chapter: currentSeason.chapter, season: currentSeason.season }
                : { seasonKey, chapter, season };
        }
    });
    if (!selectedOption && !currentSeason.seasonKey && fallbackContext?.seasonKey && fallbackContext.id === seasonId(currentSeason.chapter, currentSeason.season)) {
        selectedOption = {
            seasonKey: fallbackContext.seasonKey,
            chapter: currentSeason.chapter,
            season: currentSeason.season
        };
    }
    return selectedOption;
}

/** The default active tab is Fortnite.GG's current season, including mini-seasons. */
export function parseActiveFortniteGgSeason(spritesHtml: string): SeasonCandidate | null {
    const $ = cheerio.load(spritesHtml);
    const active = $("#sprites-season-filters .active[data-sprite-season]");
    if (active.length !== 1) return null;
    const seasonKey = active.attr("data-sprite-season") || "";
    const parsed = parseSeasonLabel(active.text());
    if (!parsed || !/^\d+$/.test(seasonKey)) return null;
    if (!$(".sprite-card").toArray().some(card => $(card).attr("data-season") === seasonKey)) {
        throw new Error(`Fortnite.GG's active season ${seasonKey} has no sprite cards.`);
    }
    return {
        id: seasonId(parsed.chapter, parsed.season),
        chapter: parsed.chapter,
        season: parsed.season,
        displayName: `Chapter ${parsed.chapter} Season ${parsed.season}`,
        seasonKey,
        source: "fortnite-gg"
    };
}

async function fetchFortniteGgSeason(
    fallbackContext?: FortniteSeasonContext,
    browserFallback?: FortniteGgHtmlFallback,
    spritesHtml?: string
): Promise<SeasonCandidate> {
    const listHtml = spritesHtml || await fetchFortniteGgHtml(FORTNITE_GG_SPRITES_URL, browserFallback);
    const activeSeason = parseActiveFortniteGgSeason(listHtml);
    if (activeSeason) return activeSeason;

    // The generic Current tab and older lists need the countdown to identify the season.
    const countdownHtml = await fetchFortniteGgHtml(FORTNITE_GG_COUNTDOWN_URL, browserFallback);
    const parsed = parseFortniteGgCountdownHtml(countdownHtml);
    // This is the same season key the fortnite.gg client uses when its Season
    // filter hides every card whose data-season differs from the selection.
    const selectedOption = parseFortniteGgSeasonFilter(listHtml, parsed, fallbackContext);
    if (!selectedOption) {
        throw new Error(`fortnite.gg sprite Season filter had no key for ${parsed.chapter}/${parsed.season}.`);
    }
    const candidate: SeasonCandidate = {
        id: seasonId(parsed.chapter, parsed.season),
        chapter: parsed.chapter,
        season: parsed.season,
        displayName: `Chapter ${parsed.chapter} Season ${parsed.season}`,
        seasonKey: selectedOption.seasonKey,
        ...(parsed.endsAt ? { endsAt: parsed.endsAt } : {}),
        source: "fortnite-gg"
    };
    return candidate;
}

function isValidCountdownHtml(html: string): boolean {
    try {
        parseFortniteGgCountdownHtml(html);
        return true;
    } catch {
        return false;
    }
}

/**
 * Fetch the live Battle Royale season and end date directly from
 * Fortnite.GG's countdown page so stats can update even when /sprites skips
 * the countdown or has not yet added the new season's filter key.
 */
export async function fetchFortniteGgCountdown(
    browserFallback?: FortniteGgHtmlFallback
): Promise<FortniteSeasonContext> {
    const countdownHtml = await fetchFortniteGgHtml(
        FORTNITE_GG_COUNTDOWN_URL,
        browserFallback,
        15_000,
        isValidCountdownHtml
    );
    const parsed = parseFortniteGgCountdownHtml(countdownHtml);
    return {
        id: seasonId(parsed.chapter, parsed.season),
        chapter: parsed.chapter,
        season: parsed.season,
        displayName: parsed.displayName,
        ...(parsed.seasonKey ? { seasonKey: parsed.seasonKey } : {}),
        ...(parsed.endsAt ? { endsAt: parsed.endsAt } : {}),
        source: "fortnite-gg",
        validatedBy: ["fortnite-gg"]
    };
}

export async function resolveCurrentFortniteSeason(
    forceRefresh = false,
    fallbackContext?: FortniteSeasonContext,
    browserFallback?: FortniteGgHtmlFallback,
    spritesHtml?: string
): Promise<FortniteSeasonContext> {
    if (!forceRefresh && !spritesHtml && cachedContext && Date.now() - cachedAt < CACHE_TTL_MS) return cachedContext;

    // fortnite.gg is intentionally authoritative here: its Season filter is
    // the same source used to decide which cards belong to the current sprite
    // dataset. Require its active tab, or its countdown and matching legacy
    // filter, rather than guessing from another provider.
    const candidate = await fetchFortniteGgSeason(fallbackContext, browserFallback, spritesHtml);
    const context: FortniteSeasonContext = {
        ...candidate,
        validatedBy: ["fortnite-gg"]
    };
    cachedContext = context;
    cachedAt = Date.now();
    return context;
}
