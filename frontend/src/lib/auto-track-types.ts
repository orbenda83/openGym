// Shared pure types for on-device auto-tracking (rep counting & form review).
// No DOM, React, or MediaPipe runtime imports so domain logic stays 100% testable in Node.

export interface PoseLandmark {
  readonly x: number
  readonly y: number
  readonly z?: number
  readonly visibility?: number
}

export interface PoseFrame {
  /** Monotonic timestamp in milliseconds (performance.now() or video frame clock). */
  readonly timestampMs: number
  /** MediaPipe 33-point normalized pose landmarks. */
  readonly landmarks: readonly PoseLandmark[]
}

export type AutoTrackMode = 'count' | 'record'

export type ExerciseProfileId = 'squat-side'

export type DepthClassification = 'below-parallel' | 'parallel' | 'above-parallel'

export type DetectorPhase = 'calibrating' | 'armed' | 'active' | 'set-ended'

export type ActiveSubPhase = 'descending' | 'bottom' | 'ascending' | 'standing'

export type SetEndReason = 'rest-timeout' | 'manual-finish'

/**
 * Per-frame extracted biomechanical sample produced by an exercise profile.
 * Future exercises (deadlift, bench press, push-up, etc.) implement the same shape.
 */
export interface FrameSample {
  readonly timestampMs: number
  /** Whether the core landmarks needed for rep detection meet the visibility floor. */
  readonly trackingOk: boolean
  /** Whether all landmarks needed for form metrics (depth, lockout, tempo) meet the stricter floor. */
  readonly metricsReliable: boolean
  /** Side of body currently tracked from the camera ('left' | 'right' | null). */
  readonly trackedSide: 'left' | 'right' | null
  /** Primary joint flexion angle in degrees (knee angle for squats; higher = more extended). */
  readonly primaryAngleDeg: number | null
  /** Secondary joint angle in degrees (hip angle for squats; higher = more extended). */
  readonly secondaryAngleDeg: number | null
  /** Exercise-specific depth metric (for squats: (hip.y - knee.y) / femurLength; >0 means hip below knee). */
  readonly depthMetric: number | null
  /** True when the athlete is in the exercise's upright/lockout rest posture. */
  readonly isStanding: boolean
  /** True when the athlete has crossed the movement-start threshold from rest posture. */
  readonly isPastStartThreshold: boolean
  /** True when the athlete has reached full-rep depth. */
  readonly isAtCompleteDepth: boolean
  /** True when the athlete has dipped far enough to count as a partial rep if they stand back up. */
  readonly isAtPartialDepth: boolean
}

export interface RepTempo {
  readonly eccentricSec: number
  readonly pauseSec: number
  readonly concentricSec: number
}

export interface RepRecord {
  /** 1-based sequence number across all attempts in the set. */
  readonly attemptIndex: number
  /** 1-based complete rep number, or null for partial reps. */
  readonly repNumber: number | null
  readonly complete: boolean
  readonly startMs: number
  readonly bottomMs: number
  readonly endMs: number
  /** Depth classification (only populated when required landmarks were reliable). */
  readonly depth: DepthClassification | null
  readonly minPrimaryAngleDeg: number | null
  /** Lockout assessment (only populated when required landmarks were reliable). */
  readonly lockoutOk: boolean | null
  readonly maxReturnAngleDeg: number | null
  /** Eccentric / pause / concentric tempo in seconds (only populated when landmarks were reliable). */
  readonly tempo: RepTempo | null
  readonly metricsReliable: boolean
}

export interface CompletedAutoSet {
  readonly profileId: ExerciseProfileId
  readonly startedAtMs: number
  readonly endedAtMs: number
  readonly completeReps: number
  readonly partialReps: number
  readonly reps: readonly RepRecord[]
  readonly endReason: SetEndReason
}

export interface DetectorConfig {
  /** Standing rest duration (ms) in a confidently tracked standing pose before ending the set. */
  readonly restEndMs: number
  /** Continuous standing duration (ms) required to arm from calibrating. */
  readonly minStandingHoldMs: number
  /** Continuous movement past start threshold (ms) required to confirm set start and ignore setup noise. */
  readonly sustainedDescentMs: number
  /** Minimum rep duration (ms) to filter out tracking glitches. */
  readonly minRepDurationMs: number
  /** Continuous standing return duration (ms) to confirm rep completion / lockout. */
  readonly repReturnHoldMs: number
}

export interface DetectorSnapshot {
  readonly phase: DetectorPhase
  readonly subPhase: ActiveSubPhase | null
  readonly completeReps: number
  readonly partialReps: number
  readonly reps: readonly RepRecord[]
  readonly trackingOk: boolean
  readonly metricsReliable: boolean
  readonly trackedSide: 'left' | 'right' | null
  readonly primaryAngleDeg: number | null
  readonly setStartedAtMs: number | null
  /** Milliseconds elapsed in confident standing rest during an active set. */
  readonly standingRestMs: number
  /** True when the detector sees early downward movement not yet confirmed as set start. */
  readonly descentCandidateActive: boolean
  readonly completedSet: CompletedAutoSet | null
}

export interface ExerciseAutoTrackProfile {
  readonly id: ExerciseProfileId
  readonly nameKey: string
  readonly framingHintKey: string
  readonly armedHintKey: string
  readonly metricDisclaimerKey: string
  readonly extractSample: (frame: PoseFrame) => FrameSample
  readonly classifyDepth: (maxDepthMetric: number, minPrimaryAngleDeg: number) => DepthClassification
  readonly evaluateLockout: (returnPrimaryAngleDeg: number, returnSecondaryAngleDeg: number | null) => boolean
}
