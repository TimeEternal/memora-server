import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  inspectBase64ImageHeader,
  parseImageMetadata,
} from "../src/utils/image-metadata.js";

/**
 * Builds a minimal spec-compliant JPEG buffer with APP1 Little-Endian EXIF
 * (Make, Model, Orientation, DateTimeOriginal, OffsetTimeOriginal, GPSLatitude/Longitude)
 * and a SOF0 frame header (1920x1080).
 */
function buildSampleExifJpegBuffer(): Buffer {
  const tiff = Buffer.alloc(256);
  // Little-endian TIFF header: "II", 0x002A, IFD0 at offset 8
  tiff.write("II", 0, "ascii");
  tiff.writeUInt16LE(0x002a, 2);
  tiff.writeUInt32LE(8, 4);

  // IFD0 at offset 8: 5 entries -> 2 + 5*12 + 4 = 66 bytes (ends at 74)
  tiff.writeUInt16LE(5, 8);
  const writeIfdEntry = (
    base: number,
    idx: number,
    tag: number,
    type: number,
    count: number,
    valueOrOffset: number
  ) => {
    const pos = base + 2 + idx * 12;
    tiff.writeUInt16LE(tag, pos);
    tiff.writeUInt16LE(type, pos + 2);
    tiff.writeUInt32LE(count, pos + 4);
    if (type === 3 && count === 1) {
      tiff.writeUInt16LE(valueOrOffset, pos + 8);
    } else {
      tiff.writeUInt32LE(valueOrOffset, pos + 8);
    }
  };

  // Strings & sub-IFD layout inside tiff:
  // 80..87: Make "HUAWEI\0" (7)
  // 88..100: Model "Mate 80 Pro\0" (12)
  // 104..132: ExifSubIFD (2 entries: DateTimeOriginal, OffsetTimeOriginal)
  // 136..156: DateTimeOriginal "2026:12:28 17:45:12\0" (20)
  // 160..167: OffsetTimeOriginal "+08:00\0" (7)
  // 172..226: GPSIFD (4 entries: LatRef, Lat, LonRef, Lon)
  // 204..228 / 228..252: GPS Rationals
  tiff.write("HUAWEI\0", 80, "ascii");
  tiff.write("Mate 80 Pro\0", 88, "ascii");

  writeIfdEntry(8, 0, 0x010f, 2, 7, 80); // Make
  writeIfdEntry(8, 1, 0x0110, 2, 12, 88); // Model
  writeIfdEntry(8, 2, 0x0112, 3, 1, 6); // Orientation = 6
  writeIfdEntry(8, 3, 0x8769, 4, 1, 104); // ExifIFDPointer
  writeIfdEntry(8, 4, 0x8825, 4, 1, 168); // GPSInfoIFDPointer

  // ExifSubIFD at 104: 2 entries -> 2 + 24 + 4 = 30 bytes (104..134)
  tiff.writeUInt16LE(2, 104);
  tiff.write("2026:12:28 17:45:12\0", 136, "ascii");
  tiff.write("+08:00\0", 158, "ascii");
  writeIfdEntry(104, 0, 0x9003, 2, 20, 136); // DateTimeOriginal
  writeIfdEntry(104, 1, 0x9011, 2, 7, 158); // OffsetTimeOriginal

  // GPSIFD at 168: 4 entries -> 2 + 48 + 4 = 54 bytes (168..222) -- wait: keep rationals at 208? No, 168+54 = 222, expand tiff to 300!
  const fullTiff = Buffer.alloc(300);
  tiff.copy(fullTiff);
  fullTiff.writeUInt16LE(4, 168);

  const writeGpsEntry = (
    idx: number,
    tag: number,
    type: number,
    count: number,
    valOrOffset: number
  ) => {
    const pos = 168 + 2 + idx * 12;
    fullTiff.writeUInt16LE(tag, pos);
    fullTiff.writeUInt16LE(type, pos + 2);
    fullTiff.writeUInt32LE(count, pos + 4);
    fullTiff.writeUInt32LE(valOrOffset, pos + 8);
  };

  // Inline ASCII "N\0" = 0x004E, "E\0" = 0x0045
  writeGpsEntry(0, 0x0001, 2, 2, 0x004e); // GPSLatitudeRef = "N"
  writeGpsEntry(1, 0x0002, 5, 3, 228); // GPSLatitude at 228 (24 bytes: 228..252)
  writeGpsEntry(2, 0x0003, 2, 2, 0x0045); // GPSLongitudeRef = "E"
  writeGpsEntry(3, 0x0004, 5, 3, 252); // GPSLongitude at 252 (24 bytes: 252..276)

  // Latitude: 30 deg, 13 min, 53.04 sec -> 30 + 13/60 + 53.04/3600 = 30.2314
  fullTiff.writeUInt32LE(30, 228);
  fullTiff.writeUInt32LE(1, 232);
  fullTiff.writeUInt32LE(13, 236);
  fullTiff.writeUInt32LE(1, 240);
  fullTiff.writeUInt32LE(5304, 244);
  fullTiff.writeUInt32LE(100, 248);

  // Longitude: 120 deg, 8 min, 56.04 sec -> 120 + 8/60 + 56.04/3600 = 120.1489
  fullTiff.writeUInt32LE(120, 252);
  fullTiff.writeUInt32LE(1, 256);
  fullTiff.writeUInt32LE(8, 260);
  fullTiff.writeUInt32LE(1, 264);
  fullTiff.writeUInt32LE(5604, 268);
  fullTiff.writeUInt32LE(100, 272);

  // Assemble JPEG: SOI (FF D8) + APP1 (FF E1 len "Exif\0\0" + fullTiff) + SOF0 (FF C0, 1920x1080) + EOI (FF D9)
  const exifHeader = Buffer.from("Exif\0\0", "ascii");
  const app1Len = 2 + exifHeader.length + fullTiff.length;
  const app1 = Buffer.alloc(2 + app1Len);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(app1Len, 2);
  exifHeader.copy(app1, 4);
  fullTiff.copy(app1, 10);

  const sof0 = Buffer.from([
    0xff, 0xc0,
    0x00, 0x11, // length 17
    0x08, // precision 8
    0x04, 0x38, // height = 1080
    0x07, 0x80, // width = 1920
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]);

  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    app1,
    sof0,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function buildPngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function buildWebpVp8xHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

describe("zero-dependency EXIF and binary image metadata parser", () => {
  it("extracts JPEG EXIF camera info, timestamp, GPS coordinates, and SOF dimensions", () => {
    const jpeg = buildSampleExifJpegBuffer();
    const meta = parseImageMetadata(jpeg);

    assert.equal(meta.mimeType, "image/jpeg");
    assert.equal(meta.width, 1920);
    assert.equal(meta.height, 1080);
    assert.equal(meta.cameraMake, "HUAWEI");
    assert.equal(meta.cameraModel, "Mate 80 Pro");
    assert.equal(meta.orientation, 6);
    assert.equal(meta.capturedAtIso, "2026-12-28T17:45:12+08:00");
    assert.equal(meta.capturedAtLabel, "2026-12-28 17:45");
    assert.deepEqual(meta.gps, {
      latitude: 30.2314,
      longitude: 120.1489,
    });
  });

  it("extracts PNG, WebP VP8X, and HEIC headers and safely ignores non-image bytes", () => {
    const pngMeta = parseImageMetadata(buildPngHeader(1280, 720));
    assert.deepEqual(pngMeta, {
      mimeType: "image/png",
      width: 1280,
      height: 720,
    });

    const webpMeta = parseImageMetadata(buildWebpVp8xHeader(1600, 900));
    assert.deepEqual(webpMeta, {
      mimeType: "image/webp",
      width: 1600,
      height: 900,
    });

    const heicBuf = Buffer.alloc(24);
    heicBuf.writeUInt32BE(24, 0);
    heicBuf.write("ftypheic", 4, "ascii");
    assert.equal(parseImageMetadata(heicBuf).mimeType, "image/heic");

    const htmlSpoof = Buffer.from("<!DOCTYPE html><html><body>403 Forbidden</body></html>", "utf8");
    assert.deepEqual(parseImageMetadata(htmlSpoof), {});
  });

  it("inspects large base64 data URIs via bounded prefix slice without full payload decode", () => {
    const jpegHeader = buildSampleExifJpegBuffer();
    // Append 512 KB of synthetic scan payload after header
    const largeJpeg = Buffer.concat([
      jpegHeader.subarray(0, jpegHeader.length - 2),
      Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
      Buffer.alloc(512 * 1024, 0x55),
      Buffer.from([0xff, 0xd9]),
    ]);
    const b64 = largeJpeg.toString("base64");
    const dataUri = `data:image/jpeg;base64,${b64}`;

    const info = inspectBase64ImageHeader(dataUri, 4096);
    assert.equal(info.base64PayloadLength, b64.length);
    assert.equal(info.declaredMimeType, "image/jpeg");
    assert.equal(info.metadata.mimeType, "image/jpeg");
    assert.equal(info.metadata.width, 1920);
    assert.equal(info.metadata.height, 1080);
    assert.equal(info.metadata.capturedAtLabel, "2026-12-28 17:45");
    assert.deepEqual(info.metadata.gps, { latitude: 30.2314, longitude: 120.1489 });
  });

  it("prefers true JPEG SOF0 frame dimensions over stale EXIF 0xA002/0xA003 dimensions on resized thumbnails", () => {
    // Build a JPEG whose APP1 EXIF SubIFD claims 4032x3024 while actual SOF0 frame is 120x90 (<200px icon)
    const tiff = Buffer.alloc(64);
    tiff.write("II", 0, "ascii");
    tiff.writeUInt16LE(0x002a, 2);
    tiff.writeUInt32LE(8, 4);
    // IFD0 at 8: 1 entry -> ExifIFDPointer (0x8769) at offset 26
    tiff.writeUInt16LE(1, 8);
    tiff.writeUInt16LE(0x8769, 10);
    tiff.writeUInt16LE(4, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt32LE(26, 18);
    // ExifSubIFD at 26: 2 entries -> PixelXDimension=4032, PixelYDimension=3024
    tiff.writeUInt16LE(2, 26);
    tiff.writeUInt16LE(0xa002, 28);
    tiff.writeUInt16LE(4, 30);
    tiff.writeUInt32LE(1, 32);
    tiff.writeUInt32LE(4032, 36);
    tiff.writeUInt16LE(0xa003, 40);
    tiff.writeUInt16LE(4, 42);
    tiff.writeUInt32LE(1, 44);
    tiff.writeUInt32LE(3024, 48);

    const exifPrefix = Buffer.from("Exif\0\0", "ascii");
    const app1Len = 2 + exifPrefix.length + tiff.length;
    const app1 = Buffer.alloc(2 + app1Len);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(app1Len, 2);
    exifPrefix.copy(app1, 4);
    tiff.copy(app1, 10);

    const sof0Small = Buffer.from([
      0xff, 0xc0,
      0x00, 0x11,
      0x08,
      0x00, 0x5a, // height = 90
      0x00, 0x78, // width = 120
      0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    ]);

    const resizedJpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      app1,
      sof0Small,
      Buffer.from([0xff, 0xd9]),
    ]);

    const meta = parseImageMetadata(resizedJpeg);
    assert.equal(meta.mimeType, "image/jpeg");
    assert.equal(meta.width, 120);
    assert.equal(meta.height, 90);
  });
});
