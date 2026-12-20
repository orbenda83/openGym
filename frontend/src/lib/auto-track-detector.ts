// Pure, timestamp-driven rep counting and automatic set boundary state machine.
// Works across variable frame rates, ignores setup motion and brief tracking noise,
// keeps the set open during bottom pauses and brief occlusion, and tracks partial reps separately.

import type {
  ActiveSubPhase,
  CompletedAutoSet,
  DetectorConfig,
  DetectorPhase,
  DetectorSnapshot,
  ExerciseAutoTrackProfile,
  FrameSample,
  PoseFrame,
  RepRecord,
  RepTempo,
  SetEndReason,
} from './auto-track-types.ts'

export const DEFAULT_DETECTOR_CONFIG: DetectorConfig = {
  restEndMs: 4000,
  minStandingHoldMs: 400,
  sustainedDescentMs: 280,
  minRepDurationMs: 600,
  repReturnHoldMs: 120,
}

export const REST_END_OPTIONS_SEC = [3, 4, 5, 6] as const

interface InProgressRep {
  startMs: number
  bottomMs: number
  bottomStartMs: number
  bottomEndMs: number
  minPrimaryAngleDeg: number
  maxDepthMetric: number
  reachedCompleteDepth: boolean
  reachedPartialDepth: boolean
  /** True only if every key phase frame had reliable form landmarks. */
  metricsReliable: boolean
  standingReturnStartMs: number | null
  returnPrimaryAngleDeg: number | null
  returnSecondaryAngleDeg: number | null
}

export interface RepDetector {
  readonly profile: ExerciseAutoTrackProfile
  readonly config: DetectorConfig
  /** Feed one timestamped pose frame and receive the updated immutable snapshot. */
  update: (frame: PoseFrame) => DetectorSnapshot
  /** Manually end an active set (e.g. "Finish set" button). Returns completed set or null if not active. */
  finishSet: (timestampMs: number) => CompletedAutoSet | null
  /** Re-arm the detector for the next consecutive set without stopping the camera. */
  rearm: (alreadyStanding?: boolean) => DetectorSnapshot
  /** Full reset back to calibrating. */
  reset: () => DetectorSnapshot
  /** Read the latest snapshot without advancing state. */
  getSnapshot: () => DetectorSnapshot
  /** Update configurable standing rest timeout (ms). */
  setRestEndMs: (restEndMs: number) => void
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function computeTempo(
  startMs: number,
  bottomStartMs: number,
  bottomEndMs: number,
  endMs: number,
): RepTempo {
  const eccentricMs = Math.max(0, bottomStartMs - startMs)
  const pauseMs = Math.max(0, bottomEndMs - bottomStartMs)
  const concentricMs = Math.max(0, endMs - bottomEndMs)
  return {
    eccentricSec: round1(eccentricMs / 1000),
    pauseSec: round1(pauseMs / 1000),
    concentricSec: round1(concentricMs / 1000),
  }
}

export function createRepDetector(
  profile: ExerciseAutoTrackProfile,
  partialConfig: Partial<DetectorConfig> = {},
): RepDetector {
  let config: DetectorConfig = { ...DEFAULT_DETECTOR_CONFIG, ...partialConfig }

  let phase: DetectorPhase = 'calibrating'
  let subPhase: ActiveSubPhase | null = null
  let reps: RepRecord[] = []
  let completeReps = 0
  let partialReps = 0
  let setStartedAtMs: number | null = null
  let completedSet: CompletedAutoSet | null = null

  // Standing stability tracking for calibrating -> armed
  let standingHoldStartMs: number | null = null

  // Sustained descent candidate while armed
  let descentCandidateStartMs: number | null = null
  let descentCandidateMinAngle: number | null = null
  let descentCandidateMaxDepth: number | null = null
  let descentCandidateReliable = true

  // Active rep tracking
  let activeRep: InProgressRep | null = null
  let standingRestStartMs: number | null = null

  // Latest frame telemetry
  let lastTrackingOk = false
  let lastMetricsReliable = false
  let lastTrackedSide: 'left' | 'right' | null = null
  let lastPrimaryAngleDeg: number | null = null
  let lastTimestampMs = 0

  function makeSnapshot(): DetectorSnapshot {
    const standingRestMs =
      phase === 'active' && subPhase === 'standing' && standingRestStartMs != null
        ? Math.max(0, lastTimestampMs - standingRestStartMs)
        : 0

    return {
      phase,
      subPhase,
      completeReps,
      partialReps,
      reps: reps.slice(),
      trackingOk: lastTrackingOk,
      metricsReliable: lastMetricsReliable,
      trackedSide: lastTrackedSide,
      primaryAngleDeg: lastPrimaryAngleDeg,
      setStartedAtMs,
      standingRestMs,
      descentCandidateActive: phase === 'armed' && descentCandidateStartMs != null,
      completedSet,
    }
  }

  function clearDescentCandidate(): void {
    descentCandidateStartMs = null
    descentCandidateMinAngle = null
    descentCandidateMaxDepth = null
    descentCandidateReliable = true
  }

  function commitRep(rep: InProgressRep, endMs: number): void {
    if (endMs - rep.startMs < config.minRepDurationMs) return
    if (!rep.reachedCompleteDepth && !rep.reachedPartialDepth) return

    const complete = rep.reachedCompleteDepth
    const attemptIndex = reps.length + 1
    let repNumber: number | null = null
    if (complete) {
      completeReps += 1
      repNumber = completeReps
    } else {
      partialReps += 1
    }

    const reliable = rep.metricsReliable && rep.returnPrimaryAngleDeg != null
    const depth = reliable
      ? profile.classifyDepth(rep.maxDepthMetric, rep.minPrimaryAngleDeg)
      : null
    const lockoutOk =
      reliable && rep.returnPrimaryAngleDeg != null
        ? profile.evaluateLockout(rep.returnPrimaryAngleDeg, rep.returnSecondaryAngleDeg)
        : null
    const tempo = reliable
      ? computeTempo(rep.startMs, rep.bottomStartMs, rep.bottomEndMs, endMs)
      : null

    reps.push({
      attemptIndex,
      repNumber,
      complete,
      startMs: rep.startMs,
      bottomMs: rep.bottomMs,
      endMs,
      depth,
      minPrimaryAngleDeg: reliable ? Math.round(rep.minPrimaryAngleDeg) : null,
      lockoutOk,
      maxReturnAngleDeg:
        reliable && rep.returnPrimaryAngleDeg != null
          ? Math.round(rep.returnPrimaryAngleDeg)
          : null,
      tempo,
      metricsReliable: reliable,
    })
  }

  function finalizeSet(timestampMs: number, endReason: SetEndReason): CompletedAutoSet {
    const endedAtMs = Math.max(timestampMs, setStartedAtMs ?? timestampMs)
    const result: CompletedAutoSet = {
      profileId: profile.id,
      startedAtMs: setStartedAtMs ?? endedAtMs,
      endedAtMs,
      completeReps,
      partialReps,
      reps: reps.slice(),
      endReason,
    }
    phase = 'set-ended'
    subPhase = null
    activeRep = null
    standingRestStartMs = null
    completedSet = result
    return result
  }

  function startRepFromSample(sample: FrameSample, startMs: number, initialMinAngle?: number, initialMaxDepth?: number, initialReliable?: boolean): void {
    const angle = sample.primaryAngleDeg ?? 180
    const depth = sample.depthMetric ?? -1
    const minAngle = initialMinAngle != null ? Math.min(initialMinAngle, angle) : angle
    const maxDepth = initialMaxDepth != null ? Math.max(initialMaxDepth, depth) : depth
    activeRep = {
      startMs,
      bottomMs: sample.timestampMs,
      bottomStartMs: sample.timestampMs,
      bottomEndMs: sample.timestampMs,
      minPrimaryAngleDeg: minAngle,
      maxDepthMetric: maxDepth,
      reachedCompleteDepth: sample.isAtCompleteDepth,
      reachedPartialDepth: sample.isAtPartialDepth,
      metricsReliable: (initialReliable ?? true) && sample.metricsReliable,
      standingReturnStartMs: null,
      returnPrimaryAngleDeg: null,
      returnSecondaryAngleDeg: null,
    }
    subPhase = 'descending'
    standingRestStartMs = null
  }

  function handleCalibrating(sample: FrameSample): void {
    if (!sample.trackingOk || !sample.isStanding) {
      standingHoldStartMs = null
      return
    }
    if (standingHoldStartMs == null) {
      standingHoldStartMs = sample.timestampMs
      return
    }
    if (sample.timestampMs - standingHoldStartMs >= config.minStandingHoldMs) {
      phase = 'armed'
      standingHoldStartMs = null
      clearDescentCandidate()
    }
  }

  function handleArmed(sample: FrameSample): void {
    if (!sample.trackingOk) {
      // Brief tracking dropout while armed cancels any unconfirmed setup movement.
      clearDescentCandidate()
      return
    }

    if (sample.isPastStartThreshold) {
      const angle = sample.primaryAngleDeg ?? 180
      const depth = sample.depthMetric ?? -1
      if (descentCandidateStartMs == null) {
        descentCandidateStartMs = sample.timestampMs
        descentCandidateMinAngle = angle
        descentCandidateMaxDepth = depth
        descentCandidateReliable = sample.metricsReliable
      } else {
        descentCandidateMinAngle = Math.min(descentCandidateMinAngle ?? angle, angle)
        descentCandidateMaxDepth = Math.max(descentCandidateMaxDepth ?? depth, depth)
        descentCandidateReliable = descentCandidateReliable && sample.metricsReliable
      }

      if (sample.timestampMs - descentCandidateStartMs >= config.sustainedDescentMs) {
        const confirmedStartMs = descentCandidateStartMs
        const minAngle = descentCandidateMinAngle ?? angle
        const maxDepth = descentCandidateMaxDepth ?? depth
        const reliable = descentCandidateReliable
        clearDescentCandidate()

        phase = 'active'
        setStartedAtMs = confirmedStartMs
        reps = []
        completeReps = 0
        partialReps = 0
        completedSet = null
        startRepFromSample(sample, confirmedStartMs, minAngle, maxDepth, reliable)
      }
      return
    }

    // Returned above descent threshold before sustained duration -> setup noise, stay armed.
    clearDescentCandidate()
  }

  function handleActive(sample: FrameSample): void {
    if (!sample.trackingOk) {
      // Brief occlusion leaves the set open and resets the standing rest timer so occlusion
      // never ends a set prematurely.
      standingRestStartMs = null
      if (activeRep) {
        activeRep.standingReturnStartMs = null
      }
      return
    }

    const angle = sample.primaryAngleDeg ?? 180
    const depth = sample.depthMetric ?? -1

    if (!activeRep) {
      // Currently standing between reps inside an active set.
      if (sample.isPastStartThreshold) {
        startRepFromSample(sample, sample.timestampMs)
        return
      }

      if (sample.isStanding) {
        subPhase = 'standing'
        if (standingRestStartMs == null) {
          standingRestStartMs = sample.timestampMs
        } else if (sample.timestampMs - standingRestStartMs >= config.restEndMs) {
          if (completeReps === 0 && partialReps === 0) {
            // False-start with zero reps and zero partials: quietly return to armed instead
            // of popping an empty review.
            phase = 'armed'
            subPhase = null
            setStartedAtMs = null
            standingRestStartMs = null
          } else {
            finalizeSet(sample.timestampMs, 'rest-timeout')
          }
        }
      } else {
        // Not confidently standing (e.g. slight knee bend) -> do not advance rest timeout.
        standingRestStartMs = null
      }
      return
    }

    // An active rep is in progress: update extrema and bottom pause window.
    activeRep.metricsReliable = activeRep.metricsReliable && sample.metricsReliable

    if (sample.isAtCompleteDepth) activeRep.reachedCompleteDepth = true
    if (sample.isAtPartialDepth) activeRep.reachedPartialDepth = true

    if (depth > activeRep.maxDepthMetric) {
      activeRep.maxDepthMetric = depth
    }

    // Track bottom of movement: any frame within 4 degrees of the deepest knee angle extends
    // the pause window at the bottom.
    const BOTTOM_BAND_DEG = 4
    if (angle < activeRep.minPrimaryAngleDeg - 1.5) {
      activeRep.minPrimaryAngleDeg = angle
      activeRep.bottomMs = sample.timestampMs
      activeRep.bottomStartMs = sample.timestampMs
      activeRep.bottomEndMs = sample.timestampMs
      subPhase = 'descending'
    } else if (angle <= activeRep.minPrimaryAngleDeg + BOTTOM_BAND_DEG) {
      if (angle < activeRep.minPrimaryAngleDeg) {
        activeRep.minPrimaryAngleDeg = angle
        activeRep.bottomMs = sample.timestampMs
      }
      activeRep.bottomEndMs = sample.timestampMs
      subPhase = 'bottom'
    } else if (!sample.isStanding) {
      subPhase = 'ascending'
    }

    // Check return to standing (rep completion).
    if (sample.isStanding) {
      if (activeRep.standingReturnStartMs == null) {
        activeRep.standingReturnStartMs = sample.timestampMs
        activeRep.returnPrimaryAngleDeg = angle
        activeRep.returnSecondaryAngleDeg = sample.secondaryAngleDeg
      } else {
        activeRep.returnPrimaryAngleDeg = Math.max(activeRep.returnPrimaryAngleDeg ?? angle, angle)
        if (sample.secondaryAngleDeg != null) {
          activeRep.returnSecondaryAngleDeg = Math.max(
            activeRep.returnSecondaryAngleDeg ?? sample.secondaryAngleDeg,
            sample.secondaryAngleDeg,
          )
        }
      }

      if (sample.timestampMs - activeRep.standingReturnStartMs >= config.repReturnHoldMs) {
        const finishedRep = activeRep
        const repEndMs = activeRep.standingReturnStartMs
        activeRep = null
        commitRep(finishedRep, repEndMs)
        subPhase = 'standing'
        standingRestStartMs = repEndMs
      }
    } else {
      activeRep.standingReturnStartMs = null
      activeRep.returnPrimaryAngleDeg = null
      activeRep.returnSecondaryAngleDeg = null
    }
  }

  function update(frame: PoseFrame): DetectorSnapshot {
    // Guard against non-monotonic timestamps.
    const ts = Math.max(frame.timestampMs, lastTimestampMs)
    lastTimestampMs = ts
    const sample = profile.extractSample({ timestampMs: ts, landmarks: frame.landmarks })

    lastTrackingOk = sample.trackingOk
    lastMetricsReliable = sample.metricsReliable
    lastTrackedSide = sample.trackedSide
    lastPrimaryAngleDeg = sample.primaryAngleDeg

    if (phase === 'calibrating') {
      handleCalibrating(sample)
    } else if (phase === 'armed') {
      handleArmed(sample)
    } else if (phase === 'active') {
      handleActive(sample)
    }
    // 'set-ended' stays frozen until rearm() or reset() is called.

    return makeSnapshot()
  }

  function finishSet(timestampMs: number): CompletedAutoSet | null {
    if (phase !== 'active') return null
    const ts = Math.max(timestampMs, lastTimestampMs)
    lastTimestampMs = ts
    // If the lifter had already returned to standing and was only waiting on repReturnHoldMs,
    // commit that completed rep before closing.
    if (activeRep && activeRep.standingReturnStartMs != null) {
      commitRep(activeRep, activeRep.standingReturnStartMs)
      activeRep = null
    }
    return finalizeSet(ts, 'manual-finish')
  }

  function rearm(alreadyStanding = false): DetectorSnapshot {
    phase = alreadyStanding ? 'armed' : 'calibrating'
    subPhase = null
    reps = []
    completeReps = 0
    partialReps = 0
    setStartedAtMs = null
    completedSet = null
    standingHoldStartMs = null
    activeRep = null
    standingRestStartMs = null
    clearDescentCandidate()
    return makeSnapshot()
  }

  function reset(): DetectorSnapshot {
    lastTrackingOk = false
    lastMetricsReliable = false
    lastTrackedSide = null
    lastPrimaryAngleDeg = null
    lastTimestampMs = 0
    return rearm(false)
  }

  return {
    profile,
    get config() {
      return config
    },
    update,
    finishSet,
    rearm,
    reset,
    getSnapshot: makeSnapshot,
    setRestEndMs(restEndMs: number) {
      config = { ...config, restEndMs: Math.max(1500, Math.min(15000, restEndMs)) }
    },
  }
}
