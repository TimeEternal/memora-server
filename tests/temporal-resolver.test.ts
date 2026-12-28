import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isMemoryTemporalExpired,
  resolveTemporalEvent,
} from "../src/services/temporal-resolver.js";
import {
  buildMergedMemoryRecord,
  rankContextRecommendations,
} from "../src/store/store.utils.js";

describe("temporal-resolver", () => {
  // Reference: Monday 2026-12-28 15:30:00+08:00
  const REF_ISO = "2026-12-28T15:30:00+08:00";
  const REF_MS = Date.parse(REF_ISO);

  it("resolves 下周一 10:00 across year boundary to 2027-01-04", () => {
    const res = resolveTemporalEvent("物业材料提交改至下周一 10:00", REF_MS);
    assert.equal(res.isRelativeResolved, true);
    assert.equal(res.hasExplicitTime, true);
    assert.equal(res.eventAt, "2027-01-04T10:00:00+08:00");
    assert.equal(res.remindAt, "2027-01-04T09:00:00+08:00");
    assert.equal(res.expireArchiveAt, "2027-01-04T23:59:59+08:00");
  });

  it("resolves 明天晚上8点 accurately", () => {
    const res = resolveTemporalEvent("明天晚上8点去吃海底捞", REF_MS);
    assert.equal(res.eventAt, "2026-12-29T20:00:00+08:00");
    assert.equal(res.remindAt, "2026-12-29T19:00:00+08:00");
    assert.equal(res.expireArchiveAt, "2026-12-30T08:00:00+08:00");
  });

  it("resolves 后天, 3天后, 三个月后复查, and 本周末", () => {
    assert.equal(resolveTemporalEvent("后天去取护照", REF_MS).eventAt, "2026-12-30T09:00:00+08:00");
    assert.equal(resolveTemporalEvent("3天后还书", REF_MS).eventAt, "2026-12-31T09:00:00+08:00");
    assert.equal(resolveTemporalEvent("三个月后复查", REF_MS).eventAt, "2027-03-28T09:00:00+08:00");
    assert.equal(resolveTemporalEvent("本周末去逛家居馆", REF_MS).eventAt, "2027-01-02T10:00:00+08:00");
  });

  it("resolves 提前1天预约 anchored to event date", () => {
    const res = resolveTemporalEvent("提前1天预约", REF_MS, "2026-12-31T23:59:59+08:00");
    assert.equal(res.eventAt, "2026-12-31T23:59:59+08:00");
    assert.equal(res.remindAt, "2026-12-30T19:00:00+08:00");
  });

  it("auto-populates expireArchiveAt in buildMergedMemoryRecord and skips expired recommendations", () => {
    const pastRec = buildMergedMemoryRecord({
      id: "mem_past",
      userId: "u1",
      syncVersion: 1,
      now: "2025-01-01T10:00:00+08:00",
      input: {
        spaceId: "s1",
        title: "下周一交材料",
        userNote: "物业3楼",
        aiFields: { bookingDeadline: "提前1天预约" },
      },
    });
    assert.equal(pastRec.expireArchiveAt, "2025-01-06T23:59:59+08:00");
    assert.equal(isMemoryTemporalExpired(pastRec.expireArchiveAt, pastRec.aiFields?.eventAt, REF_MS), true);

    const futureRec = buildMergedMemoryRecord({
      id: "mem_future",
      userId: "u1",
      syncVersion: 2,
      now: new Date(Date.now()).toISOString(),
      input: {
        spaceId: "s1",
        title: "下周一交材料",
        userNote: "物业3楼",
        aiFields: { bookingDeadline: "提前1天预约" },
      },
    });
    assert.equal(isMemoryTemporalExpired(futureRec.expireArchiveAt, futureRec.aiFields?.eventAt), false);

    const recs = rankContextRecommendations([pastRec, futureRec], { limit: 5 });
    assert.equal(recs.length, 1);
    assert.equal(recs[0].memoryId, "mem_future");
  });
});
