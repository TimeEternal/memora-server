export type MemoryCategory =
  | "coupon"
  | "dining"
  | "parking"
  | "pickup"
  | "notice"
  | "order"
  | "reference"
  | "travel"
  | "medical"
  | "ticket"
  | "recipe"
  | "other";

export interface MemoryCategorySpec {
  readonly id: MemoryCategory;
  readonly aliases: readonly string[];
  readonly keywordPattern?: RegExp;
  readonly defaultMotivationTag: string;
  readonly sceneSearchSuffix: string;
}

export interface CategoryMatchableMemory {
  title: string;
  userNote: string;
  aiFields?: { category?: string; implicitTags?: string[] } | null;
  userFields?: { category?: string; implicitTags?: string[] } | null;
}

/**
 * Single declarative registry for all memory card categories.
 * Adding a new memory card type only requires appending one spec entry here
 * instead of touching prompts, parsers, search aliases, and web-image suffixes separately.
 */
export const MEMORY_CATEGORY_SPECS: readonly MemoryCategorySpec[] = [
  {
    id: "coupon",
    aliases: ["coupon", "券", "团购", "优惠券"],
    keywordPattern: /团购|优惠券|代金券|券码|核销/,
    defaultMotivationTag: "到期前预约",
    sceneSearchSuffix: " 实拍",
  },
  {
    id: "dining",
    aliases: ["dining", "food", "探店", "餐厅", "吃", "美食"],
    keywordPattern:
      /火锅|烧烤|烧肉|烤肉|餐厅|咖啡|奶茶|好吃|想吃|去吃|面馆|日料|湘菜|川菜|粤菜|海底捞|外婆家|新白鹿|烤鱼|拉面|寿司/,
    defaultMotivationTag: "想吃探店",
    sceneSearchSuffix: " 美食 菜品 实拍",
  },
  {
    id: "parking",
    aliases: ["parking", "车位", "停车"],
    keywordPattern: /停车|车位|车库/,
    defaultMotivationTag: "停车防忘",
    sceneSearchSuffix: " 地下车库",
  },
  {
    id: "pickup",
    aliases: ["pickup", "快递", "取件"],
    keywordPattern: /取件|快递|驿站|丰巢/,
    defaultMotivationTag: "临时取件",
    sceneSearchSuffix: " 实拍",
  },
  {
    id: "travel",
    aliases: ["travel", "攻略", "旅游"],
    keywordPattern: /旅游|攻略|景点|大理|云南|西湖|海边|民宿|酒店|三亚|新疆/,
    defaultMotivationTag: "出行想去",
    sceneSearchSuffix: " 风景 实拍",
  },
  {
    id: "medical",
    aliases: ["medical", "复查", "医院"],
    keywordPattern: /医院|复查|门诊|体检/,
    defaultMotivationTag: "复查提醒",
    sceneSearchSuffix: " 实拍",
  },
  {
    id: "ticket",
    aliases: ["ticket", "门票", "演出"],
    keywordPattern: /门票|演唱会|检票|电影票/,
    defaultMotivationTag: "出行凭证",
    sceneSearchSuffix: " 实拍",
  },
  {
    id: "recipe",
    aliases: ["recipe", "菜谱", "食谱"],
    keywordPattern: /菜谱|食谱|做法|食材/,
    defaultMotivationTag: "下厨参考",
    sceneSearchSuffix: " 美食 菜品 实拍",
  },
  {
    id: "reference",
    aliases: ["reference", "装修", "参考"],
    keywordPattern: /书桌|装修|沙发|家具|灯具/,
    defaultMotivationTag: "买前比价",
    sceneSearchSuffix: " 实拍",
  },
  {
    id: "notice",
    aliases: ["notice", "通知", "提醒"],
    defaultMotivationTag: "待办提醒",
    sceneSearchSuffix: " 实拍",
  },
  {
    id: "order",
    aliases: ["order", "订单", "购物"],
    defaultMotivationTag: "售后质保",
    sceneSearchSuffix: " 实拍",
  },
  {
    id: "other",
    aliases: ["other", "其他"],
    defaultMotivationTag: "随手记事",
    sceneSearchSuffix: " 实拍",
  },
];

const SPEC_BY_ID = new Map<MemoryCategory, MemoryCategorySpec>();
const ALIAS_TO_CATEGORY = new Map<string, MemoryCategory>();

export const MEMORY_CATEGORY_IDS: readonly MemoryCategory[] = MEMORY_CATEGORY_SPECS.map(
  (spec) => spec.id
);

export const MEMORY_CATEGORY_PROMPT_UNION: string = MEMORY_CATEGORY_IDS.join(" | ");

// Fast-inference priority preserves dining > travel > parking > reference > others
const INFERENCE_ORDER: readonly MemoryCategory[] = [
  "dining",
  "travel",
  "parking",
  "reference",
  "pickup",
  "medical",
  "ticket",
  "recipe",
  "coupon",
];

for (const spec of MEMORY_CATEGORY_SPECS) {
  SPEC_BY_ID.set(spec.id, spec);
  for (const alias of spec.aliases) {
    ALIAS_TO_CATEGORY.set(alias.toLowerCase(), spec.id);
  }
}

export function isMemoryCategory(value: unknown): value is MemoryCategory {
  return typeof value === "string" && SPEC_BY_ID.has(value as MemoryCategory);
}

export function normalizeMemoryCategory(
  value: unknown,
  fallback: MemoryCategory = "other"
): MemoryCategory {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim().toLowerCase();
  if (SPEC_BY_ID.has(trimmed as MemoryCategory)) {
    return trimmed as MemoryCategory;
  }
  return ALIAS_TO_CATEGORY.get(trimmed) ?? fallback;
}

export function resolveCategoryAlias(prefix: string): MemoryCategory | undefined {
  return ALIAS_TO_CATEGORY.get(prefix.trim().toLowerCase());
}

export function inferCategoryFromText(text: string): MemoryCategory {
  for (const categoryId of INFERENCE_ORDER) {
    const spec = SPEC_BY_ID.get(categoryId);
    if (spec?.keywordPattern?.test(text)) {
      return categoryId;
    }
  }
  return "other";
}

export function matchesMemoryCategory(
  mem: CategoryMatchableMemory,
  targetCategory: string
): boolean {
  const normalizedTarget = targetCategory.toLowerCase();
  const effectiveCategory = (
    mem.userFields?.category ??
    mem.aiFields?.category ??
    ""
  ).toLowerCase();

  if (effectiveCategory === normalizedTarget) {
    return true;
  }

  const spec = SPEC_BY_ID.get(normalizedTarget as MemoryCategory);
  if (!spec?.keywordPattern) {
    return false;
  }

  const implicitTags = mem.userFields?.implicitTags ?? mem.aiFields?.implicitTags ?? [];
  const combined = `${mem.title} ${mem.userNote} ${implicitTags.join(" ")}`;
  return spec.keywordPattern.test(combined);
}

export function getCategorySceneSuffix(category: string): string {
  const spec = SPEC_BY_ID.get(category.trim().toLowerCase() as MemoryCategory);
  return spec?.sceneSearchSuffix ?? " 实拍";
}

export function getCategoryDefaultMotivationTag(category: string): string {
  const spec = SPEC_BY_ID.get(category.trim().toLowerCase() as MemoryCategory);
  return spec?.defaultMotivationTag ?? "随手记事";
}
