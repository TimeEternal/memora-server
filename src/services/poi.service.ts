/**
 * High-Accuracy Scenic Spot & Landmark POI Resolver (Zero API Key).
 *
 * Strategy:
 * 1. Validate coordinates (reject NaN, out-of-range, Null Island 0,0) and strip numeric codes like "0571".
 * 2. Primary Landmark Source: Chinese Wikipedia Geosearch API (zh.wikipedia.org/w/api.php)
 *    - Returns iconic scenic spots, temples, museums, towers, parks, historic sites in ~250ms
 *    - Naturally excludes random elementary schools, alleys, and raw street numbers!
 *    - Converts Traditional Chinese Wikipedia titles to Simplified Chinese via variant=zh-cn!
 * 3. Secondary Fallback: Nominatim Reverse (filtered strictly against schools/streets/hutongs/alleys).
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
  source: "wikipedia_geo" | "nominatim" | "fallback";
}

function cleanStreetAddress(raw: string): string {
  const s = raw.trim().replace(/^中国/, "");
  if (!s || /^\d+$/.test(s)) {
    return "";
  }
  return s;
}

function isNonLandmarkNoise(name: string): boolean {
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
  // Reject Wikipedia historical news/event articles geolocated near landmarks (e.g. "2014年跨年夜...踩踏事件")
  if (/(事件|事故|惨案|火灾|战争|起义|战役|运动|遇袭|\d{4}年)/.test(s)) {
    return true;
  }
  return false;
}

function inferPoiCategoryFromName(name: string): { category: PoiCategory; bonus: number } {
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

interface WikiGeoItem {
  pageid?: number;
  title?: string;
  dist?: number;
}

async function queryWikipediaGeosearch(lat: number, lng: number): Promise<PoiCandidate[]> {
  // variant=zh-cn automatically converts Traditional titles (雷峰塔/靈隱寺/故宮) into clean Simplified Chinese!
  const url =
    `https://zh.wikipedia.org/w/api.php?action=query&list=geosearch&gscoord=${lat}|${lng}&gsradius=900&gslimit=10&variant=zh-cn&format=json`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3200);
  try {
    const resp = await fetch(url, {
      method: "GET",
      headers: {
        "User-Agent": "MemoraBot/0.3 (https://github.com/TimeEternal/memora-server)",
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!resp.ok) {
      return [];
    }
    const data = (await resp.json()) as {
      query?: { geosearch?: WikiGeoItem[] };
    };
    const items = data.query?.geosearch ?? [];
    const results: PoiCandidate[] = [];
    const seen = new Set<string>();

    for (const item of items) {
      // Remove disambiguation parens like "雷峰塔 (杭州)" -> "雷峰塔"
      const rawTitle = (item.title ?? "").replace(/\s*[（(][^）)]*[）)]\s*$/g, "").trim();
      if (!rawTitle || seen.has(rawTitle) || isNonLandmarkNoise(rawTitle)) {
        continue;
      }
      seen.add(rawTitle);
      const dist = Math.round(typeof item.dist === "number" ? item.dist : 300);
      const cls = inferPoiCategoryFromName(rawTitle);
      // Closer iconic landmarks score highest
      const proximityScore = Math.max(0, 60 - dist / 14);
      const score = Math.round(100 + cls.bonus + proximityScore);
      results.push({
        name: rawTitle,
        category: cls.category,
        distanceMeters: dist,
        score,
      });
    }

    return results.sort((a, b) => b.score - a.score).slice(0, 5);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function queryNominatimReverse(
  lat: number,
  lng: number
): Promise<{ name: string; district: string; fullAddress: string } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2800);
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=jsonv2&zoom=17&accept-language=zh-CN`;
    const resp = await fetch(url, {
      method: "GET",
      headers: {
        "User-Agent": "MemoraBot/0.3 (https://github.com/TimeEternal/memora-server)",
      },
      signal: controller.signal,
    });
    if (!resp.ok) {
      return null;
    }
    const data = (await resp.json()) as {
      name?: string;
      display_name?: string;
      address?: Record<string, string>;
    };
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
    const streetParts = [addr.city, district, addr.road, addr.house_number].filter(Boolean);
    return {
      name: landmark.trim(),
      district: district.trim(),
      fullAddress: streetParts.join("") || (data.display_name ?? ""),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveScenicPoi(input: {
  latitude: number;
  longitude: number;
  rawAddress?: string;
  rawDistrict?: string;
}): Promise<ResolvedPoiResult> {
  const { latitude, longitude } = input;
  const fallbackStreet = cleanStreetAddress(input.rawAddress ?? "");
  const fallbackDistrict = cleanStreetAddress(input.rawDistrict ?? "");

  // Boundary guard: invalid coordinates or Null Island (0, 0)
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180 ||
    (Math.abs(latitude) < 0.0001 && Math.abs(longitude) < 0.0001)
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

  // Run fast zh.wikipedia geosearch AND Nominatim reverse IN PARALLEL (~300ms total!)
  const [wikiCandidates, nomResult] = await Promise.all([
    queryWikipediaGeosearch(latitude, longitude),
    queryNominatimReverse(latitude, longitude),
  ]);

  const streetAddress = fallbackStreet || cleanStreetAddress(nomResult?.fullAddress ?? "");
  const district = fallbackDistrict || cleanStreetAddress(nomResult?.district ?? "") || "照片定位";

  if (wikiCandidates.length > 0) {
    const top = wikiCandidates[0];
    return {
      poiName: top.name,
      poiCategory: top.category,
      businessDistrict: top.category === "scenic" || top.category === "park" ? top.name : district,
      streetAddress,
      isLandmark: true,
      nearbyCandidates: wikiCandidates.slice(0, 4),
      source: "wikipedia_geo",
    };
  }

  if (nomResult && nomResult.name.length >= 2 && !isNonLandmarkNoise(nomResult.name)) {
    return {
      poiName: nomResult.name,
      poiCategory: "scenic",
      businessDistrict: district,
      streetAddress,
      isLandmark: true,
      nearbyCandidates: [
        {
          name: nomResult.name,
          category: "scenic",
          distanceMeters: 0,
          score: 80,
        },
      ],
      source: "nominatim",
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
}
