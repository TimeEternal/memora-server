export type DetectedImageMime = "image/jpeg" | "image/png" | "image/webp" | "image/heic";

export interface ExifGpsCoordinates {
  latitude: number;
  longitude: number;
}

export interface ParsedImageMetadata {
  mimeType?: DetectedImageMime;
  width?: number;
  height?: number;
  orientation?: number;
  capturedAtIso?: string;
  capturedAtLabel?: string;
  gps?: ExifGpsCoordinates;
  cameraMake?: string;
  cameraModel?: string;
}

export interface Base64ImageHeaderInspection {
  base64PayloadLength: number;
  declaredMimeType?: string;
  metadata: ParsedImageMetadata;
}

const DEFAULT_HEADER_PREFIX_BYTES = 65_536; // 64 KB covers JPEG APP1 EXIF + SOF, PNG IHDR, WebP headers
const MAX_IFD_ENTRIES = 128;
const MAX_ASCII_TAG_BYTES = 128;

const TIFF_TYPE_SIZES: Record<number, number> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  7: 1, // UNDEFINED
  9: 4, // SLONG
  10: 8, // SRATIONAL
};

const HEIC_FTYP_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "mif1", "msf1", "avif"]);

function isAsciiString(buf: Uint8Array, offset: number, expected: string): boolean {
  if (offset < 0 || offset + expected.length > buf.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (buf[offset + i] !== expected.charCodeAt(i)) return false;
  }
  return true;
}

function readAsciiClean(buf: Uint8Array, offset: number, byteLen: number): string {
  const end = Math.min(buf.length, offset + Math.min(byteLen, MAX_ASCII_TAG_BYTES));
  let out = "";
  for (let i = offset; i < end; i++) {
    const code = buf[i];
    if (code === 0) break;
    if (code >= 0x20 && code <= 0x7e) {
      out += String.fromCharCode(code);
    }
  }
  return out.trim();
}

function parseExifTimestamp(
  rawDateTime: string | undefined,
  rawOffset: string | undefined
): { iso: string; label: string } | null {
  if (!rawDateTime) return null;
  const match = rawDateTime.match(/^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (!match) return null;

  const [, y, mo, d, h, mi, s] = match;
  const monthNum = Number(mo);
  const dayNum = Number(d);
  const hourNum = Number(h);
  const minNum = Number(mi);
  const secNum = Number(s);

  if (
    monthNum < 1 ||
    monthNum > 12 ||
    dayNum < 1 ||
    dayNum > 31 ||
    hourNum > 23 ||
    minNum > 59 ||
    secNum > 59
  ) {
    return null;
  }

  const tzSuffix = rawOffset && /^[+-]\d{2}:\d{2}$/.test(rawOffset) ? rawOffset : "";
  return {
    iso: `${y}-${mo}-${d}T${h}:${mi}:${s}${tzSuffix}`,
    label: `${y}-${mo}-${d} ${h}:${mi}`,
  };
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function parseTiffExifBlock(
  view: DataView,
  buf: Uint8Array,
  tiffStart: number,
  tiffEnd: number,
  out: ParsedImageMetadata
): void {
  if (tiffStart + 8 > tiffEnd) return;

  const endianA = buf[tiffStart];
  const endianB = buf[tiffStart + 1];
  let littleEndian: boolean;
  if (endianA === 0x49 && endianB === 0x49) {
    littleEndian = true;
  } else if (endianA === 0x4d && endianB === 0x4d) {
    littleEndian = false;
  } else {
    return;
  }

  if (view.getUint16(tiffStart + 2, littleEndian) !== 0x002a) {
    return;
  }

  const ifd0Rel = view.getUint32(tiffStart + 4, littleEndian);
  const visitedOffsets = new Set<number>();

  const resolveValueOffset = (
    entryPos: number,
    type: number,
    count: number
  ): { offset: number; byteLen: number } | null => {
    const unitSize = TIFF_TYPE_SIZES[type];
    if (!unitSize || count === 0 || count > 1024) return null;
    const byteLen = unitSize * count;
    if (byteLen <= 4) {
      return { offset: entryPos + 8, byteLen };
    }
    const rel = view.getUint32(entryPos + 8, littleEndian);
    const abs = tiffStart + rel;
    if (abs < tiffStart || abs + byteLen > tiffEnd) {
      return null;
    }
    return { offset: abs, byteLen };
  };

  const readShortOrLong = (entryPos: number, type: number, count: number): number | undefined => {
    const loc = resolveValueOffset(entryPos, type, count);
    if (!loc) return undefined;
    if (type === 3 && loc.byteLen >= 2) {
      return view.getUint16(loc.offset, littleEndian);
    }
    if (type === 4 && loc.byteLen >= 4) {
      return view.getUint32(loc.offset, littleEndian);
    }
    return undefined;
  };

  const readDmsRationals = (entryPos: number, type: number, count: number): number | null => {
    if ((type !== 5 && type !== 10) || count !== 3) return null;
    const loc = resolveValueOffset(entryPos, type, count);
    if (!loc || loc.byteLen < 24) return null;

    const parts = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      const pos = loc.offset + i * 8;
      const num =
        type === 10
          ? view.getInt32(pos, littleEndian)
          : view.getUint32(pos, littleEndian);
      const den =
        type === 10
          ? view.getInt32(pos + 4, littleEndian)
          : view.getUint32(pos + 4, littleEndian);
      if (den === 0) return null;
      const val = num / den;
      if (!Number.isFinite(val) || val < 0) return null;
      parts[i] = val;
    }
    return parts[0] + parts[1] / 60 + parts[2] / 3600;
  };

  let dateTimeIfd0: string | undefined;
  let dateTimeOriginal: string | undefined;
  let dateTimeDigitized: string | undefined;
  let offsetTimeOriginal: string | undefined;
  let exifSubIfdRel: number | undefined;
  let gpsIfdRel: number | undefined;
  let exifWidth: number | undefined;
  let exifHeight: number | undefined;

  let gpsLatRef: string | undefined;
  let gpsLatAbs: number | null = null;
  let gpsLonRef: string | undefined;
  let gpsLonAbs: number | null = null;

  const walkIfd = (
    ifdRel: number,
    onEntry: (tag: number, type: number, count: number, entryPos: number) => void
  ) => {
    const abs = tiffStart + ifdRel;
    if (abs < tiffStart || abs + 2 > tiffEnd || visitedOffsets.has(abs)) {
      return;
    }
    visitedOffsets.add(abs);
    const rawCount = view.getUint16(abs, littleEndian);
    const count = Math.min(rawCount, MAX_IFD_ENTRIES);
    for (let i = 0; i < count; i++) {
      const entryPos = abs + 2 + i * 12;
      if (entryPos + 12 > tiffEnd) break;
      const tag = view.getUint16(entryPos, littleEndian);
      const type = view.getUint16(entryPos + 2, littleEndian);
      const valCount = view.getUint32(entryPos + 4, littleEndian);
      onEntry(tag, type, valCount, entryPos);
    }
  };

  walkIfd(ifd0Rel, (tag, type, count, entryPos) => {
    if (tag === 0x010f && type === 2) {
      const loc = resolveValueOffset(entryPos, type, count);
      if (loc) out.cameraMake = readAsciiClean(buf, loc.offset, loc.byteLen) || undefined;
    } else if (tag === 0x0110 && type === 2) {
      const loc = resolveValueOffset(entryPos, type, count);
      if (loc) out.cameraModel = readAsciiClean(buf, loc.offset, loc.byteLen) || undefined;
    } else if (tag === 0x0112) {
      const orient = readShortOrLong(entryPos, type, count);
      if (orient !== undefined && orient >= 1 && orient <= 8) out.orientation = orient;
    } else if (tag === 0x0132 && type === 2) {
      const loc = resolveValueOffset(entryPos, type, count);
      if (loc) dateTimeIfd0 = readAsciiClean(buf, loc.offset, loc.byteLen);
    } else if (tag === 0x8769) {
      exifSubIfdRel = readShortOrLong(entryPos, type, count);
    } else if (tag === 0x8825) {
      gpsIfdRel = readShortOrLong(entryPos, type, count);
    }
  });

  if (exifSubIfdRel !== undefined) {
    walkIfd(exifSubIfdRel, (tag, type, count, entryPos) => {
      if (tag === 0x9003 && type === 2) {
        const loc = resolveValueOffset(entryPos, type, count);
        if (loc) dateTimeOriginal = readAsciiClean(buf, loc.offset, loc.byteLen);
      } else if (tag === 0x9004 && type === 2) {
        const loc = resolveValueOffset(entryPos, type, count);
        if (loc) dateTimeDigitized = readAsciiClean(buf, loc.offset, loc.byteLen);
      } else if (tag === 0x9011 && type === 2) {
        const loc = resolveValueOffset(entryPos, type, count);
        if (loc) offsetTimeOriginal = readAsciiClean(buf, loc.offset, loc.byteLen);
      } else if (tag === 0xa002) {
        exifWidth = readShortOrLong(entryPos, type, count);
      } else if (tag === 0xa003) {
        exifHeight = readShortOrLong(entryPos, type, count);
      }
    });
  }

  if (gpsIfdRel !== undefined) {
    walkIfd(gpsIfdRel, (tag, type, count, entryPos) => {
      if (tag === 0x0001 && type === 2) {
        const loc = resolveValueOffset(entryPos, type, count);
        if (loc) gpsLatRef = readAsciiClean(buf, loc.offset, loc.byteLen).toUpperCase();
      } else if (tag === 0x0002) {
        gpsLatAbs = readDmsRationals(entryPos, type, count);
      } else if (tag === 0x0003 && type === 2) {
        const loc = resolveValueOffset(entryPos, type, count);
        if (loc) gpsLonRef = readAsciiClean(buf, loc.offset, loc.byteLen).toUpperCase();
      } else if (tag === 0x0004) {
        gpsLonAbs = readDmsRationals(entryPos, type, count);
      }
    });
  }

  const ts = parseExifTimestamp(
    dateTimeOriginal || dateTimeDigitized || dateTimeIfd0,
    offsetTimeOriginal
  );
  if (ts) {
    out.capturedAtIso = ts.iso;
    out.capturedAtLabel = ts.label;
  }

  if (out.width === undefined && exifWidth && exifWidth > 0) {
    out.width = exifWidth;
  }
  if (out.height === undefined && exifHeight && exifHeight > 0) {
    out.height = exifHeight;
  }

  if (gpsLatAbs !== null && gpsLonAbs !== null) {
    const lat = gpsLatRef === "S" ? -gpsLatAbs : gpsLatAbs;
    const lon = gpsLonRef === "W" ? -gpsLonAbs : gpsLonAbs;
    if (
      Math.abs(lat) <= 90 &&
      Math.abs(lon) <= 180 &&
      !(Math.abs(lat) < 0.0001 && Math.abs(lon) < 0.0001)
    ) {
      out.gps = {
        latitude: Number(lat.toFixed(6)),
        longitude: Number(lon.toFixed(6)),
      };
    }
  }
}

/**
 * Zero-dependency binary image header & EXIF metadata parser.
 * Safely extracts magic-byte MIME type, dimensions (JPEG/PNG/WebP), and JPEG EXIF
 * timestamp + GPS coordinates using bounds-checked DataView reads.
 */
export function parseImageMetadata(buf: Uint8Array): ParsedImageMetadata {
  const out: ParsedImageMetadata = {};
  if (buf.byteLength < 12) {
    return out;
  }

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // 1. PNG (`89 50 4E 47 0D 0A 1A 0A` + `IHDR`)
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    out.mimeType = "image/png";
    if (buf.byteLength >= 24 && isAsciiString(buf, 12, "IHDR")) {
      const w = view.getUint32(16, false);
      const h = view.getUint32(20, false);
      if (w > 0 && h > 0) {
        out.width = w;
        out.height = h;
      }
    }
    return out;
  }

  // 2. WebP (`RIFF....WEBP`)
  if (isAsciiString(buf, 0, "RIFF") && isAsciiString(buf, 8, "WEBP")) {
    out.mimeType = "image/webp";
    if (buf.byteLength >= 30 && isAsciiString(buf, 12, "VP8 ")) {
      if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        out.width = view.getUint16(26, true) & 0x3fff;
        out.height = view.getUint16(28, true) & 0x3fff;
      }
    } else if (buf.byteLength >= 25 && isAsciiString(buf, 12, "VP8L") && buf[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      out.width = (bits & 0x3fff) + 1;
      out.height = ((bits >>> 14) & 0x3fff) + 1;
    } else if (buf.byteLength >= 30 && isAsciiString(buf, 12, "VP8X")) {
      out.width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      out.height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    }
    return out;
  }

  // 3. ISO-BMFF HEIC / HEIF / AVIF (`....ftyp<brand>`)
  if (isAsciiString(buf, 4, "ftyp")) {
    const brand = readAsciiClean(buf, 8, 4).toLowerCase();
    if (HEIC_FTYP_BRANDS.has(brand)) {
      out.mimeType = "image/heic";
      return out;
    }
  }

  // 4. JPEG (`FF D8 FF`) + Marker Scanner for EXIF (`APP1`) and dimensions (`SOFn`)
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    out.mimeType = "image/jpeg";
    let offset = 2;
    let parsedExif = false;
    let parsedSof = false;

    while (offset < buf.byteLength) {
      if (buf[offset] !== 0xff) break;
      while (offset < buf.byteLength && buf[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buf.byteLength) break;

      const marker = buf[offset];
      offset += 1;

      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) {
        break; // EOI or SOS (compressed image stream begins)
      }
      if (offset + 2 > buf.byteLength) break;

      const segLen = view.getUint16(offset, false);
      if (segLen < 2) break;
      const payloadStart = offset + 2;
      const nextOffset = offset + segLen;

      if (!parsedExif && marker === 0xe1 && payloadStart + 6 <= buf.byteLength) {
        if (
          isAsciiString(buf, payloadStart, "Exif") &&
          buf[payloadStart + 4] === 0x00 &&
          buf[payloadStart + 5] === 0x00
        ) {
          parsedExif = true;
          parseTiffExifBlock(
            view,
            buf,
            payloadStart + 6,
            Math.min(buf.byteLength, nextOffset),
            out
          );
        }
      } else if (isJpegSofMarker(marker) && payloadStart + 5 <= buf.byteLength) {
        const h = view.getUint16(payloadStart + 1, false);
        const w = view.getUint16(payloadStart + 3, false);
        if (w > 0 && h > 0) {
          out.height = h;
          out.width = w;
          parsedSof = true;
        }
      }

      if (parsedExif && parsedSof) {
        break;
      }
      offset = nextOffset;
    }
  }

  return out;
}

/**
 * Inspects a base64 photo (or `data:image/...;base64,...` URI) by decoding ONLY
 * a bounded 64 KB header slice instead of allocating a multi-megabyte buffer.
 */
export function inspectBase64ImageHeader(
  rawInput: string,
  maxPrefixBytes = DEFAULT_HEADER_PREFIX_BYTES
): Base64ImageHeaderInspection {
  let start = 0;
  let end = rawInput.length;
  while (start < end && rawInput.charCodeAt(start) <= 32) start += 1;
  while (end > start && rawInput.charCodeAt(end - 1) <= 32) end -= 1;

  let declaredMimeType: string | undefined;
  if (rawInput.startsWith("data:", start)) {
    const commaIdx = rawInput.indexOf(",", start);
    if (commaIdx > start && commaIdx < end) {
      const headerMeta = rawInput.slice(start + 5, commaIdx);
      const semiIdx = headerMeta.indexOf(";");
      const mimeCandidate = (semiIdx >= 0 ? headerMeta.slice(0, semiIdx) : headerMeta)
        .trim()
        .toLowerCase();
      if (mimeCandidate) {
        declaredMimeType = mimeCandidate;
      }
      start = commaIdx + 1;
      while (start < end && rawInput.charCodeAt(start) <= 32) start += 1;
    }
  }

  const base64PayloadLength = Math.max(0, end - start);
  if (base64PayloadLength < 16) {
    return { base64PayloadLength, declaredMimeType, metadata: {} };
  }

  const maxChars = Math.max(16, Math.floor(maxPrefixBytes / 3) * 4);
  const rawSlice = rawInput.slice(start, Math.min(end, start + maxChars));
  const compactSlice = /\s/.test(rawSlice) ? rawSlice.replace(/\s+/g, "") : rawSlice;
  const alignedLen = compactSlice.length - (compactSlice.length % 4);
  if (alignedLen < 16) {
    return { base64PayloadLength, declaredMimeType, metadata: {} };
  }

  const headerBuf = Buffer.from(compactSlice.slice(0, alignedLen), "base64");
  return {
    base64PayloadLength,
    declaredMimeType,
    metadata: parseImageMetadata(headerBuf),
  };
}
