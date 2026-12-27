import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { S3Client } from "@aws-sdk/client-s3";
import {
  cleanStreetAddress,
  isNonLandmarkNoise,
  parseNominatimReverse,
  rankWikipediaCandidates,
  resolveScenicPoi,
} from "../src/services/poi.service.js";
import {
  createPresignedReadUrl,
  createPresignedUploadUrl,
  deleteS3Objects,
} from "../src/services/s3.service.js";
import {
  buildSceneSearchQuery,
  extractBingImageCandidates,
  isValidWebCoverKey,
  selectWikimediaImageCandidates,
} from "../src/services/web-image.service.js";
import { AppError } from "../src/utils/errors.js";

describe("POI resolver pure helpers and boundary guards", () => {
  it("guards against invalid coordinates and Null Island without hitting network", async () => {
    const nullIsland = await resolveScenicPoi({
      latitude: 0,
      longitude: 0,
      rawAddress: "中国杭州市西湖区南山路15号",
      rawDistrict: "西湖区",
    });
    assert.equal(nullIsland.source, "fallback");
    assert.equal(nullIsland.isLandmark, false);
    assert.equal(nullIsland.poiName, "杭州市西湖区南山路15号");

    const invalid = await resolveScenicPoi({ latitude: Number.NaN, longitude: 120 });
    assert.equal(invalid.source, "fallback");
    assert.equal(invalid.poiName, "未知位置");
  });

  it("cleans street addresses and filters non-landmark noise including news events", () => {
    assert.equal(cleanStreetAddress("中国浙江省杭州市"), "浙江省杭州市");
    assert.equal(cleanStreetAddress("0571"), "");

    assert.equal(isNonLandmarkNoise("南山路15号"), true);
    assert.equal(isNonLandmarkNoise("实验小学"), true);
    assert.equal(isNonLandmarkNoise("2014年上海外滩踩踏事件"), true);
    assert.equal(isNonLandmarkNoise("雷峰塔"), false);
  });

  it("ranks iconic closer Wikipedia landmarks highest and strips disambiguation parens", () => {
    const ranked = rankWikipediaCandidates([
      { title: "2014年某事故", dist: 10 },
      { title: "南山路15号", dist: 20 },
      { title: "某博物馆", dist: 400 },
      { title: "雷峰塔 (杭州)", dist: 80 },
      { title: "雷峰塔", dist: 95 },
    ]);

    assert.equal(ranked.length, 2);
    assert.equal(ranked[0].name, "雷峰塔");
    assert.equal(ranked[0].category, "scenic");
    assert.equal(ranked[1].name, "某博物馆");
    assert.equal(ranked[1].category, "museum");
  });

  it("deduplicates repeated city and district segments in Nominatim addresses", () => {
    const parsed = parseNominatimReverse({
      name: "西湖风景名胜区",
      address: {
        city: "杭州市",
        road: "南山路",
        house_number: "15号",
      },
    });
    assert.equal(parsed?.fullAddress, "杭州市南山路15号");
  });
});

describe("web-image helpers", () => {
  it("validates S3 web cover keys strictly", () => {
    assert.equal(isValidWebCoverKey("spaces/web-covers/photo_0123abcd.jpg"), true);
    assert.equal(isValidWebCoverKey("spaces/web-covers/../secret.jpg"), false);
    assert.equal(isValidWebCoverKey("spaces/other/photo.jpg"), false);
    assert.equal(isValidWebCoverKey(""), false);
  });

  it("builds category scene queries and extracts unique Bing candidates", () => {
    assert.equal(buildSceneSearchQuery("海底捞", "hotpot", "dining"), "海底捞 美食 菜品 实拍");
    assert.equal(buildSceneSearchQuery("a", "hotpot", "dining"), "hotpot");

    const html = `
      <img src="https://tse1.mm.bing.net/th/id/OIP.abc_123?w=200" />
      <img src="https://tse1.mm.bing.net/th/id/OIP.abc_123?w=300" />
      <img src="https://tse2.mm.bing.net/th/id/OIP.def-456" />
    `;
    const urls = extractBingImageCandidates(html, 4);
    assert.equal(urls.length, 2);
    assert.ok(urls[0].startsWith("https://tse1.mm.bing.net/th/id/OIP.abc_123?"));
    assert.ok(urls[1].startsWith("https://tse2.mm.bing.net/th/id/OIP.def-456?"));
  });

  it("filters logos, maps, SVGs, and narrow images from Wikimedia results", () => {
    const urls = selectWikimediaImageCandidates({
      query: {
        pages: {
          "1": {
            title: "File:Restaurant_Logo.jpg",
            imageinfo: [{ mime: "image/jpeg", width: 800, thumburl: "https://example.com/logo.jpg" }],
          },
          "2": {
            title: "File:Small_photo.jpg",
            imageinfo: [{ mime: "image/jpeg", width: 200, thumburl: "https://example.com/small.jpg" }],
          },
          "3": {
            title: "File:Diagram.svg",
            imageinfo: [{ mime: "image/svg+xml", width: 1000, thumburl: "https://example.com/d.svg" }],
          },
          "4": {
            title: "File:Hotpot_Dish.jpg",
            imageinfo: [{ mime: "image/jpeg", width: 1200, thumburl: "https://example.com/hotpot.jpg" }],
          },
        },
      },
    });
    assert.deepEqual(urls, ["https://example.com/hotpot.jpg"]);
  });
});

describe("S3 service validation and batching", () => {
  it("rejects NaN byteSize, bad MIME types, and traversal identifiers on presign", async () => {
    await assert.rejects(
      () =>
        createPresignedUploadUrl({
          spaceId: "space-1",
          assetId: "asset-1",
          mimeType: "image/jpeg",
          byteSize: Number.NaN,
          sha256: "abc",
          kind: "original",
        }),
      (err: unknown) => err instanceof AppError && err.status === 400 && err.code === "INVALID_FILE_SIZE"
    );

    await assert.rejects(
      () =>
        createPresignedUploadUrl({
          spaceId: "space-1",
          assetId: "../../other-space/evil",
          mimeType: "image/jpeg",
          byteSize: 1024,
          sha256: "abc",
          kind: "original",
        }),
      (err: unknown) =>
        err instanceof AppError && err.status === 400 && err.code === "INVALID_ASSET_IDENTIFIER"
    );

    await assert.rejects(
      () =>
        createPresignedUploadUrl({
          spaceId: "space-1",
          assetId: "asset-1",
          mimeType: "image/svg+xml",
          byteSize: 1024,
          sha256: "abc",
          kind: "original",
        }),
      (err: unknown) =>
        err instanceof AppError && err.status === 400 && err.code === "UNSUPPORTED_MIME_TYPE"
    );

    await assert.rejects(
      () => createPresignedReadUrl("spaces/s1/../s2/secret.jpg"),
      (err: unknown) => err instanceof AppError && err.status === 403 && err.code === "FORBIDDEN_ASSET_KEY"
    );
  });

  it("chunks S3 DeleteObjects requests into batches of 1000 unique keys", async () => {
    const batchSizes: number[] = [];
    const stubClient = {
      send: async (cmd: { input?: { Delete?: { Objects?: unknown[] } } }) => {
        batchSizes.push(cmd.input?.Delete?.Objects?.length ?? 0);
        return {};
      },
    } as unknown as S3Client;

    const keys = Array.from({ length: 2500 }, (_, i) => `spaces/s1/original/k_${i}.jpg`);
    keys.push("spaces/s1/original/k_0.jpg", ""); // duplicate + empty should be stripped

    await deleteS3Objects(keys, stubClient);
    assert.deepEqual(batchSizes, [1000, 1000, 500]);
  });
});
