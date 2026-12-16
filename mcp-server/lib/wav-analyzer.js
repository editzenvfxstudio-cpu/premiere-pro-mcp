import fs from "node:fs";

/**
 * Compute ITU-R BS.1770-4 K-weighting biquad coefficients for a given sample rate.
 * Uses exact standard constants at 48 kHz and bilinear transform derivation for other rates.
 */
function getKWeightingCoeffs(sampleRate) {
  if (sampleRate === 48000) {
    return {
      b1: [1.53512485958697, -2.69169618940638, 1.19839281085285],
      a1: [1.0, -1.69065929318241, 0.73248077421585],
      b2: [1.0, -2.0, 1.0],
      a2: [1.0, -1.99004745483398, 0.99007225036621],
    };
  }

  // Stage 1: High shelf filter (+3.999843853973347 dB, Q = 0.7071752369554196, f0 = 1681.974450955533 Hz)
  const db = 3.999843853973347;
  const f0 = 1681.974450955533;
  const Q1 = 0.7071752369554196;
  const K1 = Math.tan((Math.PI * f0) / sampleRate);
  const Vh = Math.pow(10, db / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0_1 = 1 + K1 / Q1 + K1 * K1;
  const b1 = [
    (Vh + (Vb * K1) / Q1 + K1 * K1) / a0_1,
    (2 * (K1 * K1 - Vh)) / a0_1,
    (Vh - (Vb * K1) / Q1 + K1 * K1) / a0_1,
  ];
  const a1 = [1.0, (2 * (K1 * K1 - 1)) / a0_1, (1 - K1 / Q1 + K1 * K1) / a0_1];

  // Stage 2: High-pass RLB weighting (f0 = 38.13547087602444 Hz, Q = 0.5003270373238773)
  const f0_2 = 38.13547087602444;
  const Q2 = 0.5003270373238773;
  const K2 = Math.tan((Math.PI * f0_2) / sampleRate);
  const a0_2 = 1 + K2 / Q2 + K2 * K2;
  const b2 = [1 / a0_2, -2 / a0_2, 1 / a0_2];
  const a2 = [1.0, (2 * (K2 * K2 - 1)) / a0_2, (1 - K2 / Q2 + K2 * K2) / a0_2];

  return { b1, a1, b2, a2 };
}

/**
 * Analyze an uncompressed PCM WAV file and return Peak dBFS, RMS dBFS,
 * ITU-R BS.1770-4 Integrated & Max Short-Term LUFS, L/R channel balance,
 * -1.0 dBFS ceiling breach diagnostics, minute-by-minute energy, and dead-air silence segments.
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
  if (
    buf.length < 44 ||
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WAVE"
  ) {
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
  let samplesAboveMinus1Db = 0;
  const MINUS_1DB_LINEAR = Math.pow(10, -1.0 / 20); // ~0.89125

  const channelSumSq = new Float64Array(channels);

  const framesPerWindow = Math.max(1, Math.floor(sampleRate * windowSeconds));
  const energyTimeline = [];

  let winSumSq = 0;
  let winPeak = 0;
  let winCount = 0;
  let winIdx = 0;

  // Silence detection using 100ms sub-windows
  const framesPerSilenceWin = Math.max(1, Math.floor(sampleRate * 0.1));
  let silSumSq = 0;
  let silCount = 0;
  let silIdx = 0;
  const silentFlags = [];

  // K-weighting filter state for BS.1770-4 LUFS (100ms block power accumulation)
  const { b1, a1, b2, a2 } = getKWeightingCoeffs(sampleRate);
  const z1_1 = new Float64Array(channels);
  const z1_2 = new Float64Array(channels);
  const z2_1 = new Float64Array(channels);
  const z2_2 = new Float64Array(channels);
  const kwBlockPowers = []; // mean square per channel summed over 100ms hop
  let kwBlockAcc = new Float64Array(channels);
  let kwBlockFrames = 0;

  function readNormalizedSample(bytePos) {
    if (audioFormat === 3 && bitsPerSample === 32) {
      return Math.max(-1, Math.min(1, buf.readFloatLE(bytePos)));
    }
    if (bitsPerSample === 16) {
      return buf.readInt16LE(bytePos) / 32768;
    }
    if (bitsPerSample === 24) {
      const b0 = buf[bytePos];
      const b1Byte = buf[bytePos + 1];
      const b2Byte = buf[bytePos + 2];
      let val = b0 | (b1Byte << 8) | (b2Byte << 16);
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
      if (abs >= MINUS_1DB_LINEAR) samplesAboveMinus1Db += 1;

      const sq = s * s;
      sumSquares += sq;
      channelSumSq[ch] += sq;
      sampleCount += 1;
      winSumSq += sq;
      winCount += 1;
      silSumSq += sq;
      silCount += 1;

      // Biquad Stage 1 (Direct Form II)
      const y1 = b1[0] * s + z1_1[ch];
      z1_1[ch] = b1[1] * s - a1[1] * y1 + z1_2[ch];
      z1_2[ch] = b1[2] * s - a1[2] * y1;
      // Biquad Stage 2
      const y2 = b2[0] * y1 + z2_1[ch];
      z2_1[ch] = b2[1] * y1 - a2[1] * y2 + z2_2[ch];
      z2_2[ch] = b2[2] * y1 - a2[2] * y2;
      kwBlockAcc[ch] += y2 * y2;
    }
    if (frameMaxAbs > winPeak) winPeak = frameMaxAbs;
    kwBlockFrames += 1;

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

      // Store 100ms K-weighted mean square sum across channels
      let blockSum = 0;
      for (let ch = 0; ch < channels; ch++) {
        // Channel weights: 1.0 for L/R/C (channels <= 3), 1.41 for surround (4,5)
        const weight = ch >= 3 && ch <= 4 ? 1.41 : 1.0;
        blockSum += weight * (kwBlockAcc[ch] / Math.max(1, kwBlockFrames));
        kwBlockAcc[ch] = 0;
      }
      kwBlockPowers.push(blockSum);
      kwBlockFrames = 0;

      silIdx += 1;
      silSumSq = 0;
      silCount = 0;
    }
  }

  // Compute BS.1770-4 Integrated LUFS (400ms blocks = 4 x 100ms hops) & Max 3s Short-Term (30 hops)
  let lufsIntegrated = null;
  let lufsShortTermMax = null;
  if (kwBlockPowers.length >= 4) {
    const blocks400ms = [];
    for (let i = 0; i <= kwBlockPowers.length - 4; i++) {
      const avgP = (kwBlockPowers[i] + kwBlockPowers[i + 1] + kwBlockPowers[i + 2] + kwBlockPowers[i + 3]) / 4;
      blocks400ms.push(avgP);
    }
    const gatedAbs = blocks400ms.filter((p) => p > 0 && -0.691 + 10 * Math.log10(p) > -70.0);
    if (gatedAbs.length > 0) {
      const meanAbs = gatedAbs.reduce((a, b) => a + b, 0) / gatedAbs.length;
      const relThresh = -0.691 + 10 * Math.log10(meanAbs) - 10.0;
      const gatedRel = gatedAbs.filter((p) => -0.691 + 10 * Math.log10(p) > relThresh);
      if (gatedRel.length > 0) {
        const meanRel = gatedRel.reduce((a, b) => a + b, 0) / gatedRel.length;
        lufsIntegrated = Math.round((-0.691 + 10 * Math.log10(meanRel)) * 100) / 100;
      }
    }
  }
  if (kwBlockPowers.length >= 30) {
    let maxP3 = 0;
    let sum3 = 0;
    for (let i = 0; i < kwBlockPowers.length; i++) {
      sum3 += kwBlockPowers[i];
      if (i >= 30) sum3 -= kwBlockPowers[i - 30];
      if (i >= 29) {
        const p3 = sum3 / 30;
        if (p3 > maxP3) maxP3 = p3;
      }
    }
    if (maxP3 > 0) {
      lufsShortTermMax = Math.round((-0.691 + 10 * Math.log10(maxP3)) * 100) / 100;
    }
  }

  // Dead-air segment aggregation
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

  // Minute-by-minute audio energy rollup
  const minuteEnergy = [];
  if (energyTimeline.length > 0) {
    const startMin = Math.floor(offsetSeconds / 60);
    const endMin = Math.floor((offsetSeconds + durationSeconds) / 60);
    for (let m = startMin; m <= endMin; m++) {
      const mStart = m * 60;
      const mEnd = (m + 1) * 60;
      const slice = energyTimeline.filter((w) => w.startSeconds >= mStart && w.startSeconds < mEnd);
      if (slice.length === 0) continue;
      const avgRms = slice.reduce((acc, w) => acc + w.rmsDbFS, 0) / slice.length;
      const minRms = Math.min(...slice.map((w) => w.rmsDbFS));
      const maxPeak = Math.max(...slice.map((w) => w.peakDbFS));
      minuteEnergy.push({
        minute: m + 1,
        startSeconds: mStart,
        endSeconds: Math.min(mEnd, Math.round((offsetSeconds + durationSeconds) * 100) / 100),
        avgRmsDbFS: Math.round(avgRms * 100) / 100,
        minRmsDbFS: Math.round(minRms * 100) / 100,
        maxPeakDbFS: Math.round(maxPeak * 100) / 100,
      });
    }
  }

  const rmsLinear = sampleCount > 0 ? Math.sqrt(sumSquares / sampleCount) : 0;
  const peakDbFS = toDb(peakLinear);
  const channelRmsDbFS = [];
  for (let ch = 0; ch < channels; ch++) {
    const chRms = totalFrames > 0 ? Math.sqrt(channelSumSq[ch] / totalFrames) : 0;
    channelRmsDbFS.push(toDb(chRms));
  }
  const channelImbalanceDb =
    channels >= 2
      ? Math.round(Math.abs(channelRmsDbFS[0] - channelRmsDbFS[1]) * 100) / 100
      : 0;

  return {
    sampleRate,
    channels,
    bitsPerSample,
    durationSeconds: Math.round(durationSeconds * 1000) / 1000,
    lufsIntegrated,
    lufsShortTermMax,
    peakDbFS,
    rmsDbFS: toDb(rmsLinear),
    channelRmsDbFS,
    channelImbalanceDb,
    clippedSamples,
    samplesAboveMinus1Db,
    exceedsMinus1DbCeiling: peakDbFS > -1.0,
    clippingRisk: clippedSamples > 0 || peakDbFS > -0.3 || samplesAboveMinus1Db > 0,
    silenceThresholdDb,
    minSilenceSeconds,
    deadAirSegments,
    minuteEnergy,
    energyTimeline,
  };
}
