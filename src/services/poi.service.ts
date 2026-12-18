/**
 * Nearby Scenic Spot & Landmark POI Resolver (Zero API Key).
 *
 * Solves the classic mobile reverse-geocoding pain point:
 * Phone GPS reverse geocoders return raw postal street numbers ("上城区xx弄xx号"),
 * whereas human memory anchors on iconic landmarks & POIs ("雷峰塔", "灵隐寺", "西湖银泰in77").
 *
 * Strategy:
 * 1. Validate coordinates (reject NaN, out-of-range, Null Island 0,0).
 * 2. Query OpenStreetMap Overpass API within 450m for named POIs (scenic/tourism/historic/park/mall/dining)
 *    with fast timeout + Nominatim POI fallback.
 * 3. Rank candidates by human memorability weight (scenic landmark > historic/park > museum > mall > dining)
 *    combined with proximity (Haversine distance).
 * 4. Return top landmark name, category, district, original streetAddress (kept as subtitle),
 *    and top 3 nearby landmark candidates so user can 1-tap switch if two spots are adjacent.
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
  source: "overpass" | "nominatim" | "fallback";
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return Math.round(6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function classifyOsmTags(tags: Record<string, string>): { category: PoiCategory; weight: number } | null {
  const tourism = tags.tourism ?? "";
  const historic = tags.historic ?? "";
  const leisure = tags.leisure ?? "";
  const amenity = tags.amenity ?? "";
  const shop = tags.shop ?? "";
  const natural = tags.natural ?? "";

  if (
    tourism === "attraction" ||
    tourism === "viewpoint" ||
    tourism === "theme_park" ||
    tourism === "zoo" ||
    historic === "monument" ||
    historic === "memorial" ||
    historic === "castle" ||
    historic === "ruins" ||
    historic === "archaeological_site" ||
    amenity === "place_of_worship"
  ) {
    return { category: "scenic", weight: 100 };
  }
  if (tourism === "museum" || tourism === "gallery" || tourism === "artwork") {
    return { category: "museum", weight: 92 };
  }
  if (leisure === "park" || leisure === "garden" || leisure === "nature_reserve" || natural === "water" || natural === "peak") {
    return { category: "park", weight: 86 };
  }
  if (shop === "mall" || shop === "department_store") {
    return { category: "mall", weight: 80 };
  }
  if (amenity === "university" || amenity === "college" || amenity === "library") {
    return { category: "campus", weight: 76 };
  }
  if (amenity === "hospital" || amenity === "clinic") {
    return { category: "hospital", weight: 74 };
  }
  if (amenity === "restaurant" || amenity === "cafe" || amenity === "fast_food") {
    return { category: "dining", weight: 65 };
  }
  if (amenity === "parking") {
    return { category: "parking", weight: 55 };
  }
  return null;
}

function pickChineseName(tags: Record<string, string>): string {
  const raw = tags["name:zh"] || tags["name:zh-Hans"] || tags["name:zh-CN"] || tags.name || "";
  const cleaned = raw.trim();
  if (!cleaned || /^\d+$/.test(cleaned) || cleaned.length < 2) {
    return "";
  }
  return cleaned;
}

function cleanStreetAddress(raw: string): string {
  const s = raw.trim().replace(/^中国/, "");
  if (!s || /^\d+$/.test(s)) {
    return "";
  }
  return s;
}

function isPureStreetNumber(name: string): boolean {
  return /(路|街|巷|弄|道|胡同)\d+号?/.test(name) || /^\d+$/.test(name);
}

interface OverpassElement {
  lat?: number;
  lon?: number;
  center?: { lat?: number; lon?: number };
  tags?: Record<string, string>;
}

async function queryOverpassPois(lat: number, lng: number): Promise<PoiCandidate[]> {
  // Search 450m radius for iconic scenic, historic, park, mall, and dining POIs
  const ql = `[out:json][timeout:4];(nwr(around:450,${lat},${lng})["tourism"]["name"];nwr(around:450,${lat},${lng})["historic"]["name"];nwr(around:450,${lat},${lng})["leisure"~"park|garden|nature_reserve"]["name"];nwr(around:450,${lat},${lng})["amenity"~"place_of_worship|hospital|university|library"]["name"];nwr(around:350,${lat},${lng})["shop"~"mall|department_store"]["name"];nwr(around:200,${lat},${lng})["amenity"~"restaurant|cafe"]["name"];);out center 25;`;

  const endpoints = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
  ];

  for (const endpoint of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3800);
    try {
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "MemoraBot/0.3 (https://github.com/TimeEternal/memora-server)",
        },
        body: `data=${encodeURIComponent(ql)}`,
        signal: controller.signal,
      });
      if (!resp.ok) {
        continue;
      }
      const json = (await resp.json()) as { elements?: OverpassElement[] };
      const elements = json.elements ?? [];
      const byName = new Map<string, PoiCandidate>();

      for (const el of elements) {
        const tags = el.tags ?? {};
        const name = pickChineseName(tags);
        if (!name || isPureStreetNumber(name)) {
          continue;
        }
        const cls = classifyOsmTags(tags);
        if (!cls) {
          continue;
        }
        const elLat = el.lat ?? el.center?.lat;
        const elLng = el.lon ?? el.center?.lon;
        const dist =
          typeof elLat === "number" && typeof elLng === "number"
            ? haversineMeters(lat, lng, elLat, elLng)
            : 250;

        // Higher score for closer + more iconic (scenic/museum/park beat random small shop)
        const hasZh = /[\u4e00-\u9fa5]/.test(name) ? 18 : 0;
        const proximityBonus = Math.max(0, 45 - dist / 10);
        const wikidataBonus = tags.wikidata || tags.wikipedia ? 24 : 0;
        const score = Math.round(cls.weight + hasZh + proximityBonus + wikidataBonus);

        const prev = byName.get(name);
        if (!prev || score > prev.score) {
          byName.set(name, {
            name,
            category: cls.category,
            distanceMeters: dist,
            score,
          });
        }
      }

      const ranked = Array.from(byName.values()).sort((a, b) => b.score - a.score);
      if (ranked.length > 0) {
        return ranked.slice(0, 5);
      }
    } catch {
      continue;
    } finally {
      clearTimeout(timer);
    }
  }
  return [];
}

async function queryNominatimPoi(
  lat: number,
  lng: number
): Promise<{ name: string; district: string; fullAddress: string } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3200);
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=jsonv2&zoom=18&accept-language=zh-CN`;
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
      addr.amenity ||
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

  // Run Overpass nearby landmark search AND Nominatim reverse in parallel for speed!
  const [overpassCandidates, nomResult] = await Promise.all([
    queryOverpassPois(latitude, longitude),
    queryNominatimPoi(latitude, longitude),
  ]);

  const streetAddress = fallbackStreet || cleanStreetAddress(nomResult?.fullAddress ?? "");
  const district = fallbackDistrict || cleanStreetAddress(nomResult?.district ?? "") || "照片定位";

  if (overpassCandidates.length > 0) {
    const top = overpassCandidates[0];
    return {
      poiName: top.name,
      poiCategory: top.category,
      businessDistrict: top.category === "scenic" || top.category === "park" ? top.name : district,
      streetAddress,
      isLandmark: true,
      nearbyCandidates: overpassCandidates.slice(0, 4),
      source: "overpass",
    };
  }

  if (nomResult && nomResult.name.length >= 2 && !isPureStreetNumber(nomResult.name)) {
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
