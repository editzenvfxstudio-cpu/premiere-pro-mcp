import fs from "node:fs";

/**
 * Analyze an uncompressed PCM WAV file and return Peak dBFS, RMS dBFS,
 * clipping diagnostics, per-second energy curve, and dead-air silence segments.
 */
export function analyzeWavFile(
  wavPath,
  {
    offsetSeconds = 0,
    silenceThresholdDb = -45,
    minSilenceSeconds = 1.0,
    windowSeconds = 1.0,
  } = {}
) {
  const buf = fs.readFileSync(wavPath);
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error(`Invalid WAV file header at "${wavPath}".`);
  }

  let audioFormat = 1;
  let channels = 2;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  let pos = 12;
  while (pos + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", pos, pos + 4);
    const chunkSize = buf.readUInt32LE(pos + 4);
    const chunkDataStart = pos + 8;

    if (chunkId === "fmt " && chunkSize >= 16) {
      audioFormat = buf.readUInt16LE(chunkDataStart);
      channels = buf.readUInt16LE(chunkDataStart + 2);
      sampleRate = buf.readUInt32LE(chunkDataStart + 4);
      bitsPerSample = buf.readUInt16LE(chunkDataStart + 14);
    } else if (chunkId === "data") {
      dataOffset = chunkDataStart;
      dataSize = Math.min(chunkSize, buf.length - chunkDataStart);
      break;
    }

    pos = chunkDataStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || dataSize <= 0) {
    throw new Error(`No PCM data chunk found inside "${wavPath}".`);
  }

  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = bytesPerSample * channels;
  const totalFrames = Math.floor(dataSize / blockAlign);
  const durationSeconds = totalFrames / sampleRate;

  let peakLinear = 0;
  let sumSquares = 0;
  let sampleCount = 0;
  let clippedSamples = 0;

  const framesPerWindow = Math.max(1, Math.floor(sampleRate * windowSeconds));
  const energyTimeline = [];

  let winSumSq = 0;
  let winPeak = 0;
  let winCount = 0;
  let winIdx = 0;

  // Track silence using 100ms sub-windows for crisp dead-air boundary detection
  const framesPerSilenceWin = Math.max(1, Math.floor(sampleRate * 0.1));
  let silSumSq = 0;
  let silCount = 0;
  let silIdx = 0;
  const silentFlags = [];

  function readNormalizedSample(bytePos) {
    if (audioFormat === 3 && bitsPerSample === 32) {
      return Math.max(-1, Math.min(1, buf.readFloatLE(bytePos)));
    }
    if (bitsPerSample === 16) {
      return buf.readInt16LE(bytePos) / 32768;
    }
    if (bitsPerSample === 24) {
      const b0 = buf[bytePos];
      const b1 = buf[bytePos + 1];
      const b2 = buf[bytePos + 2];
      let val = b0 | (b1 << 8) | (b2 << 16);
      if (val & 0x800000) val |= ~0xffffff;
      return val / 8388608;
    }
    if (bitsPerSample === 32) {
      return buf.readInt32LE(bytePos) / 2147483648;
    }
    if (bitsPerSample === 8) {
      return (buf[bytePos] - 128) / 128;
    }
    throw new Error(`Unsupported WAV bit depth: ${bitsPerSample}-bit (format ${audioFormat}).`);
  }

  const toDb = (lin) => (lin <= 1e-6 ? -120 : Math.round(20 * Math.log10(lin) * 100) / 100);

  for (let f = 0; f < totalFrames; f++) {
    const frameBase = dataOffset + f * blockAlign;
    let frameMaxAbs = 0;
    for (let ch = 0; ch < channels; ch++) {
      const s = readNormalizedSample(frameBase + ch * bytesPerSample);
      const abs = Math.abs(s);
      if (abs > peakLinear) peakLinear = abs;
      if (abs > frameMaxAbs) frameMaxAbs = abs;
      if (abs >= 0.999) clippedSamples += 1;
      sumSquares += s * s;
      sampleCount += 1;
      winSumSq += s * s;
      winCount += 1;
      silSumSq += s * s;
      silCount += 1;
    }
    if (frameMaxAbs > winPeak) winPeak = frameMaxAbs;

    if ((f + 1) % framesPerWindow === 0 || f === totalFrames - 1) {
      const wStart = Math.round((offsetSeconds + winIdx * windowSeconds) * 100) / 100;
      const wEnd = Math.round((offsetSeconds + (f + 1) / sampleRate) * 100) / 100;
      const wRms = winCount > 0 ? Math.sqrt(winSumSq / winCount) : 0;
      energyTimeline.push({
        startSeconds: wStart,
        endSeconds: wEnd,
        rmsDbFS: toDb(wRms),
        peakDbFS: toDb(winPeak),
      });
      winIdx += 1;
      winSumSq = 0;
      winPeak = 0;
      winCount = 0;
    }

    if ((f + 1) % framesPerSilenceWin === 0 || f === totalFrames - 1) {
      const sRms = silCount > 0 ? Math.sqrt(silSumSq / silCount) : 0;
      silentFlags.push({
        start: offsetSeconds + silIdx * 0.1,
        end: offsetSeconds + (f + 1) / sampleRate,
        isSilent: toDb(sRms) < silenceThresholdDb,
      });
      silIdx += 1;
      silSumSq = 0;
      silCount = 0;
    }
  }

  const deadAirSegments = [];
  let curStart = null;
  let curEnd = null;
  for (const seg of silentFlags) {
    if (seg.isSilent) {
      if (curStart === null) curStart = seg.start;
      curEnd = seg.end;
    } else if (curStart !== null) {
      const dur = curEnd - curStart;
      if (dur >= minSilenceSeconds) {
        deadAirSegments.push({
          startSeconds: Math.round(curStart * 100) / 100,
          endSeconds: Math.round(curEnd * 100) / 100,
          durationSeconds: Math.round(dur * 100) / 100,
        });
      }
      curStart = null;
      curEnd = null;
    }
  }
  if (curStart !== null && curEnd - curStart >= minSilenceSeconds) {
    deadAirSegments.push({
      startSeconds: Math.round(curStart * 100) / 100,
      endSeconds: Math.round(curEnd * 100) / 100,
      durationSeconds: Math.round((curEnd - curStart) * 100) / 100,
    });
  }

  const rmsLinear = sampleCount > 0 ? Math.sqrt(sumSquares / sampleCount) : 0;
  return {
    sampleRate,
    channels,
    bitsPerSample,
    durationSeconds: Math.round(durationSeconds * 1000) / 1000,
    peakDbFS: toDb(peakLinear),
    rmsDbFS: toDb(rmsLinear),
    clippedSamples,
    clippingRisk: clippedSamples > 0 || toDb(peakLinear) > -0.3,
    silenceThresholdDb,
    minSilenceSeconds,
    deadAirSegments,
    energyTimeline,
  };
}
