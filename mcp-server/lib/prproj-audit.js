import fs from "node:fs";
import zlib from "node:zlib";
import { formatTimecode } from "./prproj-captions.js";

const TICKS_PER_SECOND = 254016000000;

/**
 * Inspect `.prproj` XML for fast sequence-level technical checks that are slow or
 * unavailable via ExtendScript COM:
 *  - Master track (`AudioMixTrack`) filters / limiter presence
 *  - A/V sync offsets (`InPoint` mismatches between base video / facecam and dialogue audio tracks)
 */
export function auditPrprojTechnical({ prprojPath, sequenceId, fps = 60 }) {
  const rawBuf = fs.readFileSync(prprojPath);
  const xml =
    rawBuf[0] === 0x1f && rawBuf[1] === 0x8b
      ? zlib.gunzipSync(rawBuf).toString("utf8")
      : rawBuf.toString("utf8");

  // Single-pass ObjectID & ObjectUID offset index
  const byId = new Map();
  const byUid = new Map();
  const indexAttr = (needle, map) => {
    let pos = 0;
    while (true) {
      const idx = xml.indexOf(needle, pos);
      if (idx < 0) break;
      const endQ = xml.indexOf('"', idx + needle.length);
      if (endQ > idx) {
        const tagStart = xml.lastIndexOf("<", idx);
        const tagName = xml.slice(tagStart + 1, idx);
        if (tagName && !tagName.startsWith("/") && !/\s/.test(tagName)) {
          const id = xml.slice(idx + needle.length, endQ);
          if (!map.has(id)) map.set(id, { tagName, start: tagStart });
        }
      }
      pos = idx + needle.length;
    }
  };
  indexAttr(' ObjectID="', byId);
  indexAttr(' ObjectUID="', byUid);

  const readObj = (entry) => {
    if (!entry) return null;
    const closeTag = `</${entry.tagName}>`;
    const closeIdx = xml.indexOf(closeTag, entry.start);
    if (closeIdx < 0) return null;
    return { tagName: entry.tagName, xml: xml.slice(entry.start, closeIdx + closeTag.length) };
  };

  const seqObj = readObj(byUid.get(sequenceId));
  if (!seqObj) return { ok: false, error: "Sequence GUID not found in .prproj" };

  const tgIds = [...seqObj.xml.matchAll(/<Second ObjectRef="(\d+)"\/>/g)].map((m) => m[1]);
  let videoTrackGroup = null;
  let audioTrackGroup = null;
  for (const id of tgIds) {
    const obj = readObj(byId.get(id));
    if (obj?.tagName === "VideoTrackGroup") videoTrackGroup = obj;
    if (obj?.tagName === "AudioTrackGroup") audioTrackGroup = obj;
  }

  // 1. Master track components
  const masterEffects = [];
  let hasMasterLimiterOrDynamics = false;
  if (audioTrackGroup) {
    const mtMatch = audioTrackGroup.xml.match(/<MasterTrack ObjectRef="(\d+)"\/>/);
    const mtObj = mtMatch ? readObj(byId.get(mtMatch[1])) : null;
    const ccMatch = mtObj?.xml.match(/<Components ObjectRef="(\d+)"\/>/);
    const ccObj = ccMatch ? readObj(byId.get(ccMatch[1])) : null;
    if (ccObj) {
      for (const m of ccObj.xml.matchAll(/<Component[^>]*ObjectRef="(\d+)"\/>/g)) {
        const comp = readObj(byId.get(m[1]));
        if (!comp) continue;
        const dn = comp.xml.match(/<DisplayName>([^<]+)<\/DisplayName>/)?.[1] || comp.tagName;
        const mn = comp.xml.match(/<MatchName>([^<]+)<\/MatchName>/)?.[1] || "";
        masterEffects.push({ displayName: dn, matchName: mn });
        if (/limit|dynamic|compress|maxim|loud/i.test(`${dn} ${mn}`)) {
          hasMasterLimiterOrDynamics = true;
        }
      }
    }
  }

  // 2. Fast A/V sync comparison on V1/V2/V8 vs A1/A2/A3
  const readTrackClips = (trackGroup, maxTracks = 8) => {
    const out = [];
    if (!trackGroup) return out;
    const tracks = [...trackGroup.xml.matchAll(/<Track Index="(\d+)" ObjectURef="([^"]+)"/g)].slice(0, maxTracks);
    for (const [, idxStr, uid] of tracks) {
      const tr = readObj(byUid.get(uid));
      if (!tr) continue;
      const clips = [];
      for (const m of tr.xml.matchAll(/<TrackItem[^>]*ObjectRef="(\d+)"\/>/g)) {
        const ti = readObj(byId.get(m[1]));
        if (!ti) continue;
        const disabled = /<IsMuted>true<\/IsMuted>|<Disabled>true<\/Disabled>/i.test(ti.xml);
        if (disabled) continue;
        const st = Number(ti.xml.match(/<Start>(-?\d+)<\/Start>/)?.[1] || 0) / TICKS_PER_SECOND;
        const enMatch = ti.xml.match(/<End>(-?\d+)<\/End>/);
        const en = enMatch ? Number(enMatch[1]) / TICKS_PER_SECOND : st;
        const scId = ti.xml.match(/<SubClip ObjectRef="(\d+)"\/>/)?.[1];
        const sc = scId ? readObj(byId.get(scId)) : null;
        const name = sc?.xml.match(/<Name>([^<]+)<\/Name>/)?.[1] || "";
        const clId = sc?.xml.match(/<Clip ObjectRef="(\d+)"\/>/)?.[1];
        const cl = clId ? readObj(byId.get(clId)) : null;
        const inPt = Number(cl?.xml.match(/<InPoint>(-?\d+)<\/InPoint>/)?.[1] || 0) / TICKS_PER_SECOND;
        clips.push({ s: st, e: en, inPt, name });
      }
      out.push({ index: Number(idxStr), clips });
    }
    return out;
  };

  const vTracks = readTrackClips(videoTrackGroup, 9);
  const aTracks = readTrackClips(audioTrackGroup, 4);

  // Build map of active audio clips by start time (rounded to 0.01s)
  const audioByStart = new Map();
  for (const at of aTracks) {
    if (at.index > 2) continue; // A1-A3 base synced tracks
    for (const ac of at.clips) {
      const key = Math.round(ac.s * 100);
      if (!audioByStart.has(key)) audioByStart.set(key, []);
      audioByStart.get(key).push({ track: `A${at.index + 1}`, ...ac });
    }
  }

  const avSyncOffsets = [];
  const v1 = vTracks[0]?.clips || [];
  const facecamTracks = vTracks.filter((vt) =>
    vt.clips.some((c) => /facecam|fullface/i.test(c.name))
  );

  for (const vc of v1) {
    const key = Math.round(vc.s * 100);
    const matches = audioByStart.get(key);
    if (!matches || matches.length === 0) continue;
    const ac = matches[0];
    const diff = vc.inPt - ac.inPt;
    if (Math.abs(diff) > 0.035) {
      // Check if an enabled facecam/fullface clip at this exact start matches audio InPoint
      let facecamInSync = null;
      for (const ft of facecamTracks) {
        const fc = ft.clips.find((c) => Math.abs(c.s - vc.s) < 0.05);
        if (fc) {
          facecamInSync = Math.abs(fc.inPt - ac.inPt) <= 0.035;
          break;
        }
      }
      avSyncOffsets.push({
        startTC: formatTimecode(vc.s, fps),
        startSeconds: Math.round(vc.s * 1000) / 1000,
        v1Clip: vc.name,
        audioTrack: ac.track,
        v1InSeconds: Math.round(vc.inPt * 1000) / 1000,
        audioInSeconds: Math.round(ac.inPt * 1000) / 1000,
        offsetSeconds: Math.round(diff * 1000) / 1000,
        facecamInSync,
      });
    }
  }

  return {
    ok: true,
    masterEffects,
    hasMasterLimiterOrDynamics,
    avSyncCheckedCount: v1.length,
    avSyncOffsetCount: avSyncOffsets.length,
    avSyncOffsets: avSyncOffsets.slice(0, 25),
  };
}
