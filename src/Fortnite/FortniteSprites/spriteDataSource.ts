import cheerio, { Cheerio, CheerioAPI } from "cheerio";
import { createHash } from "crypto";
import { fetchFortniteGgHtml, FortniteGgHtmlFallback, FortniteSeasonContext, resolveCurrentFortniteSeason } from "./fortniteSeason";

export type SpriteRarity = "rare" | "epic" | "legendary" | "mythic" | "special";
export type SpriteVariantName = string;

export type SpriteSpawnRate = {
    percent: number;
    label: string;
};

export type SpriteSpawnRates = {
    spriteChest?: SpriteSpawnRate;
    rareChest?: SpriteSpawnRate;
    chest?: SpriteSpawnRate;
    supplyDrop?: SpriteSpawnRate;
    [key: string]: SpriteSpawnRate | undefined;
};

export type SpriteVariant = {
    id: number;
    name: string;
    rarity: SpriteRarity;
    chancePercent: number;
    chanceLabel: string;
    spawnRates?: SpriteSpawnRates;
    starter: boolean;
    variant: SpriteVariantName;
    summonCost: number;
    masteredSummonCost?: number;
    imageUrl: string;
    effectText: string;
    specialEffectText?: string;
    extraFacts?: Record<string, string>;
    detailStatus: "complete" | "partial";
    /** Fortnite.GG's season key for the card (for example 41 or 42). */
    sourceSeasonKey?: string;
    /** Mirrors Fortnite.GG's Show unreleased toggle. */
    isUnreleased?: boolean;
    introducedSeasonId?: string;
    /** Seasons in which this sprite was observed in the published sprite listing. */
    availableSeasonIds?: string[];
};

export type SpriteAppearance = {
    seasonId: string;
    firstSeenAt: string;
    lastSeenAt: string;
};

export type SpriteHistoryRecord = {
    identityKey: string;
    spriteId: number;
    familyKey: string;
    name: string;
    variant: SpriteVariantName;
    introducedSeasonId: string;
    appearances: SpriteAppearance[];
};

export type SpriteHistoryFile = {
    schemaVersion: 1;
    records: SpriteHistoryRecord[];
};

export type SpriteFamily = {
    key: string;
    displayName: string;
    effectSummary: string;
    levelScaling: string;
    location: string;
    variants: SpriteVariant[];
};

export type SpriteDataFile = {
    fetchedAt: string;
    contentFingerprint?: string;
    totalSprites: number;
    totalLevels: number;
    /** IDs that are present in the base /sprites listing, not merely known variants. */
    listedVariantIds?: number[];
    seasonContext?: FortniteSeasonContext;
    families: SpriteFamily[];
};

type SpriteListItem = {
    id: number;
    name: string;
    rarity: SpriteRarity;
    chancePercent: number;
    chanceLabel: string;
    starter: boolean;
    summonCost: number;
    sourceUrl: string;
    imageUrl: string;
    sourceSeasonKey?: string;
    isUnreleased?: boolean;
};

type SpriteVariantDetail = SpriteVariant & {
    familyName: string;
    location: string;
    levelScaling: string;
};

const SOURCE_URL = "https://fortnite.gg/sprites";
const BASE_URL = "https://fortnite.gg";
const DETAIL_FETCH_CONCURRENCY = 4;

function absoluteUrl(url: string | undefined): string {
    if (!url) return "";
    if (url.startsWith("http")) return url;
    return `${BASE_URL}${url}`;
}

function normalizeImageUrl(url: string): string {
    return url.replace(/\.webp(\?.*)?$/i, ".png$1");
}

function normalizeText(value: string | undefined): string {
    return (value || "").replace(/\s+/g, " ").trim();
}

function parsePercent(value: string): number {
    const match = value.replace(/,/g, "").match(/-?\d*\.?\d+/);
    const parsed = match ? parseFloat(match[0]) : NaN;
    return Number.isFinite(parsed) ? parsed : 0;
}

function parseNumber(value: string = ""): number {
    const parsed = parseInt(value.replace(/,/g, "").replace(/[^\d]/g, ""), 10);
    return Number.isFinite(parsed) ? parsed : 0;
}

function parseSpawnRate(value: string | undefined, requirePercentSign = false): SpriteSpawnRate | undefined {
    const label = normalizeText(value);
    if (!label || !/[\d.]/.test(label)) return undefined;
    if (requirePercentSign && !label.includes("%")) return undefined;
    return {
        percent: parsePercent(label),
        label
    };
}

function normalizeFactKey(key: string): string {
    return normalizeText(key).replace(/[:\s]+$/g, "").toLowerCase();
}

function normalizeSpawnRateFactKey(key: string): string {
    const base = normalizeText(key)
        .replace(/[:\s]+$/g, "")
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .replace(/\s+(?:spawn\s+rate|spawn\s+chance|chance|rate)$/g, "")
        .trim();
    const withoutDropSuffix = /\bsupply\s+drop$/i.test(base)
        ? base
        : base.replace(/\s+drop$/i, "").trim();
    const stripped = withoutDropSuffix
        .replace(/[^\w\s-]+/g, "")
        .trim()
        .replace(/[\s_-]+/g, "-");
    if (!stripped) return "global";
    if (stripped === "sprite-chest" || stripped === "sprite-chests" || stripped === "spritechest") return "spriteChest";
    if (stripped === "rare-chest" || stripped === "rare-chests" || stripped === "rarechest") return "rareChest";
    if (["chest", "chests", "normal-chest", "regular-chest", "standard-chest", "treasure-chest"].includes(stripped)) return "chest";
    if (stripped === "supply-drop" || stripped === "supply-drops" || stripped === "supplydrop") return "supplyDrop";
    if (["global", "overall", "default"].includes(stripped)) return "global";
    return stripped
        .replace(/s$/i, (match, offset, full) => /chests$|drops$/i.test(full) ? "" : match)
        .replace(/-([a-z])/g, (_, char: string) => char.toUpperCase());
}

function resolveFactEntry(
    facts: Record<string, string>,
    keys: string[]
): { rawKey: string; normalizedKey: string; value: string } | undefined {
    const wanted = new Set(keys.map(normalizeFactKey));
    for (const [rawKey, value] of Object.entries(facts)) {
        const normalizedKey = normalizeFactKey(rawKey);
        if (wanted.has(normalizedKey) && normalizeText(value)) {
            return { rawKey, normalizedKey, value };
        }
    }
    return undefined;
}

function resolveFactValue(facts: Record<string, string>, keys: string[]): string | undefined {
    return resolveFactEntry(facts, keys)?.value;
}

const KNOWN_FACT_KEYS = new Set([
    "variant",
    "location",
    "summon cost",
    "mastered summon cost",
    "master summon cost",
    "mastered cost",
    "mastery summon cost",
    "mastery cost",
    "chance",
    "drop chance",
    "spawn chance",
    "spawn rate"
]);

function buildSpawnRates(facts: Record<string, string>): { spawnRates: SpriteSpawnRates; consumedFactKeys: Set<string> } {
    const spawnRates: SpriteSpawnRates = {};
    const consumedFactKeys = new Set<string>();

    const canonicalMappings: Array<[string, string[]]> = [
        ["spriteChest", ["Sprite Chest", "Sprite Chests", "Sprite Chest Chance", "Sprite Chest Drop Chance", "Sprite Chest Spawn Rate", "Sprite Chest Rate"]],
        ["rareChest", ["Rare Chest", "Rare Chests", "Rare Chest Chance", "Rare Chest Drop Chance", "Rare Chest Spawn Rate", "Rare Chest Rate"]],
        ["chest", ["Chest", "Chests", "Normal Chest", "Regular Chest", "Standard Chest", "Treasure Chest", "Chest Chance", "Chest Drop Chance", "Chest Spawn Rate", "Chest Rate"]],
        ["supplyDrop", ["Supply Drop", "Supply Drops", "Supply Drop Chance", "Supply Drop Drop Chance", "Supply Drop Spawn Rate", "Supply Drop Rate"]]
    ];

    for (const [targetKey, aliases] of canonicalMappings) {
        const match = resolveFactEntry(facts, aliases);
        if (!match) continue;
        const rate = parseSpawnRate(match.value);
        if (!rate) continue;
        spawnRates[targetKey] = rate;
        consumedFactKeys.add(match.normalizedKey);
    }

    for (const [rawKey, value] of Object.entries(facts)) {
        const normalizedKey = normalizeFactKey(rawKey);
        if (consumedFactKeys.has(normalizedKey) || KNOWN_FACT_KEYS.has(normalizedKey)) continue;
        if (!/\b(chest|chests|supply\s*drops?|drop\s*rates?|drop\s*chances?|spawn\s*rates?|spawn\s*chances?|llama|vault|crate)\b/i.test(rawKey)) continue;
        const rate = parseSpawnRate(value, true);
        if (!rate) continue;
        const canonicalKey = normalizeSpawnRateFactKey(rawKey);
        if (!spawnRates[canonicalKey]) {
            spawnRates[canonicalKey] = rate;
        }
        consumedFactKeys.add(normalizedKey);
    }

    return { spawnRates, consumedFactKeys };
}

function selectPrimarySpawnRate(spawnRates: SpriteSpawnRates, genericRate: SpriteSpawnRate | undefined, fallbackRate: SpriteSpawnRate): SpriteSpawnRate {
    const themedSpriteChestRates = Object.entries(spawnRates)
        .filter(([key]) => key !== "spriteChest" && /spritechest$/i.test(key))
        .map(([, rate]) => rate);
    const candidates = [
        spawnRates.spriteChest,
        ...themedSpriteChestRates,
        genericRate,
        spawnRates.rareChest,
        spawnRates.chest,
        spawnRates.supplyDrop,
        ...Object.values(spawnRates),
        fallbackRate
    ].filter((rate): rate is SpriteSpawnRate => !!rate);

    return candidates.find(rate => rate.percent > 0) || candidates[0] || fallbackRate;
}

function extractListCardChanceLabel($: CheerioAPI, card: Cheerio<any>, pills: string[]): string {
    const pillChance = pills.find(p => p.includes("%"));
    if (pillChance) return pillChance;

    const attrChance = normalizeText(card.attr("data-chance") || card.attr("data-rate") || card.attr("data-drop-rate"));
    if (attrChance && /\d/.test(attrChance)) {
        return attrChance.includes("%") ? attrChance : `${attrChance}%`;
    }

    const explicitChance = normalizeText(
        card.find("[data-chance], [data-rate], .sprite-chance, .sprite-rate, .sprite-drop-rate").first().text()
    );
    if (explicitChance && /\d/.test(explicitChance)) {
        return explicitChance.includes("%") ? explicitChance : `${explicitChance}%`;
    }

    const candidateTexts = card
        .find(".sprite-pills, .sprite-meta, .sprite-badges, .sprite-footer, span, div, b, strong")
        .map((_, el) => normalizeText($(el).clone().children().remove().end().text()))
        .get();
    const standalonePercent = candidateTexts.find(text => /^<?\s*\d[\d.,]*\s*%$/.test(text));
    return standalonePercent || "0%";
}

function toVariantBase(item: SpriteListItem) {
    return {
        id: item.id,
        name: item.name,
        rarity: item.rarity,
        chancePercent: item.chancePercent,
        chanceLabel: item.chanceLabel,
        starter: item.starter,
        imageUrl: item.imageUrl,
        ...(item.sourceSeasonKey ? { sourceSeasonKey: item.sourceSeasonKey } : {}),
        ...(item.isUnreleased ? { isUnreleased: true } : {})
    };
}

function inferFamilyName(name: string, variant: string, relatedNames: string[]): string {
    if (variant === "Base") return name;
    if (relatedNames.length > 0) {
        return [...relatedNames].sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
    }
    return name;
}

function familyKey(displayName: string): string {
    return displayName
        .replace(/\s+Sprite$/i, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
}

function parseListPage(html: string, seasonKey?: string): { items: SpriteListItem[]; totalSprites: number; totalLevels: number } {
    const $ = cheerio.load(html);
    const items: SpriteListItem[] = [];

    $(".sprite-card").each((_, el) => {
        const card = $(el);
        const id = parseInt(card.attr("data-sprite") || "", 10);
        const nameLink = card.find(".sprite-name").first();
        const name = normalizeText(nameLink.text());
        const sourceUrl = absoluteUrl(nameLink.attr("href") || card.find(".sprite-art").attr("href"));
        const imageUrl = normalizeImageUrl(absoluteUrl(card.find(".sprite-art img").first().attr("src")));
        const pills = card.find(".sprite-pill").map((__, pill) => normalizeText($(pill).text())).get();
        const rarity = (pills.find(p => ["rare", "epic", "legendary", "mythic", "special"].includes(p.toLowerCase())) || card.attr("data-rarity") || "rare").toLowerCase() as SpriteRarity;
        const chanceLabel = extractListCardChanceLabel($, card, pills);
        const starter = pills.some(p => p.toLowerCase() === "starter");
        const summonCost = parseNumber(card.attr("data-cost") || "");
        const sourceSeasonKey = normalizeText(card.attr("data-season")) || undefined;
        const isUnreleased = card.attr("data-unreleased") === "1";

        if (!id || !name || !sourceUrl || isUnreleased || (seasonKey && sourceSeasonKey !== seasonKey)) return;

        items.push({
            id,
            name,
            rarity,
            chancePercent: parsePercent(chanceLabel),
            chanceLabel,
            starter,
            summonCost,
            sourceUrl,
            imageUrl,
            sourceSeasonKey,
            isUnreleased
        });
    });

    const statValues = $(".sprites-stat").map((_, el) => {
        const current = normalizeText($(el).find("b").first().text());
        const max = normalizeText($(el).find(".grey").first().text()).replace("/", "").trim();
        return { current, max };
    }).get();

    const reportedTotalSprites = parseNumber(statValues[0]?.max);

    return {
        items: items.sort((a, b) => a.id - b.id),
        totalSprites: seasonKey ? items.length : Math.max(reportedTotalSprites, items.length),
        totalLevels: seasonKey ? items.length * 5 : parseNumber(statValues[1]?.max) || items.length * 5
    };
}

async function fetchHtml(url: string, browserFallback?: FortniteGgHtmlFallback): Promise<string> {
    return fetchFortniteGgHtml(url, browserFallback, 30_000, html => html.toLowerCase().includes("sprite"));
}

async function fetchDetail(item: SpriteListItem, browserFallback?: FortniteGgHtmlFallback): Promise<SpriteVariantDetail> {
    const fallbackRate: SpriteSpawnRate = {
        percent: item.chancePercent,
        label: item.chanceLabel
    };

    try {
        const html = await fetchHtml(item.sourceUrl, browserFallback);
        const $ = cheerio.load(html);
        const panel = $(".sprite-detail-panel").first();
        if (!panel.length) throw new Error(`Sprite detail panel is missing for ${item.id}.`);
        const descriptions = panel.find(".sprite-desc").map((_, el) => normalizeText($(el).text())).get();
        const specialEffectText = normalizeText(panel.find(".sprite-desc-special").first().text()) || undefined;
        const facts: Record<string, string> = {};

        panel.find(".sprite-fact").each((_, el) => {
            const fact = $(el);
            const rawKey = normalizeText(fact.find("span, dt, th, .sprite-fact-label").first().text());
            const key = rawKey.replace(/[:\s]+$/g, "");
            let value = normalizeText(fact.find("b, strong, dd, td, .sprite-fact-value").first().text());
            if (!value) {
                const children = fact.children();
                if (children.length >= 2) {
                    value = normalizeText(children.eq(1).text());
                } else if (rawKey) {
                    value = normalizeText(fact.text().replace(rawKey, ""));
                }
            }
            if (key && value) facts[key] = value;
        });

        panel.find(".sprite-rates tr, .sprite-drop-rates tr, .sprite-chances tr, .sprite-spawn-rates tr, .sprite-rate-row, .sprite-chance-row, .sprite-drop-rate").each((_, el) => {
            const row = $(el);
            const key = normalizeText(row.find("th, td, span, em, .label").first().text()).replace(/[:\s]+$/g, "");
            const value = normalizeText(row.find("b, strong, td, .value").last().text());
            if (!key || !value || key === value || facts[key]) return;
            if (value.includes("%")) facts[key] = value;
        });

        const relatedNames = $(".sprite-related .sprite-name").map((_, el) => normalizeText($(el).text())).get();
        const variant = normalizeText(resolveFactValue(facts, ["Variant"])) || "Base";
        const { spawnRates, consumedFactKeys } = buildSpawnRates(facts);
        const genericRate = parseSpawnRate(resolveFactValue(facts, ["Chance", "Drop Chance", "Spawn Chance", "Spawn Rate"]));
        const detailMetaPills = panel.find(".sprite-meta .sprite-pill").map((_, pill) => normalizeText($(pill).text())).get();
        const detailRarity = detailMetaPills.find(p => ["rare", "epic", "legendary", "mythic", "special"].includes(p.toLowerCase()))?.toLowerCase() as SpriteRarity | undefined;
        const detailMetaRate = parseSpawnRate(detailMetaPills.find(p => p.includes("%")), true);
        const effectiveFallbackRate = (detailMetaRate && (fallbackRate.percent === 0 || detailMetaRate.percent > 0))
            ? detailMetaRate
            : fallbackRate;
        const primaryRate = selectPrimarySpawnRate(spawnRates, genericRate, effectiveFallbackRate);
        const summonCost = parseNumber(resolveFactValue(facts, ["Summon Cost"])) || item.summonCost || 0;
        const masteredSummonCostRaw = resolveFactValue(facts, [
            "Mastered Summon Cost",
            "Master Summon Cost",
            "Mastered Cost",
            "Mastery Summon Cost",
            "Mastery Cost"
        ]);
        const masteredSummonCost = masteredSummonCostRaw && /\d/.test(masteredSummonCostRaw)
            ? parseNumber(masteredSummonCostRaw)
            : undefined;
        const extraFacts: Record<string, string> = {};
        for (const [rawKey, value] of Object.entries(facts)) {
            const normalizedKey = normalizeFactKey(rawKey);
            if (consumedFactKeys.has(normalizedKey) || KNOWN_FACT_KEYS.has(normalizedKey)) continue;
            extraFacts[rawKey] = value;
        }

        return {
            ...toVariantBase(item),
            ...(detailRarity ? { rarity: detailRarity } : {}),
            chanceLabel: primaryRate.label,
            chancePercent: primaryRate.percent,
            spawnRates,
            variant,
            summonCost,
            ...(masteredSummonCost !== undefined ? { masteredSummonCost } : {}),
            ...(Object.keys(extraFacts).length > 0 ? { extraFacts } : {}),
            // Fortnite.GG has used both a separate level-scaling block and a
            // single block containing the complete description. Keep the
            // first block as the effect and preserve every remaining block in
            // levelScaling so both layouts render completely.
            effectText: descriptions[0] || "",
            specialEffectText,
            levelScaling: descriptions.slice(1).join(" "),
            location: resolveFactValue(facts, ["Location"]) || "",
            familyName: inferFamilyName(item.name, variant, relatedNames),
            detailStatus: "complete"
        };
    } catch (e: any) {
        return {
            ...toVariantBase(item),
            spawnRates: {},
            variant: "Base",
            summonCost: 0,
            effectText: "",
            levelScaling: "",
            location: "",
            familyName: item.name,
            detailStatus: "partial"
        };
    }
}

async function mapWithConcurrency<TInput, TOutput>(
    items: TInput[],
    concurrency: number,
    mapper: (item: TInput, index: number) => Promise<TOutput>
): Promise<TOutput[]> {
    const limit = Math.max(1, Math.min(concurrency, items.length || 1));
    const results = new Array<TOutput>(items.length);
    let nextIndex = 0;

    async function worker() {
        while (true) {
            const currentIndex = nextIndex;
            nextIndex += 1;

            if (currentIndex >= items.length) return;
            results[currentIndex] = await mapper(items[currentIndex], currentIndex);
        }
    }

    await Promise.all(Array.from({ length: limit }, () => worker()));
    return results;
}

function buildFamilies(variants: SpriteVariantDetail[]): SpriteFamily[] {
    const groups = new Map<string, SpriteVariantDetail[]>();

    for (const variant of variants) {
        const key = familyKey(variant.familyName);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(variant);
    }

    return Array.from(groups.entries()).map(([key, familyVariants]) => {
        familyVariants.sort((a, b) => {
            if (a.variant === "Base" && b.variant !== "Base") return -1;
            if (a.variant !== "Base" && b.variant === "Base") return 1;
            return b.chancePercent - a.chancePercent || a.id - b.id;
        });
        const base = familyVariants.find(v => v.variant === "Base") || familyVariants[0];

        return {
            key,
            displayName: base.familyName,
            effectSummary: base.effectText || familyVariants.find(v => v.effectText)?.effectText || "No effect description available.",
            levelScaling: base.levelScaling || familyVariants.find(v => v.levelScaling)?.levelScaling || "",
            location: base.location || familyVariants.find(v => v.location)?.location || "Unknown",
            variants: familyVariants.map(({ familyName, location, levelScaling, ...variant }) => variant)
        };
    }).sort((a, b) => a.variants[0].id - b.variants[0].id);
}

function validateSpawnRate(rate: SpriteSpawnRate | undefined, label: string, variantId: number) {
    if (!rate) return;
    if (!rate.label || !Number.isFinite(rate.percent)) {
        throw new Error(`Invalid ${label} spawn rate for sprite ${variantId}.`);
    }
}

export function validateSpriteData(data: SpriteDataFile) {
    const variants = data.families.flatMap(f => f.variants);
    const ids = new Set<number>();

    if (variants.length === 0) throw new Error("No sprites were parsed.");
    if (data.totalSprites && variants.length !== data.totalSprites) {
        throw new Error(`Expected ${data.totalSprites} sprites, parsed ${variants.length}.`);
    }

    if (data.seasonContext && (!data.seasonContext.id || !data.seasonContext.chapter || !data.seasonContext.season)) {
        throw new Error("Invalid Fortnite season context.");
    }

    for (const family of data.families) {
        if (!family.key || !family.displayName || family.variants.length === 0) {
            throw new Error(`Invalid family entry: ${JSON.stringify(family)}`);
        }
    }

    for (const variant of variants) {
        if (ids.has(variant.id)) throw new Error(`Duplicate sprite id ${variant.id}.`);
        ids.add(variant.id);
        if (!variant.name || !variant.rarity || !variant.variant || !variant.imageUrl) {
            throw new Error(`Invalid sprite variant ${variant.id}.`);
        }
        if (variant.spawnRates) {
            for (const [key, rate] of Object.entries(variant.spawnRates)) {
                validateSpawnRate(rate, key, variant.id);
            }
        }
    }
}

export async function fetchSpriteListHtml(browserFallback?: FortniteGgHtmlFallback): Promise<string> {
    return fetchHtml(SOURCE_URL, browserFallback);
}

export async function fetchHistoricalSeasonVariants(
    listHtml: string,
    seasonKey: string,
    delayMs = 150,
    browserFallback?: FortniteGgHtmlFallback
): Promise<{ families: SpriteFamily[]; discovered: number; complete: number; partial: number }> {
    const list = parseListPage(listHtml, seasonKey);
    if (list.items.length === 0) {
        return { families: [], discovered: 0, complete: 0, partial: 0 };
    }

    const details = await mapWithConcurrency(list.items, DETAIL_FETCH_CONCURRENCY, async item => {
        const detail = await fetchDetail(item, browserFallback);
        if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
        return detail;
    });

    const complete = details.filter(item => item.detailStatus === "complete").length;
    return {
        families: buildFamilies(details),
        discovered: list.items.length,
        complete,
        partial: details.length - complete
    };
}

/**
 * Updates archived sprite metadata with freshly scraped detail fields while
 * preserving existing variants no longer listed on Fortnite.GG, history
 * fields, and local image paths.
 */
export function mergeSpriteArchiveRefresh(
    existing: SpriteDataFile,
    refreshedFamilies: SpriteFamily[],
    fetchedAt = new Date().toISOString()
): { data: SpriteDataFile; updatedCount: number } {
    const refreshedById = new Map<number, { family: SpriteFamily; variant: SpriteVariant }>();
    for (const family of refreshedFamilies) {
        for (const variant of family.variants) {
            refreshedById.set(variant.id, { family, variant });
        }
    }

    let updatedCount = 0;
    const families = existing.families.map(family => {
        let refreshedFamily: SpriteFamily | undefined;
        const variants = family.variants.map(variant => {
            const match = refreshedById.get(variant.id);
            if (!match || match.variant.detailStatus !== "complete") return variant;
            refreshedFamily = match.family;
            updatedCount++;
            const preserveLocalImage = variant.imageUrl && !variant.imageUrl.startsWith("http");
            const nextVariant: SpriteVariant = {
                ...variant,
                rarity: match.variant.rarity || variant.rarity,
                chancePercent: match.variant.chancePercent,
                chanceLabel: match.variant.chanceLabel,
                spawnRates: match.variant.spawnRates,
                variant: match.variant.variant || variant.variant,
                summonCost: match.variant.summonCost > 0 ? match.variant.summonCost : variant.summonCost,
                ...(match.variant.masteredSummonCost !== undefined
                    ? { masteredSummonCost: match.variant.masteredSummonCost }
                    : variant.masteredSummonCost !== undefined ? { masteredSummonCost: variant.masteredSummonCost } : {}),
                effectText: match.variant.effectText || variant.effectText,
                ...(match.variant.specialEffectText
                    ? { specialEffectText: match.variant.specialEffectText }
                    : variant.specialEffectText ? { specialEffectText: variant.specialEffectText } : {}),
                ...(match.variant.extraFacts && Object.keys(match.variant.extraFacts).length > 0
                    ? { extraFacts: match.variant.extraFacts }
                    : {}),
                detailStatus: "complete",
                ...(match.variant.sourceSeasonKey ? { sourceSeasonKey: match.variant.sourceSeasonKey } : {}),
                imageUrl: preserveLocalImage ? variant.imageUrl : (match.variant.imageUrl || variant.imageUrl)
            };
            return nextVariant;
        });

        return {
            ...family,
            effectSummary: refreshedFamily?.effectSummary && refreshedFamily.effectSummary !== "No effect description available."
                ? refreshedFamily.effectSummary
                : family.effectSummary,
            levelScaling: refreshedFamily?.levelScaling || family.levelScaling,
            location: refreshedFamily?.location && refreshedFamily.location !== "Unknown"
                ? refreshedFamily.location
                : family.location,
            variants
        };
    });

    const data: SpriteDataFile = {
        ...existing,
        fetchedAt,
        families,
        totalSprites: families.reduce((total, family) => total + family.variants.length, 0)
    };
    data.contentFingerprint = spriteDataContentFingerprint(data);
    validateSpriteData(data);
    return { data, updatedCount };
}

export async function fetchSpriteData(
    delayMs = 150,
    seasonContext?: FortniteSeasonContext,
    fallbackSeasonContext?: FortniteSeasonContext,
    browserFallback?: FortniteGgHtmlFallback
): Promise<SpriteDataFile> {
    // Use the same list response for season detection and card selection.
    const listHtml = await fetchHtml(SOURCE_URL, browserFallback);
    const resolvedSeason = seasonContext || await resolveCurrentFortniteSeason(false, fallbackSeasonContext, browserFallback, listHtml);
    const list = parseListPage(listHtml, resolvedSeason.seasonKey);

    if (list.items.length === 0) {
        throw new Error("No sprite cards were found on the remote sprite page.");
    }

    const details = await mapWithConcurrency(list.items, DETAIL_FETCH_CONCURRENCY, async item => {
        const detail = await fetchDetail(item, browserFallback);
        if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
        return detail;
    });

    const data: SpriteDataFile = {
        fetchedAt: new Date().toISOString(),
        totalSprites: list.totalSprites,
        totalLevels: list.totalLevels,
        listedVariantIds: list.items.map(item => item.id),
        seasonContext: resolvedSeason,
        families: buildFamilies(details)
    };

    data.contentFingerprint = spriteDataContentFingerprint(data);
    validateSpriteData(data);
    return data;
}

export function spriteDataContentFingerprint(data: SpriteDataFile): string {
    return createHash("sha256")
        .update(JSON.stringify({
            totalSprites: data.totalSprites,
            totalLevels: data.totalLevels,
            listedVariantIds: data.listedVariantIds,
            seasonContext: data.seasonContext ? {
                id: data.seasonContext.id,
                chapter: data.seasonContext.chapter,
                season: data.seasonContext.season,
                seasonKey: data.seasonContext.seasonKey,
                source: data.seasonContext.source,
                validatedBy: data.seasonContext.validatedBy
            } : undefined,
            families: data.families
        }))
        .digest("hex");
}

export function spriteHistoryIdentity(family: SpriteFamily, variant: SpriteVariant): string {
    return `${variant.id}:${family.key}:${variant.name}:${variant.variant}`.toLowerCase();
}

export function updateSpriteHistory(history: SpriteHistoryFile, data: SpriteDataFile): SpriteHistoryFile {
    const seasonId = data.seasonContext?.id;
    if (!seasonId) throw new Error("Cannot update sprite history without a season context.");
    const now = data.fetchedAt;
    const records = new Map(history.records.map(record => [record.identityKey, record]));

    for (const family of data.families) {
        for (const variant of family.variants) {
            const identityKey = spriteHistoryIdentity(family, variant);
            // IDs are not sufficient identity: a later season can reuse an ID
            // with a different family/name/variant. Only the full identity key
            // may carry introduction history forward.
            const existing = records.get(identityKey);
            if (!existing) {
                records.set(identityKey, {
                    identityKey,
                    spriteId: variant.id,
                    familyKey: family.key,
                    name: variant.name,
                    variant: variant.variant,
                    introducedSeasonId: seasonId,
                    appearances: [{ seasonId, firstSeenAt: now, lastSeenAt: now }]
                });
                continue;
            }

            existing.familyKey = family.key;
            existing.name = variant.name;
            existing.variant = variant.variant;

            const appearance = existing.appearances.find(item => item.seasonId === seasonId);
            if (appearance) {
                if (now < appearance.firstSeenAt) appearance.firstSeenAt = now;
                if (now > appearance.lastSeenAt) appearance.lastSeenAt = now;
            } else {
                existing.appearances.push({ seasonId, firstSeenAt: now, lastSeenAt: now });
            }

            const earliestAppearance = [...existing.appearances].sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt))[0];
            if (earliestAppearance) existing.introducedSeasonId = earliestAppearance.seasonId;
        }
    }

    return {
        schemaVersion: 1,
        records: [...records.values()].sort((a, b) => a.spriteId - b.spriteId || a.identityKey.localeCompare(b.identityKey))
    };
}

/**
 * Removes history seasons that were not backed by a trusted snapshot. This is
 * intentionally conservative: an old migrated record must not invent an
 * introduction season from an unverified catalog merge.
 */
export function sanitizeSpriteHistory(history: SpriteHistoryFile, trustedSeasonIds: Set<string>): SpriteHistoryFile {
    const records = history.records.flatMap(record => {
        const appearances = record.appearances.filter(appearance => trustedSeasonIds.has(appearance.seasonId));
        if (appearances.length === 0) return [];
        const firstAppearance = [...appearances].sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt))[0];
        return [{
            ...record,
            introducedSeasonId: firstAppearance.seasonId,
            appearances
        }];
    });
    return { schemaVersion: 1, records };
}

export function mergeSpriteHistories(left: SpriteHistoryFile, right: SpriteHistoryFile): SpriteHistoryFile {
    const records = new Map(left.records.map(record => [record.identityKey, { ...record, appearances: [...record.appearances] }]));
    for (const incoming of right.records) {
        const existing = records.get(incoming.identityKey);
        if (!existing) {
            records.set(incoming.identityKey, { ...incoming, appearances: [...incoming.appearances] });
            continue;
        }
        for (const appearance of incoming.appearances) {
            const current = existing.appearances.find(item => item.seasonId === appearance.seasonId);
            if (!current) existing.appearances.push({ ...appearance });
            else {
                if (appearance.firstSeenAt < current.firstSeenAt) current.firstSeenAt = appearance.firstSeenAt;
                if (appearance.lastSeenAt > current.lastSeenAt) current.lastSeenAt = appearance.lastSeenAt;
            }
        }
        const earliest = [...existing.appearances].sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt))[0];
        if (earliest) existing.introducedSeasonId = earliest.seasonId;
    }
    return { schemaVersion: 1, records: [...records.values()].sort((a, b) => a.spriteId - b.spriteId || a.identityKey.localeCompare(b.identityKey)) };
}

export function applySpriteHistory(data: SpriteDataFile, history: SpriteHistoryFile): SpriteDataFile {
    const records = new Map(history.records.map(record => [record.identityKey, record]));
    return {
        ...data,
        families: data.families.map(family => ({
            ...family,
            variants: family.variants.map(variant => {
                const record = records.get(spriteHistoryIdentity(family, variant));
                const fallbackSeasonId = data.seasonContext?.id;
                return {
                    ...variant,
                    introducedSeasonId: record?.introducedSeasonId || fallbackSeasonId,
                    availableSeasonIds: record
                        ? Array.from(new Set(record.appearances.map(appearance => appearance.seasonId)))
                        : fallbackSeasonId ? [fallbackSeasonId] : []
                };
            })
        }))
    };
}

/** Temporary artwork is not a released sprite, even when the source assigned it an ID. */
export function hasReleasedSpriteArtwork(variant: Pick<SpriteVariant, "imageUrl">): boolean {
    return !!variant.imageUrl && !/(?:^|\/)tmp_[^/]+(?:\.[^/]*)?$/i.test(variant.imageUrl);
}

/** Retains prior-season sprites while preferring released artwork over competing placeholders. */
export function mergeSpriteCatalog(previous: SpriteDataFile | null, latest: SpriteDataFile): SpriteDataFile {
    if (!previous) return latest;
    const releasedIds = new Set(previous.families.flatMap(family => family.variants
        .filter(hasReleasedSpriteArtwork)
        .map(variant => variant.id)));
    // Older archives contain tmp_ cards whose IDs were later reused by real
    // sprites. Resolve those placeholders before ID deduplication; hiding them
    // only after the merge would also remove the released sprites they replaced.
    const latestFamilies = latest.families
        .map(family => ({
            ...family,
            variants: family.variants.filter(variant => hasReleasedSpriteArtwork(variant) || !releasedIds.has(variant.id))
        }))
        .filter(family => family.variants.length > 0);
    const latestIds = new Set(latestFamilies.flatMap(family => family.variants.map(variant => variant.id)));
    // The catalog schema requires globally unique variant IDs. If the source
    // ever reuses an ID in a different family, prefer the newly scraped
    // variant everywhere instead of creating a merged catalog that cannot be
    // validated or addressed reliably by the Discord UI.
    const families = new Map(
        previous.families
            .map(family => [
                family.key,
                { ...family, variants: family.variants.filter(variant => !latestIds.has(variant.id)) }
            ] as const)
            .filter(([, family]) => family.variants.length > 0)
    );

    for (const latestFamily of latestFamilies) {
        const existing = families.get(latestFamily.key);
        if (!existing) {
            families.set(latestFamily.key, { ...latestFamily, variants: [...latestFamily.variants] });
            continue;
        }
        families.set(latestFamily.key, { ...latestFamily, variants: [...existing.variants, ...latestFamily.variants] });
    }

    const mergedFamilies = [...families.values()];
    return {
        ...latest,
        totalSprites: mergedFamilies.reduce((total, family) => total + family.variants.length, 0),
        totalLevels: mergedFamilies.reduce((total, family) => total + family.variants.length, 0),
        families: mergedFamilies
    };
}

export function stableSpriteDataJson(data: SpriteDataFile): string {
    return JSON.stringify({
        ...data,
        contentFingerprint: spriteDataContentFingerprint(data)
    }, null, 2) + "\n";
}
