import { fetchJsonWithTimeout, MEMORA_BOT_UA, type FetchLike } from "../utils/http.js";
import { LruTtlCache, type LruCacheStats } from "../utils/lru-cache.js";

/**
 * High-Accuracy Scenic Spot & Landmark POI Resolver (Zero API Key).
 *
 * Strategy:
 * 1. Validate coordinates (reject NaN, out-of-range, Null Island 0,0) and strip numeric codes like "0571".
 * 2. Warm-Lambda bounded LRU+TTL cache (~11m 4-decimal coordinate grid) with singleflight coalescing.
 * 3. Pluggable landmark & reverse-geocoding provider adapters:
 *    - Primary Landmark Source: Chinese Wikipedia Geosearch API (zh.wikipedia.org/w/api.php, variant=zh-cn)
 *    - Secondary Reverse Geocoder: Nominatim Reverse (filtered strictly against schools/streets/hutongs/alleys).
 */

export type PoiCategory =
  | "scenic"
  | "park"
  | "museum"
  | "mall"
  | "dining"
  | "hospital"
  | "parking"
  | "campus"
  | "street";

export type PoiSource = "wikipedia_geo" | "nominatim" | "fallback" | (string & {});

export interface PoiCandidate {
  name: string;
  category: PoiCategory;
  distanceMeters: number;
  score: number;
}

export interface ResolvedPoiResult {
  poiName: string;
  poiCategory: PoiCategory;
  businessDistrict: string;
  streetAddress: string;
  isLandmark: boolean;
  nearbyCandidates: PoiCandidate[];
  source: PoiSource;
}

export interface WikiGeoItem {
  pageid?: number;
  title?: string;
  dist?: number;
}

export interface NominatimReversePayload {
  name?: string;
  display_name?: string;
  address?: Record<string, string>;
}

export interface ReverseGeocodeInfo {
  name: string;
  district: string;
  fullAddress: string;
}

export interface LandmarkProvider {
  readonly sourceId: PoiSource;
  searchLandmarks(lat: number, lng: number, fetchImpl: FetchLike): Promise<PoiCandidate[]>;
}

export interface ReverseGeocodeProvider {
  readonly sourceId: PoiSource;
  reverseGeocode(lat: number, lng: number, fetchImpl: FetchLike): Promise<ReverseGeocodeInfo | null>;
}

export interface PoiLookupOptions {
  fetchImpl?: FetchLike;
  cache?: LruTtlCache<string, ResolvedPoiResult> | null;
  landmarkProvider?: LandmarkProvider;
  reverseProvider?: ReverseGeocodeProvider;
}

const WIKI_GEO_TIMEOUT_MS = 3200;
const WIKI_GEO_RADIUS_METERS = 900;
const WIKI_GEO_CANDIDATE_LIMIT = 10;
const NOMINATIM_TIMEOUT_MS = 2800;
const NULL_ISLAND_EPSILON_DEG = 0.0001;
const POI_CACHE_MAX_ENTRIES = 512;
const POI_CACHE_TTL_MS = 30 * 60_000; // 30 minutes across warm Lambda invocations
const DEFAULT_LANDMARK_DIST_METERS = 300;
const MAX_RANKED_CANDIDATES = 5;
const MAX_NEARBY_CANDIDATES = 4;

const sharedPoiCache = new LruTtlCache<string, ResolvedPoiResult>({
  maxEntries: POI_CACHE_MAX_ENTRIES,
  defaultTtlMs: POI_CACHE_TTL_MS,
});

export function clearPoiResolverCache(): void {
  sharedPoiCache.clear();
}

export function getPoiResolverCacheStats(): LruCacheStats {
  return sharedPoiCache.stats();
}

export function cleanStreetAddress(raw: string): string {
  const s = raw.trim().replace(/^中国/, "");
  if (!s || /^\d+$/.test(s)) {
    return "";
  }
  return s;
}

export function isNonLandmarkNoise(name: string): boolean {
  const s = name.trim();
  if (s.length < 2 || /^\d+$/.test(s)) {
    return true;
  }
  // Reject street numbers, hutongs, alleys, elementary schools, subdistricts, metro exits
  if (/(路|街|巷|弄|道|胡同|条)\d*号?$/.test(s)) {
    return true;
  }
  if (/(小学|中学|幼儿园|街道办事处|居委会|社区|派出所|政府|区$|市$|省$)/.test(s)) {
    return true;
  }
  // Reject Wikipedia historical news/event articles geolocated near landmarks
  if (/(事件|事故|惨案|火灾|战争|起义|战役|运动|遇袭|\d{4}年)/.test(s)) {
    return true;
  }
  return false;
}

export function inferPoiCategoryFromName(name: string): { category: PoiCategory; bonus: number } {
  if (/(塔|寺|庙|宫|殿|楼|阁|坛|陵|景区|风景区|遗址|纪念馆|故居|古镇|长城|外滩|断桥|飞来峰|西湖|故宫|天安门)/.test(name)) {
    return { category: "scenic", bonus: 40 };
  }
  if (/(博物|美术馆|艺术馆|展览馆|科技馆)/.test(name)) {
    return { category: "museum", bonus: 32 };
  }
  if (/(公园|湿地|广场|植物园|动物园|湖|山|岛|湾)/.test(name)) {
    return { category: "park", bonus: 26 };
  }
  if (/(银泰|万象城|广场|中心|购物|商城|大厦)/.test(name)) {
    return { category: "mall", bonus: 18 };
  }
  if (/(大学|学院|图书馆)/.test(name)) {
    return { category: "campus", bonus: 15 };
  }
  if (/(医院)/.test(name)) {
    return { category: "hospital", bonus: 12 };
  }
  return { category: "scenic", bonus: 10 };
}

export function rankWikipediaCandidates(items: WikiGeoItem[]): PoiCandidate[] {
  const results: PoiCandidate[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    // Remove disambiguation parens like "雷峰塔 (杭州)" -> "雷峰塔"
    const rawTitle = (item.title ?? "").replace(/\s*[（(][^）)]*[）)]\s*$/g, "").trim();
    if (!rawTitle || seen.has(rawTitle) || isNonLandmarkNoise(rawTitle)) {
      continue;
    }
    seen.add(rawTitle);
    const dist = Math.round(
      typeof item.dist === "number" && Number.isFinite(item.dist)
        ? item.dist
        : DEFAULT_LANDMARK_DIST_METERS
    );
    const cls = inferPoiCategoryFromName(rawTitle);
    const proximityScore = Math.max(0, 60 - dist / 14);
    const score = Math.round(100 + cls.bonus + proximityScore);
    results.push({
      name: rawTitle,
      category: cls.category,
      distanceMeters: dist,
      score,
    });
  }

  return results.sort((a, b) => b.score - a.score).slice(0, MAX_RANKED_CANDIDATES);
}

export function parseNominatimReverse(
  data: NominatimReversePayload | null
): ReverseGeocodeInfo | null {
  if (!data) return null;
  const addr = data.address ?? {};
  const landmark =
    addr.tourism ||
    addr.historic ||
    addr.attraction ||
    addr.leisure ||
    addr.shop ||
    data.name ||
    "";
  const district = addr.city_district || addr.suburb || addr.county || addr.city || "";
  const rawStreetParts = [addr.city, district, addr.road, addr.house_number].filter(
    (part): part is string => Boolean(part && part.trim())
  );
  const dedupedStreetParts = rawStreetParts.filter(
    (part, idx) => idx === 0 || part !== rawStreetParts[idx - 1]
  );
  return {
    name: landmark.trim(),
    district: district.trim(),
    fullAddress: dedupedStreetParts.join("") || (data.display_name ?? ""),
  };
}

export const wikipediaLandmarkProvider: LandmarkProvider = {
  sourceId: "wikipedia_geo",
  async searchLandmarks(lat: number, lng: number, fetchImpl: FetchLike): Promise<PoiCandidate[]> {
    const url =
      `https://zh.wikipedia.org/w/api.php?action=query&list=geosearch&gscoord=${lat}|${lng}&gsradius=${WIKI_GEO_RADIUS_METERS}&gslimit=${WIKI_GEO_CANDIDATE_LIMIT}&variant=zh-cn&format=json`;
    const data = await fetchJsonWithTimeout<{ query?: { geosearch?: WikiGeoItem[] } }>(
      url,
      WIKI_GEO_TIMEOUT_MS,
      { "User-Agent": MEMORA_BOT_UA, Accept: "application/json" },
      fetchImpl
    );
    return rankWikipediaCandidates(data?.query?.geosearch ?? []);
  },
};

export const nominatimReverseProvider: ReverseGeocodeProvider = {
  sourceId: "nominatim",
  async reverseGeocode(
    lat: number,
    lng: number,
    fetchImpl: FetchLike
  ): Promise<ReverseGeocodeInfo | null> {
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=jsonv2&zoom=17&accept-language=zh-CN`;
    const data = await fetchJsonWithTimeout<NominatimReversePayload>(
      url,
      NOMINATIM_TIMEOUT_MS,
      { "User-Agent": MEMORA_BOT_UA, Accept: "application/json" },
      fetchImpl
    );
    return parseNominatimReverse(data);
  },
};

function buildPoiGridCacheKey(
  lat: number,
  lng: number,
  fallbackStreet: string,
  fallbackDistrict: string
): string {
  // 4 decimal places (~11m resolution) groups burst photos taken at the same scenic spot
  return `${lat.toFixed(4)},${lng.toFixed(4)}|${fallbackStreet}|${fallbackDistrict}`;
}

export async function resolveScenicPoi(
  input: {
    latitude: number;
    longitude: number;
    rawAddress?: string;
    rawDistrict?: string;
  },
  options: PoiLookupOptions = {}
): Promise<ResolvedPoiResult> {
  const { latitude, longitude } = input;
  const fallbackStreet = cleanStreetAddress(input.rawAddress ?? "");
  const fallbackDistrict = cleanStreetAddress(input.rawDistrict ?? "");

  // Boundary guard: invalid coordinates or Null Island (0, 0)
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180 ||
    (Math.abs(latitude) < NULL_ISLAND_EPSILON_DEG &&
      Math.abs(longitude) < NULL_ISLAND_EPSILON_DEG)
  ) {
    return {
      poiName: fallbackStreet || "未知位置",
      poiCategory: "street",
      businessDistrict: fallbackDistrict || "未知区域",
      streetAddress: fallbackStreet,
      isLandmark: false,
      nearbyCandidates: [],
      source: "fallback",
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const landmarkProvider = options.landmarkProvider ?? wikipediaLandmarkProvider;
  const reverseProvider = options.reverseProvider ?? nominatimReverseProvider;
  const usesCustomProviders =
    options.fetchImpl !== undefined ||
    options.landmarkProvider !== undefined ||
    options.reverseProvider !== undefined;
  const activeCache =
    options.cache !== undefined ? options.cache : usesCustomProviders ? null : sharedPoiCache;

  const executeLookup = async (): Promise<ResolvedPoiResult> => {
    // Run primary landmark geosearch and reverse geocoder concurrently
    const [landmarkCandidates, reverseResult] = await Promise.all([
      landmarkProvider.searchLandmarks(latitude, longitude, fetchImpl),
      reverseProvider.reverseGeocode(latitude, longitude, fetchImpl),
    ]);

    const streetAddress = fallbackStreet || cleanStreetAddress(reverseResult?.fullAddress ?? "");
    const district =
      fallbackDistrict || cleanStreetAddress(reverseResult?.district ?? "") || "照片定位";

    if (landmarkCandidates.length > 0) {
      const top = landmarkCandidates[0];
      return {
        poiName: top.name,
        poiCategory: top.category,
        businessDistrict:
          top.category === "scenic" || top.category === "park" ? top.name : district,
        streetAddress,
        isLandmark: true,
        nearbyCandidates: landmarkCandidates.slice(0, MAX_NEARBY_CANDIDATES),
        source: landmarkProvider.sourceId,
      };
    }

    if (
      reverseResult &&
      reverseResult.name.length >= 2 &&
      !isNonLandmarkNoise(reverseResult.name)
    ) {
      const inferred = inferPoiCategoryFromName(reverseResult.name);
      return {
        poiName: reverseResult.name,
        poiCategory: inferred.category,
        businessDistrict: district,
        streetAddress,
        isLandmark: true,
        nearbyCandidates: [
          {
            name: reverseResult.name,
            category: inferred.category,
            distanceMeters: 0,
            score: 80,
          },
        ],
        source: reverseProvider.sourceId,
      };
    }

    return {
      poiName: streetAddress || `${latitude.toFixed(4)}°, ${longitude.toFixed(4)}°`,
      poiCategory: "street",
      businessDistrict: district,
      streetAddress,
      isLandmark: false,
      nearbyCandidates: [],
      source: "fallback",
    };
  };

  if (!activeCache) {
    return executeLookup();
  }

  const cacheKey = buildPoiGridCacheKey(latitude, longitude, fallbackStreet, fallbackDistrict);
  return activeCache.getOrLoad(cacheKey, executeLookup);
}
