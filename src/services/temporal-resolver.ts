export interface ResolvedTemporalEvent {
  eventAt?: string;
  remindAt?: string;
  expireArchiveAt?: string;
  rawPhrase?: string;
  hasExplicitTime: boolean;
  isRelativeResolved: boolean;
}

const DEFAULT_TZ_OFFSET_MIN = 8 * 60; // Asia/Shanghai (+08:00)

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function getOffsetParts(ms: number, tzOffsetMin = DEFAULT_TZ_OFFSET_MIN): {
  year: number;
  month: number; // 0-11
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0=Sun..6=Sat
} {
  const shifted = new Date(ms + tzOffsetMin * 60 * 1000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    weekday: shifted.getUTCDay(),
  };
}

function buildOffsetMs(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  tzOffsetMin = DEFAULT_TZ_OFFSET_MIN
): number {
  return Date.UTC(year, month, day, hour, minute, second, 0) - tzOffsetMin * 60 * 1000;
}

function formatIsoWithOffset(ms: number, tzOffsetMin = DEFAULT_TZ_OFFSET_MIN): string {
  const p = getOffsetParts(ms, tzOffsetMin);
  const sign = tzOffsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(tzOffsetMin);
  const offH = pad2(Math.floor(abs / 60));
  const offM = pad2(abs % 60);
  return `${p.year}-${pad2(p.month + 1)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}${sign}${offH}:${offM}`;
}

function parseChineseNumber(raw: string): number {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return parseInt(trimmed, 10);
  }
  const map: Record<string, number> = {
    零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
    五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  };
  if (trimmed.length === 1) {
    return map[trimmed] ?? 0;
  }
  if (trimmed.startsWith("十") && trimmed.length === 2) {
    return 10 + (map[trimmed[1]] ?? 0);
  }
  if (trimmed.endsWith("十") && trimmed.length === 2) {
    return (map[trimmed[0]] ?? 0) * 10;
  }
  if (trimmed.length === 3 && trimmed[1] === "十") {
    return (map[trimmed[0]] ?? 0) * 10 + (map[trimmed[2]] ?? 0);
  }
  return 0;
}

function weekdayCharToIndex(ch: string): number {
  switch (ch) {
    case "一": return 1;
    case "二": return 2;
    case "三": return 3;
    case "四": return 4;
    case "五": return 5;
    case "六": return 6;
    case "日":
    case "天": return 0;
    default: return -1;
  }
}

function extractTimeOfDay(text: string): { hour: number; minute: number; explicit: boolean } | null {
  const hhmm = text.match(/(\d{1,2})\s*[:：]\s*(\d{2})/);
  if (hhmm) {
    const h = parseInt(hhmm[1], 10);
    const m = parseInt(hhmm[2], 10);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return { hour: h, minute: m, explicit: true };
    }
  }

  const cnTime = text.match(
    /(上午|早上|今早|明早|中午|下午|傍晚|晚上|今晚|明晚)?\s*([0-9一二两三四五六七八九十]{1,3})\s*点\s*(半|(\d{1,2})\s*分?)?/
  );
  if (cnTime) {
    const period = cnTime[1] ?? "";
    let h = parseChineseNumber(cnTime[2]);
    let m = 0;
    if (cnTime[3] === "半") {
      m = 30;
    } else if (cnTime[4]) {
      m = parseInt(cnTime[4], 10);
    }
    if (["下午", "傍晚", "晚上", "今晚", "明晚"].includes(period) && h >= 1 && h < 12) {
      h += 12;
    } else if (period === "中午" && h >= 1 && h <= 2) {
      h += 12;
    }
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return { hour: h, minute: m, explicit: true };
    }
  }

  if (text.includes("今晚") || text.includes("明晚") || text.includes("晚上") || text.includes("傍晚")) {
    return { hour: 19, minute: 0, explicit: false };
  }
  if (text.includes("今早") || text.includes("明早") || text.includes("早上") || text.includes("上午")) {
    return { hour: 9, minute: 0, explicit: false };
  }
  if (text.includes("中午")) {
    return { hour: 12, minute: 0, explicit: false };
  }
  if (text.includes("下午")) {
    return { hour: 14, minute: 0, explicit: false };
  }
  return null;
}

function computeExpireArchiveMs(eventMs: number, hasExplicitTime: boolean, tzOffsetMin = DEFAULT_TZ_OFFSET_MIN): number {
  const p = getOffsetParts(eventMs, tzOffsetMin);
  const endOfDayMs = buildOffsetMs(p.year, p.month, p.day, 23, 59, 59, tzOffsetMin);
  if (!hasExplicitTime) {
    return endOfDayMs;
  }
  const plus12h = eventMs + 12 * 60 * 60 * 1000;
  return Math.max(endOfDayMs, plus12h);
}

/**
 * Resolve relative or explicit Chinese date/time phrases into concrete ISO-8601
 * timestamps (`+08:00` by default) so stored memories never freeze as "下周一".
 */
export function resolveTemporalEvent(
  text: string,
  referenceMs = Date.now(),
  anchorEventIso?: string,
  tzOffsetMin = DEFAULT_TZ_OFFSET_MIN
): ResolvedTemporalEvent {
  const trimmed = text.trim();
  if (!trimmed) {
    return { hasExplicitTime: false, isRelativeResolved: false };
  }

  const ref = getOffsetParts(referenceMs, tzOffsetMin);
  const baseDayMs = buildOffsetMs(ref.year, ref.month, ref.day, 0, 0, 0, tzOffsetMin);
  const refMondayIdx = (ref.weekday + 6) % 7; // Mon=0..Sun=6
  const timeInfo = extractTimeOfDay(trimmed);

  // Advance reminder rule ("提前N天") anchored to anchorEventIso
  const advanceMatch = trimmed.match(/提前\s*([0-9一二两三四五六七八九十]{1,3})\s*天/);
  if (advanceMatch && anchorEventIso) {
    const anchorMs = Date.parse(anchorEventIso);
    if (!Number.isNaN(anchorMs)) {
      const advDays = Math.max(1, parseChineseNumber(advanceMatch[1]));
      const ap = getOffsetParts(anchorMs, tzOffsetMin);
      const rHour = timeInfo?.explicit ? timeInfo.hour : ap.hour >= 18 ? 19 : 9;
      const rMin = timeInfo?.explicit ? timeInfo.minute : 0;
      const remindMs = buildOffsetMs(ap.year, ap.month, ap.day - advDays, rHour, rMin, 0, tzOffsetMin);
      return {
        eventAt: formatIsoWithOffset(anchorMs, tzOffsetMin),
        remindAt: formatIsoWithOffset(remindMs, tzOffsetMin),
        expireArchiveAt: formatIsoWithOffset(computeExpireArchiveMs(anchorMs, true, tzOffsetMin), tzOffsetMin),
        rawPhrase: advanceMatch[0],
        hasExplicitTime: Boolean(timeInfo?.explicit),
        isRelativeResolved: true,
      };
    }
  }

  if (trimmed.includes("半小时后")) {
    const targetMs = referenceMs + 30 * 60 * 1000;
    return {
      eventAt: formatIsoWithOffset(targetMs, tzOffsetMin),
      remindAt: formatIsoWithOffset(targetMs, tzOffsetMin),
      expireArchiveAt: formatIsoWithOffset(computeExpireArchiveMs(targetMs, true, tzOffsetMin), tzOffsetMin),
      rawPhrase: "半小时后",
      hasExplicitTime: true,
      isRelativeResolved: true,
    };
  }
  const hoursMatch = trimmed.match(/([0-9一二两三四五六七八九十]{1,3})\s*个?小时后/);
  if (hoursMatch) {
    const hours = parseChineseNumber(hoursMatch[1]);
    if (hours > 0 && hours <= 240) {
      const targetMs = referenceMs + hours * 60 * 60 * 1000;
      return {
        eventAt: formatIsoWithOffset(targetMs, tzOffsetMin),
        remindAt: formatIsoWithOffset(targetMs, tzOffsetMin),
        expireArchiveAt: formatIsoWithOffset(computeExpireArchiveMs(targetMs, true, tzOffsetMin), tzOffsetMin),
        rawPhrase: hoursMatch[0],
        hasExplicitTime: true,
        isRelativeResolved: true,
      };
    }
  }

  let targetDayParts: { year: number; month: number; day: number } | null = null;
  let rawPhrase: string | undefined;
  let isRelative = false;
  let defaultHour = 9;
  let defaultMinute = 0;
  let treatAsDeadlineEndOfDay = false;

  const setOffsetDays = (delta: number) => {
    const p = getOffsetParts(baseDayMs + delta * 24 * 60 * 60 * 1000, tzOffsetMin);
    targetDayParts = { year: p.year, month: p.month, day: p.day };
  };

  // Explicit YYYY-MM-DD / YYYY/MM/DD / YYYY年M月D日
  const fullDateMatch = trimmed.match(/(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*日?/);
  if (fullDateMatch) {
    const y = parseInt(fullDateMatch[1], 10);
    const m = parseInt(fullDateMatch[2], 10);
    const d = parseInt(fullDateMatch[3], 10);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      targetDayParts = { year: y, month: m - 1, day: d };
      rawPhrase = fullDateMatch[0];
    }
  }

  // N months later
  if (!targetDayParts) {
    const monthsMatch = trimmed.match(/([0-9一二两三四五六七八九十]{1,3})\s*个?月后/);
    if (monthsMatch) {
      const months = parseChineseNumber(monthsMatch[1]);
      if (months > 0 && months <= 60) {
        const dt = getOffsetParts(buildOffsetMs(ref.year, ref.month + months, ref.day, 0, 0, 0, tzOffsetMin), tzOffsetMin);
        targetDayParts = { year: dt.year, month: dt.month, day: dt.day };
        rawPhrase = monthsMatch[0];
        isRelative = true;
      }
    }
  }

  // 下周X / 下周末 / bare 下周
  if (!targetDayParts) {
    const nextWeekDay = trimmed.match(/下个?周([一二三四五六日天])/);
    if (nextWeekDay) {
      const jsDay = weekdayCharToIndex(nextWeekDay[1]);
      const targetMonIdx = (jsDay + 6) % 7;
      setOffsetDays(7 - refMondayIdx + targetMonIdx);
      rawPhrase = nextWeekDay[0];
      isRelative = true;
      defaultHour = 10;
    } else if (trimmed.includes("下周末")) {
      setOffsetDays(7 - refMondayIdx + 5);
      rawPhrase = "下周末";
      isRelative = true;
      defaultHour = 10;
    } else if (/下个?周/.test(trimmed)) {
      setOffsetDays(7 - refMondayIdx);
      rawPhrase = "下周";
      isRelative = true;
      defaultHour = 9;
    }
  }

  // 本周X / 这周X / 本周末
  if (!targetDayParts) {
    const thisWeekDay = trimmed.match(/(?:本周|这周)([一二三四五六日天])/);
    if (thisWeekDay) {
      const jsDay = weekdayCharToIndex(thisWeekDay[1]);
      const targetMonIdx = (jsDay + 6) % 7;
      let delta = targetMonIdx - refMondayIdx;
      if (delta < 0) delta += 7;
      setOffsetDays(delta);
      rawPhrase = thisWeekDay[0];
      isRelative = true;
      defaultHour = 10;
    } else if (trimmed.includes("本周末") || trimmed.includes("这周末")) {
      const delta = Math.max(0, 5 - refMondayIdx);
      setOffsetDays(delta);
      rawPhrase = trimmed.includes("本周末") ? "本周末" : "这周末";
      isRelative = true;
      defaultHour = 10;
    }
  }

  // 大后天 / 后天 / 明天 / 今天
  if (!targetDayParts) {
    if (trimmed.includes("大后天")) {
      setOffsetDays(3);
      rawPhrase = "大后天";
      isRelative = true;
    } else if (trimmed.includes("后天")) {
      setOffsetDays(2);
      rawPhrase = "后天";
      isRelative = true;
    } else if (trimmed.includes("明天") || trimmed.includes("明早") || trimmed.includes("明晚")) {
      setOffsetDays(1);
      rawPhrase = trimmed.includes("明晚") ? "明晚" : trimmed.includes("明早") ? "明早" : "明天";
      isRelative = true;
      if (trimmed.includes("明晚")) defaultHour = 19;
    } else if (trimmed.includes("今天") || trimmed.includes("今早") || trimmed.includes("今晚")) {
      setOffsetDays(0);
      rawPhrase = trimmed.includes("今晚") ? "今晚" : trimmed.includes("今早") ? "今早" : "今天";
      isRelative = true;
      if (trimmed.includes("今晚")) defaultHour = 19;
    }
  }

  // N天后 / N天内 / 剩N天
  if (!targetDayParts) {
    const daysMatch = trimmed.match(
      /(?:剩|还有)?\s*([0-9一二两三四五六七八九十]{1,3})\s*天(?:后|内|预约|过期|到期)?/
    );
    if (
      daysMatch &&
      (trimmed.includes("天后") || trimmed.includes("天内") || trimmed.includes("剩") || trimmed.includes("还有"))
    ) {
      const nDays = parseChineseNumber(daysMatch[1]);
      if (nDays >= 0 && nDays <= 3650) {
        setOffsetDays(nDays);
        rawPhrase = daysMatch[0].trim();
        isRelative = true;
        treatAsDeadlineEndOfDay = !timeInfo?.explicit && (trimmed.includes("剩") || trimmed.includes("内"));
        if (treatAsDeadlineEndOfDay) {
          defaultHour = 23;
          defaultMinute = 59;
        }
      }
    }
  }

  // Explicit M月D日 / MM-DD
  if (!targetDayParts) {
    const mdMatch = trimmed.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
    const dashMdMatch = !mdMatch ? trimmed.match(/\b(\d{1,2})-(\d{1,2})\b/) : null;
    const chosen = mdMatch ?? dashMdMatch;
    if (chosen) {
      const m = parseInt(chosen[1], 10);
      const d = parseInt(chosen[2], 10);
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        let year = ref.year;
        let candMs = buildOffsetMs(year, m - 1, d, 0, 0, 0, tzOffsetMin);
        if (candMs < baseDayMs - 24 * 60 * 60 * 1000) {
          year += 1;
        }
        targetDayParts = { year, month: m - 1, day: d };
        rawPhrase = chosen[0];
        if (trimmed.includes("前有效") || trimmed.includes("截止") || trimmed.includes("过期") || dashMdMatch) {
          treatAsDeadlineEndOfDay = true;
          defaultHour = 23;
          defaultMinute = 59;
        }
      }
    }
  }

  if (!targetDayParts) {
    return { hasExplicitTime: false, isRelativeResolved: false };
  }

  const parts: { year: number; month: number; day: number } = targetDayParts;
  const hour = timeInfo ? timeInfo.hour : defaultHour;
  const minute = timeInfo ? timeInfo.minute : defaultMinute;
  const second = treatAsDeadlineEndOfDay && !timeInfo?.explicit ? 59 : 0;
  const eventMs = buildOffsetMs(parts.year, parts.month, parts.day, hour, minute, second, tzOffsetMin);
  const hasExplicitTime = Boolean(timeInfo?.explicit);

  let remindMs = eventMs;
  if (advanceMatch) {
    const advDays = Math.max(1, parseChineseNumber(advanceMatch[1]));
    const ep = getOffsetParts(eventMs, tzOffsetMin);
    const rHour = ep.hour >= 18 ? 19 : 9;
    remindMs = buildOffsetMs(ep.year, ep.month, ep.day - advDays, rHour, 0, 0, tzOffsetMin);
  } else if (hasExplicitTime && hour >= 10) {
    remindMs = eventMs - 60 * 60 * 1000;
  }

  return {
    eventAt: formatIsoWithOffset(eventMs, tzOffsetMin),
    remindAt: formatIsoWithOffset(remindMs, tzOffsetMin),
    expireArchiveAt: formatIsoWithOffset(computeExpireArchiveMs(eventMs, hasExplicitTime, tzOffsetMin), tzOffsetMin),
    rawPhrase,
    hasExplicitTime,
    isRelativeResolved: isRelative,
  };
}

export function isMemoryTemporalExpired(
  expireArchiveAt?: string | null,
  eventAt?: string | null,
  nowMs = Date.now()
): boolean {
  const candidate = expireArchiveAt || eventAt;
  if (!candidate) {
    return false;
  }
  const ms = Date.parse(candidate);
  if (Number.isNaN(ms)) {
    return false;
  }
  return ms < nowMs;
}
