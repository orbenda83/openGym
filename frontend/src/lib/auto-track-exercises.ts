// Exercise profiles and biomechanical geometry for on-device auto-tracking.
// Side-view squats are implemented first; future exercises can register a new profile here
// without changing the state machine or UI shell.

import type {
  DepthClassification,
  ExerciseAutoTrackProfile,
  FrameSample,
  PoseFrame,
  PoseLandmark,
} from './auto-track-types.ts'

// MediaPipe Pose Landmarker indices (BlazePose 33-point topology).
export const MP_LANDMARK = {
  LEFT_SHOULDER: 11,
  RIGHT_SHOULDER: 12,
  LEFT_HIP: 23,
  RIGHT_HIP: 24,
  LEFT_KNEE: 25,
  RIGHT_KNEE: 26,
  LEFT_ANKLE: 27,
  RIGHT_ANKLE: 28,
} as const

// Visibility thresholds: core tracking uses hip/knee/ankle; form metrics also require shoulder
// at a stricter confidence floor so single-view estimates are only shown when reliable.
export const SQUAT_VISIBILITY_CORE = 0.55
export const SQUAT_VISIBILITY_METRICS = 0.65

// Side-view squat angle and depth thresholds (degrees / femur-normalized units).
export const SQUAT_THRESHOLDS = {
  standingKneeMinDeg: 155,
  standingHipMinDeg: 145,
  descentStartKneeMaxDeg: 144,
  partialRepKneeMaxDeg: 135,
  completeRepKneeMaxDeg: 112,
  completeRepDepthKneeMaxDeg: 120,
  completeRepDepthNormMin: -0.12,
  belowParallelDepthNormMin: 0.04,
  parallelDepthNormMin: -0.05,
  lockoutKneeMinDeg: 162,
  lockoutHipMinDeg: 155,
} as const

function visOf(lm: PoseLandmark | undefined): number {
  if (!lm) return 0
  return typeof lm.visibility === 'number' && Number.isFinite(lm.visibility) ? lm.visibility : 1
}

/**
 * Interior angle at vertex `b` formed by segments `a -> b` and `c -> b`, in degrees [0, 180].
 */
export function angleDeg(a: PoseLandmark, b: PoseLandmark, c: PoseLandmark): number | null {
  const bax = a.x - b.x
  const bay = a.y - b.y
  const bcx = c.x - b.x
  const bcy = c.y - b.y
  const lenBA = Math.hypot(bax, bay)
  const lenBC = Math.hypot(bcx, bcy)
  if (lenBA < 1e-5 || lenBC < 1e-5) return null
  const cos = Math.max(-1, Math.min(1, (bax * bcx + bay * bcy) / (lenBA * lenBC)))
  return (Math.acos(cos) * 180) / Math.PI
}

function pickBestSide(landmarks: readonly PoseLandmark[]): {
  side: 'left' | 'right'
  shoulder: PoseLandmark | undefined
  hip: PoseLandmark | undefined
  knee: PoseLandmark | undefined
  ankle: PoseLandmark | undefined
  coreMinVis: number
  allMinVis: number
} {
  const lShoulder = landmarks[MP_LANDMARK.LEFT_SHOULDER]
  const lHip = landmarks[MP_LANDMARK.LEFT_HIP]
  const lKnee = landmarks[MP_LANDMARK.LEFT_KNEE]
  const lAnkle = landmarks[MP_LANDMARK.LEFT_ANKLE]

  const rShoulder = landmarks[MP_LANDMARK.RIGHT_SHOULDER]
  const rHip = landmarks[MP_LANDMARK.RIGHT_HIP]
  const rKnee = landmarks[MP_LANDMARK.RIGHT_KNEE]
  const rAnkle = landmarks[MP_LANDMARK.RIGHT_ANKLE]

  const lCoreMin = Math.min(visOf(lHip), visOf(lKnee), visOf(lAnkle))
  const rCoreMin = Math.min(visOf(rHip), visOf(rKnee), visOf(rAnkle))
  const lAllMin = Math.min(lCoreMin, visOf(lShoulder))
  const rAllMin = Math.min(rCoreMin, visOf(rShoulder))

  if (rCoreMin > lCoreMin || (rCoreMin === lCoreMin && rAllMin > lAllMin)) {
    return {
      side: 'right',
      shoulder: rShoulder,
      hip: rHip,
      knee: rKnee,
      ankle: rAnkle,
      coreMinVis: rCoreMin,
      allMinVis: rAllMin,
    }
  }
  return {
    side: 'left',
    shoulder: lShoulder,
    hip: lHip,
    knee: lKnee,
    ankle: lAnkle,
    coreMinVis: lCoreMin,
    allMinVis: lAllMin,
  }
}

export function extractSquatSideSample(frame: PoseFrame): FrameSample {
  const empty: FrameSample = {
    timestampMs: frame.timestampMs,
    trackingOk: false,
    metricsReliable: false,
    trackedSide: null,
    primaryAngleDeg: null,
    secondaryAngleDeg: null,
    depthMetric: null,
    isStanding: false,
    isPastStartThreshold: false,
    isAtCompleteDepth: false,
    isAtPartialDepth: false,
  }
  if (!frame.landmarks || frame.landmarks.length < 29) return empty

  const best = pickBestSide(frame.landmarks)
  if (!best.hip || !best.knee || !best.ankle || best.coreMinVis < SQUAT_VISIBILITY_CORE) {
    return empty
  }

  const kneeAngle = angleDeg(best.hip, best.knee, best.ankle)
  if (kneeAngle == null) return empty

  const hasShoulder = !!best.shoulder && visOf(best.shoulder) >= SQUAT_VISIBILITY_CORE
  const hipAngle = hasShoulder && best.shoulder ? angleDeg(best.shoulder, best.hip, best.knee) : null

  const femurLen = Math.hypot(best.hip.x - best.knee.x, best.hip.y - best.knee.y)
  // Image coordinates have y increasing downward: hip.y > knee.y means hip crease is below knee.
  const depthMetric = femurLen > 1e-4 ? (best.hip.y - best.knee.y) / femurLen : null

  const hipStandingOk = hipAngle == null || hipAngle >= SQUAT_THRESHOLDS.standingHipMinDeg
  const isStanding = kneeAngle >= SQUAT_THRESHOLDS.standingKneeMinDeg && hipStandingOk
  const isPastStartThreshold = kneeAngle <= SQUAT_THRESHOLDS.descentStartKneeMaxDeg
  const isAtPartialDepth = kneeAngle <= SQUAT_THRESHOLDS.partialRepKneeMaxDeg
  const isAtCompleteDepth =
    kneeAngle <= SQUAT_THRESHOLDS.completeRepKneeMaxDeg ||
    (depthMetric != null &&
      depthMetric >= SQUAT_THRESHOLDS.completeRepDepthNormMin &&
      kneeAngle <= SQUAT_THRESHOLDS.completeRepDepthKneeMaxDeg)

  const metricsReliable =
    best.allMinVis >= SQUAT_VISIBILITY_METRICS && hipAngle != null && depthMetric != null

  return {
    timestampMs: frame.timestampMs,
    trackingOk: true,
    metricsReliable,
    trackedSide: best.side,
    primaryAngleDeg: kneeAngle,
    secondaryAngleDeg: hipAngle,
    depthMetric,
    isStanding,
    isPastStartThreshold,
    isAtCompleteDepth,
    isAtPartialDepth,
  }
}

export function classifySquatDepth(
  maxDepthMetric: number,
  minKneeAngleDeg: number,
): DepthClassification {
  if (maxDepthMetric >= SQUAT_THRESHOLDS.belowParallelDepthNormMin || minKneeAngleDeg <= 92) {
    return 'below-parallel'
  }
  if (maxDepthMetric >= SQUAT_THRESHOLDS.parallelDepthNormMin || minKneeAngleDeg <= 108) {
    return 'parallel'
  }
  return 'above-parallel'
}

export function evaluateSquatLockout(
  returnKneeAngleDeg: number,
  returnHipAngleDeg: number | null,
): boolean {
  const hipOk = returnHipAngleDeg == null || returnHipAngleDeg >= SQUAT_THRESHOLDS.lockoutHipMinDeg
  return returnKneeAngleDeg >= SQUAT_THRESHOLDS.lockoutKneeMinDeg && hipOk
}

export const SQUAT_SIDE_PROFILE: ExerciseAutoTrackProfile = {
  id: 'squat-side',
  nameKey: 'Side-view squat',
  framingHintKey: 'Place your phone to the side so your full body stays in frame.',
  armedHintKey: 'Stand tall, then start squatting when ready.',
  metricDisclaimerKey: 'Estimated from a single side camera view.',
  extractSample: extractSquatSideSample,
  classifyDepth: classifySquatDepth,
  evaluateLockout: evaluateSquatLockout,
}

export const AUTO_TRACK_PROFILES: Record<string, ExerciseAutoTrackProfile> = {
  'squat-side': SQUAT_SIDE_PROFILE,
}

// Exclusions for exercises that contain the word "squat" in the catalogue but are not
// bilateral side-view squats (stretches, plyometric jumps, upper-body holds in a squat stance,
// single-leg / split variations).
const SQUAT_EXCLUSION_RE =
  /\b(jump|hop|plyo|stretch|mobility|yoga|pose|hold|isometric|wall\s+sit|pistol|shrimp|sissy|split|bulgarian|lunge|single[\s-]?leg|one[\s-]?leg|chin\s*up|pull\s*up|curl|row|press\s+with|pallof|twist|kick|walk|crawl|burpee|thruster)\b/i

const SQUAT_MATCH_RE = /\bsquats?\b/i

export interface ExerciseLike {
  readonly id?: string
  readonly n?: string
  readonly cat?: string
}

/**
 * Resolves the auto-tracking profile for an OpenGym exercise (catalogue or custom).
 * Returns null if the exercise does not yet have a supported local tracking profile.
 */
export function resolveAutoTrackProfile(
  exercise: ExerciseLike | null | undefined,
): ExerciseAutoTrackProfile | null {
  if (!exercise) return null
  const cat = (exercise.cat || '').toLowerCase()
  if (cat === 'stretching' || cat === 'mobility' || cat === 'yoga' || cat === 'plyometrics' || cat === 'cardio') {
    return null
  }
  const name = (exercise.n || '').trim()
  if (!name) return null
  if (SQUAT_MATCH_RE.test(name) && !SQUAT_EXCLUSION_RE.test(name)) {
    return SQUAT_SIDE_PROFILE
  }
  return null
}
