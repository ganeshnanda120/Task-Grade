import { OBSTRUCTION_STATES } from './obstructionAnalyzer.js';
import { HEAD_DIRECTIONS } from './headPoseEstimator.js';

export const IDENTITY_STATES = {
  UNINITIALIZED: 'UNINITIALIZED',
  MATCHED: 'MATCHED',
  UNCERTAIN: 'UNCERTAIN',
  MISMATCH_SUSPECTED: 'MISMATCH_SUSPECTED',
  PARTICIPANT_CHANGED: 'PARTICIPANT_CHANGED'
};

export const DEFAULT_IDENTITY_CONFIG = {
  minFaceConfidence: 0.78,
  minBoxSizePx: 64,
  enrollmentSamplesRequired: 4,
  matchThreshold: 0.66,
  mismatchThreshold: 0.50,
  mismatchConfirmCount: 5,
  mismatchConfirmWindowMs: 2800,
  recoveryMatchCount: 2
};

export const createInitialIdentityState = () => ({
  enrollmentSamples: [],
  referenceEmbedding: null,
  referenceCapturedAtMs: null,
  status: IDENTITY_STATES.UNINITIALIZED,
  lastSimilarity: null,
  consecutiveMismatches: 0,
  mismatchStartedAtMs: null,
  consecutiveRecoveryMatches: 0,
  lastTrackId: null,
  lastEvaluatedAtMs: null
});

export const resetIdentityState = () => createInitialIdentityState();

export const cosineSimilarity = (a, b) => {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = Number(a[i] || 0);
    const vb = Number(b[i] || 0);
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
};

const computeNormalizedCentroid = (samples = []) => {
  if (!samples.length) return null;
  const dim = samples[0].length;
  const sum = new Float32Array(dim);
  for (const vec of samples) {
    for (let i = 0; i < dim; i += 1) {
      sum[i] += Number(vec[i] || 0);
    }
  }
  let norm = 0;
  for (let i = 0; i < dim; i += 1) {
    sum[i] /= samples.length;
    norm += sum[i] * sum[i];
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i += 1) {
    sum[i] /= norm;
  }
  return sum;
};

/**
 * Checks whether the current face frame has sufficient quality for identity comparison.
 * Rejects blurry, low-confidence, partial, side-turned, pitched, or poorly lit frames.
 */
export const isFaceQualitySufficientForIdentity = ({
  faceTrack,
  faceCount = 0,
  obstructionState = OBSTRUCTION_STATES.CLEAR,
  isBlurry = false,
  headDirection = HEAD_DIRECTIONS.FORWARD,
  frameWidth = 640,
  frameHeight = 480,
  config = DEFAULT_IDENTITY_CONFIG
}) => {
  if (faceCount !== 1 || !faceTrack || faceTrack.missedFrames > 0) return false;
  if (obstructionState !== OBSTRUCTION_STATES.CLEAR || isBlurry) return false;
  if (headDirection !== HEAD_DIRECTIONS.FORWARD) return false;
  if ((faceTrack.confidence ?? 0) < (config.minFaceConfidence ?? 0.78)) return false;
  if (faceTrack.isPartial) return false;

  const box = faceTrack.boundingBox;
  if (!box) return false;
  const minSize = config.minBoxSizePx ?? 64;
  if (box.width < minSize || box.height < minSize) return false;

  // Reject excessive vertical head pitch (looking sharply up/down) when keypoints exist
  const kp = faceTrack.keypoints;
  if (Array.isArray(kp) && kp.length >= 3 && kp[0] && kp[1] && kp[2]) {
    const eyeMidY = (kp[0].y + kp[1].y) / 2;
    const eyeDist = Math.hypot(kp[1].x - kp[0].x, kp[1].y - kp[0].y);
    if (eyeDist > 0.01) {
      const pitchRatio = (kp[2].y - eyeMidY) / eyeDist;
      if (pitchRatio < 0.05 || pitchRatio > 0.95) return false;
    }
  }

  const touchesEdge =
    box.originX <= 8 ||
    box.originY <= 8 ||
    box.originX + box.width >= frameWidth - 8 ||
    box.originY + box.height >= frameHeight - 8;
  return !touchesEdge;
};

/**
 * Evaluates a local facial embedding against the multi-sample registered participant reference.
 * - Collects multiple good-quality enrollment samples before locking referenceEmbedding.
 * - Never overwrites the locked reference when another person appears.
 * - Uses 4 states: MATCHED, UNCERTAIN, MISMATCH_SUSPECTED, PARTICIPANT_CHANGED.
 */
export const evaluateIdentitySample = ({
  state = createInitialIdentityState(),
  embedding = null,
  qualityOk = false,
  trackId = null,
  nowMs = Date.now(),
  config = DEFAULT_IDENTITY_CONFIG
}) => {
  if (!qualityOk || !embedding || embedding.length === 0) {
    return {
      ...state,
      status:
        state.status === IDENTITY_STATES.PARTICIPANT_CHANGED
          ? IDENTITY_STATES.PARTICIPANT_CHANGED
          : state.referenceEmbedding
          ? IDENTITY_STATES.UNCERTAIN
          : IDENTITY_STATES.UNINITIALIZED,
      lastEvaluatedAtMs: nowMs
    };
  }

  // 1. Multi-sample enrollment: average N good-quality frames before locking reference
  if (!state.referenceEmbedding) {
    const required = Math.max(1, config.enrollmentSamplesRequired ?? 4);
    const nextSamples = [...(state.enrollmentSamples || []), Float32Array.from(embedding)];
    if (nextSamples.length < required) {
      return {
        ...state,
        enrollmentSamples: nextSamples,
        status: IDENTITY_STATES.UNINITIALIZED,
        lastTrackId: trackId ?? state.lastTrackId,
        lastEvaluatedAtMs: nowMs
      };
    }
    const centroid = computeNormalizedCentroid(nextSamples);
    return {
      enrollmentSamples: nextSamples,
      referenceEmbedding: centroid,
      referenceCapturedAtMs: nowMs,
      status: IDENTITY_STATES.MATCHED,
      lastSimilarity: 1,
      consecutiveMismatches: 0,
      mismatchStartedAtMs: null,
      consecutiveRecoveryMatches: 0,
      lastTrackId: trackId ?? state.lastTrackId,
      lastEvaluatedAtMs: nowMs
    };
  }

  // Compare against centroid AND enrollment gallery (max similarity handles pose/expression)
  let maxSim = cosineSimilarity(state.referenceEmbedding, embedding);
  for (const refSample of state.enrollmentSamples || []) {
    const s = cosineSimilarity(refSample, embedding);
    if (s > maxSim) maxSim = s;
  }
  const similarity = Number(maxSim.toFixed(4));

  const matchThreshold = config.matchThreshold ?? 0.66;
  const mismatchThreshold = config.mismatchThreshold ?? 0.50;
  const confirmCount = config.mismatchConfirmCount ?? 5;
  const confirmWindowMs = config.mismatchConfirmWindowMs ?? 2800;
  const recoveryCount = config.recoveryMatchCount ?? 2;

  if (similarity >= matchThreshold) {
    if (state.status === IDENTITY_STATES.PARTICIPANT_CHANGED) {
      const nextRecovery = (state.consecutiveRecoveryMatches || 0) + 1;
      if (nextRecovery < recoveryCount) {
        return {
          ...state,
          status: IDENTITY_STATES.PARTICIPANT_CHANGED,
          lastSimilarity: similarity,
          consecutiveRecoveryMatches: nextRecovery,
          lastTrackId: trackId ?? state.lastTrackId,
          lastEvaluatedAtMs: nowMs
        };
      }
    }
    return {
      ...state,
      status: IDENTITY_STATES.MATCHED,
      lastSimilarity: similarity,
      consecutiveMismatches: 0,
      mismatchStartedAtMs: null,
      consecutiveRecoveryMatches: 0,
      lastTrackId: trackId ?? state.lastTrackId,
      lastEvaluatedAtMs: nowMs
    };
  }

  if (similarity < mismatchThreshold) {
    const nextMismatches = (state.consecutiveMismatches || 0) + 1;
    const mismatchStartedAtMs = state.mismatchStartedAtMs ?? nowMs;
    const elapsedMs = nowMs - mismatchStartedAtMs;
    const isConfirmed =
      state.status === IDENTITY_STATES.PARTICIPANT_CHANGED ||
      (nextMismatches >= confirmCount && elapsedMs >= confirmWindowMs);

    return {
      ...state,
      status: isConfirmed
        ? IDENTITY_STATES.PARTICIPANT_CHANGED
        : IDENTITY_STATES.MISMATCH_SUSPECTED,
      lastSimilarity: similarity,
      consecutiveMismatches: nextMismatches,
      mismatchStartedAtMs,
      consecutiveRecoveryMatches: 0,
      lastTrackId: trackId ?? state.lastTrackId,
      lastEvaluatedAtMs: nowMs
    };
  }

  // Ambiguous similarity band [mismatchThreshold, matchThreshold): UNCERTAIN
  return {
    ...state,
    status:
      state.status === IDENTITY_STATES.PARTICIPANT_CHANGED
        ? IDENTITY_STATES.PARTICIPANT_CHANGED
        : IDENTITY_STATES.UNCERTAIN,
    lastSimilarity: similarity,
    consecutiveRecoveryMatches: 0,
    lastTrackId: trackId ?? state.lastTrackId,
    lastEvaluatedAtMs: nowMs
  };
};
