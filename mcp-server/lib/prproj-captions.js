import fs from "node:fs";
import zlib from "node:zlib";

const TICKS_PER_SECOND = 254016000000;

/**
 * Decode Premiere Pro's D3 binary `Source Text` parameter blob into `{ font, text }`.
 * Falls back to scanning printable UTF-8 runs if the binary header differs across versions.
 */
export function decodePremiereSourceText(base64Value) {
  if (!base64Value || typeof base64Value !== "string") {
    return { font: null, text: "" };
  }

  const buf = Buffer.from(base64Value.trim(), "base64");
  if (buf.length === 0) {
    return { font: null, text: "" };
  }

  // Primary deterministic parser:
  // Pattern: 0x04 00 00 00 <uint32LE fontLen> <font UTF-8> <pad4> <24-byte style block> <uint32LE> <uint32LE textLen> <text UTF-8>
  try {
    const marker = Buffer.from([0x04, 0x00, 0x00, 0x00]);
    let searchFrom = 0;
    while (searchFrom < buf.length - 40) {
      const mIdx = buf.indexOf(marker, searchFrom);
      if (mIdx < 0) break;

      const fontLen = buf.readUInt32LE(mIdx + 4);
      const fontStart = mIdx + 8;
      if (fontLen >= 2 && fontLen <= 128 && fontStart + fontLen + 36 < buf.length) {
        const fontCandidate = buf.slice(fontStart, fontStart + fontLen).toString("utf8");
        // Font postscript names are ASCII printable without control chars
        if (/^[A-Za-z0-9._\- ]+$/.test(fontCandidate)) {
          const paddedFontEnd = fontStart + Math.ceil(fontLen / 4) * 4;
          const textLenOffset = paddedFontEnd + 28;
          if (textLenOffset + 4 <= buf.length) {
            const textLen = buf.readUInt32LE(textLenOffset);
            const textStart = textLenOffset + 4;
            if (textLen > 0 && textLen < 32768 && textStart + textLen <= buf.length) {
              const rawText = buf.slice(textStart, textStart + textLen).toString("utf8");
              const cleaned = rawText.replace(/\r+/g, " ").replace(/\s+/g, " ").trim();
              if (cleaned.length > 0) {
                return { font: fontCandidate, text: cleaned };
              }
            }
          }
        }
      }
      searchFrom = mIdx + 1;
    }
  } catch {
    // Fall through to heuristic fallback
  }

  // Fallback heuristic: find font name (PostScript style) and take clean text after it
  const utf8 = buf.toString("utf8");
  const noise = /^(?:D3.*|d!VBB|N5C|A\s*!!|!!|A)$/;
  const runs = (utf8.match(/[\x20-\x7E\u00A0-\uFFFF]{2,}/g) || [])
    .map((r) => r.trim())
    .filter((r) => r && !noise.test(r) && !/[^\w\s.,!?'"’“”\-:;()/+%#@$&*]/.test(r));
  const fontIdx = runs.findIndex((r) => /^[A-Za-z0-9]+-[A-Za-z]+$/.test(r));
  if (fontIdx >= 0 && fontIdx + 1 < runs.length) {
    return { font: runs[fontIdx], text: runs.slice(fontIdx + 1).join(" ").trim() };
  }
  if (runs.length >= 2) {
    return { font: runs[0], text: runs.slice(1).join(" ").trim() };
  }
  return { font: null, text: runs.join(" ").trim() };
}

/**
 * Format seconds into MM:SS:FF or HH:MM:SS:FF at given fps.
 */
export function formatTimecode(seconds, fps = 60) {
  const neg = seconds < 0;
  let s = Math.abs(seconds);
  const hrs = Math.floor(s / 3600);
  s -= hrs * 3600;
  const mins = Math.floor(s / 60);
  const secs = Math.floor(s % 60);
  let frames = Math.round((s - Math.floor(s)) * fps);
  let adjSecs = secs;
  let adjMins = mins;
  let adjHrs = hrs;
  if (frames >= fps) {
    adjSecs += 1;
    frames -= Math.round(fps);
  }
  if (adjSecs >= 60) {
    adjMins += 1;
    adjSecs -= 60;
  }
  if (adjMins >= 60) {
    adjHrs += 1;
    adjMins -= 60;
  }
  const pad = (n) => (n < 10 ? "0" + n : String(n));
  const core = `${pad(adjMins)}:${pad(adjSecs)}:${pad(frames)}`;
  return (neg ? "-" : "") + (adjHrs > 0 ? `${pad(adjHrs)}:${core}` : core);
}

/**
 * Build O(1) offset lookup maps for `ObjectID="..."` and `ObjectUID="..."` in a single pass.
 */
function buildObjectIndex(xml) {
  const byId = new Map();
  const byUid = new Map();

  let pos = 0;
  const idNeedle = ' ObjectID="';
  while (true) {
    const idx = xml.indexOf(idNeedle, pos);
    if (idx < 0) break;
    const endQuote = xml.indexOf('"', idx + idNeedle.length);
    if (endQuote > idx) {
      const tagStart = xml.lastIndexOf("<", idx);
      const tagName = xml.slice(tagStart + 1, idx);
      if (tagName && !tagName.startsWith("/") && !/\s/.test(tagName)) {
        const id = xml.slice(idx + idNeedle.length, endQuote);
        if (!byId.has(id)) {
          byId.set(id, { tagName, start: tagStart });
        }
      }
    }
    pos = idx + idNeedle.length;
  }

  pos = 0;
  const uidNeedle = ' ObjectUID="';
  while (true) {
    const idx = xml.indexOf(uidNeedle, pos);
    if (idx < 0) break;
    const endQuote = xml.indexOf('"', idx + uidNeedle.length);
    if (endQuote > idx) {
      const tagStart = xml.lastIndexOf("<", idx);
      const tagName = xml.slice(tagStart + 1, idx);
      if (tagName && !tagName.startsWith("/") && !/\s/.test(tagName)) {
        const uid = xml.slice(idx + uidNeedle.length, endQuote);
        if (!byUid.has(uid)) {
          byUid.set(uid, { tagName, start: tagStart });
        }
      }
    }
    pos = idx + uidNeedle.length;
  }

  return { byId, byUid };
}

function readIndexedObject(xml, entry) {
  if (!entry) return null;
  const closeTag = `</${entry.tagName}>`;
  const closeIdx = xml.indexOf(closeTag, entry.start);
  if (closeIdx < 0) return null;
  return {
    tagName: entry.tagName,
    xml: xml.slice(entry.start, closeIdx + closeTag.length),
  };
}

/**
 * Build a minute-by-minute readable transcript summary across ALL items (even when `items` is capped).
 */
function buildTranscriptSummary(allItems, fps = 60, bucketSeconds = 60) {
  if (!allItems || allItems.length === 0) {
    return { transcriptByMinute: [], disabledRanges: [] };
  }

  const maxSec = Math.max(...allItems.map((i) => i.endSeconds ?? i.startSeconds ?? 0));
  const totalBuckets = Math.max(1, Math.ceil(maxSec / bucketSeconds));
  const buckets = [];
  for (let b = 0; b < totalBuckets; b++) {
    const s = b * bucketSeconds;
    const e = Math.min((b + 1) * bucketSeconds, maxSec);
    const inBucket = allItems.filter((i) => (i.startSeconds ?? 0) >= s && (i.startSeconds ?? 0) < (b + 1) * bucketSeconds);
    if (inBucket.length === 0) continue;
    const enabledWords = inBucket.filter((i) => i.enabled).map((i) => i.text).filter(Boolean);
    const disabledWords = inBucket.filter((i) => !i.enabled).map((i) => i.text).filter(Boolean);
    buckets.push({
      minute: b + 1,
      rangeTC: `${formatTimecode(s, fps)} - ${formatTimecode(e, fps)}`,
      enabledClipCount: inBucket.filter((i) => i.enabled).length,
      disabledClipCount: inBucket.filter((i) => !i.enabled).length,
      enabledText: enabledWords.join(" ").replace(/\s+/g, " ").trim(),
      disabledText: disabledWords.join(" ").replace(/\s+/g, " ").trim(),
    });
  }

  // Merge contiguous disabled spans (> 3s tolerance) for quick inspection
  const disabledItems = allItems.filter((i) => !i.enabled && i.startSeconds !== null && i.endSeconds !== null);
  const disabledRanges = [];
  for (const item of disabledItems) {
    const prev = disabledRanges[disabledRanges.length - 1];
    if (prev && item.startSeconds <= prev.endSeconds + 3.0) {
      prev.endSeconds = Math.max(prev.endSeconds, item.endSeconds);
      prev.endTC = formatTimecode(prev.endSeconds, fps);
      prev.clipCount += 1;
    } else {
      disabledRanges.push({
        track: item.track,
        startSeconds: item.startSeconds,
        endSeconds: item.endSeconds,
        startTC: formatTimecode(item.startSeconds, fps),
        endTC: formatTimecode(item.endSeconds, fps),
        clipCount: 1,
      });
    }
  }

  return { transcriptByMinute: buckets, disabledRanges };
}

/**
 * Parse Essential Graphics `Source Text` items from a `.prproj` file for a specific sequence GUID.
 */
export function extractSequenceTextFromPrproj({
  prprojPath,
  sequenceId,
  fps = 60,
  includeDisabled = true,
  includeItems = true,
  limit = 500,
  startSeconds = null,
  endSeconds = null,
}) {
  const rawBuf = fs.readFileSync(prprojPath);
  // .prproj files are normally gzip-compressed XML, though uncompressed XML is also supported.
  const xml =
    rawBuf[0] === 0x1f && rawBuf[1] === 0x8b
      ? zlib.gunzipSync(rawBuf).toString("utf8")
      : rawBuf.toString("utf8");

  const index = buildObjectIndex(xml);

  // Premiere deduplicates identical ArbVideoComponentParam payloads via BinaryHash:
  // the first instance carries the base64 body; duplicates use a self-closing tag with BinaryHash.
  const binaryHashMap = new Map();
  const hashNeedle = '<StartKeyframeValue Encoding="base64" BinaryHash="';
  let hPos = 0;
  while (true) {
    const hIdx = xml.indexOf(hashNeedle, hPos);
    if (hIdx < 0) break;
    const hashStart = hIdx + hashNeedle.length;
    const hashEnd = xml.indexOf('"', hashStart);
    const tagEnd = xml.indexOf(">", hashEnd);
    if (hashEnd > hashStart && tagEnd > hashEnd && xml[tagEnd - 1] !== "/") {
      const closeIdx = xml.indexOf("</StartKeyframeValue>", tagEnd + 1);
      if (closeIdx > tagEnd) {
        const hash = xml.slice(hashStart, hashEnd);
        if (!binaryHashMap.has(hash)) {
          binaryHashMap.set(hash, xml.slice(tagEnd + 1, closeIdx));
        }
      }
    }
    hPos = hIdx + hashNeedle.length;
  }

  const seqObj = readIndexedObject(xml, index.byUid.get(sequenceId));
  if (!seqObj) {
    throw new Error(`Sequence GUID "${sequenceId}" was not found inside "${prprojPath}".`);
  }

  const tgRefs = [...seqObj.xml.matchAll(/<Second ObjectRef="(\d+)"\/>/g)].map((m) => m[1]);
  let videoTrackGroup = null;
  for (const tgId of tgRefs) {
    const obj = readIndexedObject(xml, index.byId.get(tgId));
    if (obj && obj.tagName === "VideoTrackGroup") {
      videoTrackGroup = obj;
      break;
    }
  }

  if (!videoTrackGroup) {
    return {
      items: [],
      totalFound: 0,
      enabledTotal: 0,
      disabledTotal: 0,
      tracksScanned: 0,
      transcriptByMinute: [],
      disabledRanges: [],
    };
  }

  const trackEntries = [
    ...videoTrackGroup.xml.matchAll(/<Track Index="(\d+)" ObjectURef="([^"]+)"/g),
  ].map((m) => ({
    index: Number.parseInt(m[1], 10),
    uid: m[2],
  }));

  const allItems = [];

  for (const trackEntry of trackEntries) {
    const trackObj = readIndexedObject(xml, index.byUid.get(trackEntry.uid));
    if (!trackObj) continue;

    const itemRefs = [...trackObj.xml.matchAll(/<TrackItem[^>]*ObjectRef="(\d+)"\/>/g)].map(
      (m) => m[1]
    );
    const trackLabel = `V${trackEntry.index + 1}`;

    for (const itemId of itemRefs) {
      const itemObj = readIndexedObject(xml, index.byId.get(itemId));
      if (!itemObj) continue;

      const disabled =
        /<IsMuted>true<\/IsMuted>/i.test(itemObj.xml) ||
        /<Disabled>true<\/Disabled>/i.test(itemObj.xml);
      if (!includeDisabled && disabled) continue;

      const startMatch = itemObj.xml.match(/<Start>(-?\d+)<\/Start>/);
      const endMatch = itemObj.xml.match(/<End>(-?\d+)<\/End>/);
      // Premiere omits <Start> when a clip begins at 0 ticks
      const startSec = startMatch ? Number(startMatch[1]) / TICKS_PER_SECOND : 0;
      const endSec = endMatch ? Number(endMatch[1]) / TICKS_PER_SECOND : null;

      if (startSeconds !== null && endSec !== null && endSec < startSeconds) continue;
      if (endSeconds !== null && startSec !== null && startSec > endSeconds) continue;

      const chainMatch = itemObj.xml.match(/<Components ObjectRef="(\d+)"\/>/);
      if (!chainMatch) continue;

      const chainObj = readIndexedObject(xml, index.byId.get(chainMatch[1]));
      if (!chainObj) continue;

      const compRefs = [...chainObj.xml.matchAll(/<Component[^>]*ObjectRef="(\d+)"\/>/g)].map(
        (m) => m[1]
      );

      for (const compId of compRefs) {
        const compObj = readIndexedObject(xml, index.byId.get(compId));
        if (!compObj) continue;

        const paramRefs = [...compObj.xml.matchAll(/<Param[^>]*ObjectRef="(\d+)"\/>/g)].map(
          (m) => m[1]
        );
        for (const paramId of paramRefs) {
          const paramObj = readIndexedObject(xml, index.byId.get(paramId));
          if (!paramObj || !paramObj.xml.includes("<Name>Source Text</Name>")) continue;

          const b64Match = paramObj.xml.match(
            /<StartKeyframeValue[^>]*>([^<]+)<\/StartKeyframeValue>/
          );
          let b64 = b64Match ? b64Match[1] : null;
          if (!b64) {
            const refHashMatch = paramObj.xml.match(
              /<StartKeyframeValue[^>]*BinaryHash="([^"]+)"[^>]*\/>/
            );
            if (refHashMatch) {
              b64 = binaryHashMap.get(refHashMatch[1]) || null;
            }
          }
          if (!b64) continue;

          const decoded = decodePremiereSourceText(b64);
          allItems.push({
            track: trackLabel,
            startSeconds: startSec !== null ? Math.round(startSec * 1000) / 1000 : null,
            endSeconds: endSec !== null ? Math.round(endSec * 1000) / 1000 : null,
            durationSeconds:
              startSec !== null && endSec !== null
                ? Math.round((endSec - startSec) * 1000) / 1000
                : null,
            startTC: startSec !== null ? formatTimecode(startSec, fps) : null,
            endTC: endSec !== null ? formatTimecode(endSec, fps) : null,
            enabled: !disabled,
            font: decoded.font,
            text: decoded.text,
          });
        }
      }
    }
  }

  allItems.sort((a, b) => (a.startSeconds ?? 0) - (b.startSeconds ?? 0));
  const enabledTotal = allItems.filter((i) => i.enabled).length;
  const disabledTotal = allItems.length - enabledTotal;
  const { transcriptByMinute, disabledRanges } = buildTranscriptSummary(allItems, fps, 60);

  return {
    items: includeItems ? allItems.slice(0, limit) : [],
    totalFound: allItems.length,
    enabledTotal,
    disabledTotal,
    tracksScanned: trackEntries.length,
    transcriptByMinute,
    disabledRanges,
  };
}
