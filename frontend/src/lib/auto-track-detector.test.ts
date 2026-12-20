import { describe, expect, it } from 'vitest'
import {
  MP_LANDMARK,
  resolveAutoTrackProfile,
  SQUAT_SIDE_PROFILE,
} from './auto-track-exercises.ts'
import { createRepDetector } from './auto-track-detector.ts'
import type { PoseFrame, PoseLandmark } from './auto-track-types.ts'

/**
 * Builds a synthetic 33-point side-view MediaPipe pose frame with exact knee angle,
 * hip angle, and hip-vs-knee vertical depth.
 */
function makeSquatFrame(
  timestampMs: number,
  {
    kneeAngleDeg = 175,
    hipAngleDeg = 170,
    hipBelowKnee = false,
    visibility = 0.95,
    shoulderVisibility = visibility,
  }: {
    kneeAngleDeg?: number
    hipAngleDeg?: number
    hipBelowKnee?: boolean
    visibility?: number
    shoulderVisibility?: number
  } = {},
): PoseFrame {
  const landmarks: PoseLandmark[] = Array.from({ length: 33 }, () => ({
    x: 0.5,
    y: 0.5,
    z: 0,
    visibility: 0.1,
  }))

  // Place ankle at (0.5, 0.85), knee straight up or slightly forward at distance L = 0.25.
  const L = 0.25
  const ankle = { x: 0.5, y: 0.85, z: 0, visibility }
  const shinLeanRad = kneeAngleDeg < 150 ? 0.25 : 0.02
  const knee = {
    x: ankle.x + Math.sin(shinLeanRad) * L,
    y: ankle.y - Math.cos(shinLeanRad) * L,
    z: 0,
    visibility,
  }

  // Compute hip position such that interior angle (hip - knee - ankle) == kneeAngleDeg.
  // Vector knee -> ankle:
  const kaX = ankle.x - knee.x
  const kaY = ankle.y - knee.y
  const kaAngle = Math.atan2(kaY, kaX)
  // Rotate clockwise (towards -x / up) by kneeAngleDeg to place hip behind knee.
  const rad = (kneeAngleDeg * Math.PI) / 180
  let hipX = knee.x + Math.cos(kaAngle + rad) * L
  let hipY = knee.y + Math.sin(kaAngle + rad) * L
  if (hipBelowKnee && hipY <= knee.y + 0.02) {
    // Tilt shin slightly less so hip drops below knee while preserving knee angle.
    const extra = knee.y + 0.03 - hipY
    hipY += extra
    hipX -= extra * 0.15
  }
  const hip = { x: hipX, y: hipY, z: 0, visibility }

  // Place shoulder relative to hip using hipAngleDeg (shoulder - hip - knee).
  const hkX = knee.x - hip.x
  const hkY = knee.y - hip.y
  const hkAngle = Math.atan2(hkY, hkX)
  const hipRad = (hipAngleDeg * Math.PI) / 180
  const torsoLen = 0.28
  const shoulder = {
    x: hip.x + Math.cos(hkAngle - hipRad) * torsoLen,
    y: hip.y + Math.sin(hkAngle - hipRad) * torsoLen,
    z: 0,
    visibility: shoulderVisibility,
  }

  landmarks[MP_LANDMARK.LEFT_SHOULDER] = shoulder
  landmarks[MP_LANDMARK.LEFT_HIP] = hip
  landmarks[MP_LANDMARK.LEFT_KNEE] = knee
  landmarks[MP_LANDMARK.LEFT_ANKLE] = ankle

  return { timestampMs, landmarks }
}

function feedSegment(
  detector: ReturnType<typeof createRepDetector>,
  startMs: number,
  durationMs: number,
  stepMs: number,
  angleFn: (progress: number) => {
    kneeAngleDeg: number
    hipAngleDeg?: number
    hipBelowKnee?: boolean
    visibility?: number
    shoulderVisibility?: number
  },
): number {
  let t = startMs
  const end = startMs + durationMs
  while (t <= end) {
    const progress = durationMs > 0 ? Math.min(1, (t - startMs) / durationMs) : 1
    detector.update(makeSquatFrame(t, angleFn(progress)))
    t += stepMs
  }
  return t
}

function armStanding(
  detector: ReturnType<typeof createRepDetector>,
  startMs = 0,
  stepMs = 100,
): number {
  return feedSegment(detector, startMs, 600, stepMs, () => ({
    kneeAngleDeg: 175,
    hipAngleDeg: 172,
  }))
}

function performSquatRep(
  detector: ReturnType<typeof createRepDetector>,
  startMs: number,
  {
    bottomKneeDeg = 85,
    hipBelowKnee = true,
    eccentricMs = 1000,
    pauseMs = 200,
    concentricMs = 800,
    returnHoldMs = 300,
    stepMs = 100,
    shoulderVisibility = 0.95,
  } = {},
): number {
  let t = startMs
  t = feedSegment(detector, t, eccentricMs, stepMs, p => ({
    kneeAngleDeg: 175 - p * (175 - bottomKneeDeg),
    hipAngleDeg: 172 - p * 85,
    hipBelowKnee: hipBelowKnee && p > 0.8,
    shoulderVisibility,
  }))
  if (pauseMs > 0) {
    t = feedSegment(detector, t, pauseMs, stepMs, () => ({
      kneeAngleDeg: bottomKneeDeg,
      hipAngleDeg: 87,
      hipBelowKnee,
      shoulderVisibility,
    }))
  }
  t = feedSegment(detector, t, concentricMs, stepMs, p => ({
    kneeAngleDeg: bottomKneeDeg + p * (175 - bottomKneeDeg),
    hipAngleDeg: 87 + p * 85,
    hipBelowKnee: hipBelowKnee && p < 0.2,
    shoulderVisibility,
  }))
  t = feedSegment(detector, t, returnHoldMs, stepMs, () => ({
    kneeAngleDeg: 175,
    hipAngleDeg: 172,
    shoulderVisibility,
  }))
  return t
}

describe('resolveAutoTrackProfile', () => {
  it('matches bilateral squat exercises and excludes non-squat or plyo/split variations', () => {
    expect(resolveAutoTrackProfile({ id: '0026', n: 'barbell bench squat', cat: 'strength' })?.id).toBe('squat-side')
    expect(resolveAutoTrackProfile({ id: '3948', n: 'air squat', cat: 'calisthenics' })?.id).toBe('squat-side')
    expect(resolveAutoTrackProfile({ id: 'custom-1', n: 'Back Squat' })?.id).toBe('squat-side')
    expect(resolveAutoTrackProfile({ id: '0025', n: 'barbell bench press', cat: 'strength' })).toBeNull()
    expect(resolveAutoTrackProfile({ id: '4442', n: 'assisted bulgarian split squat', cat: 'strength' })).toBeNull()
    expect(resolveAutoTrackProfile({ id: '4970', n: 'assisted chin up (squat position)', cat: 'calisthenics' })).toBeNull()
    expect(resolveAutoTrackProfile({ id: '9999', n: 'squat stretch', cat: 'stretching' })).toBeNull()
  })
})

describe('createRepDetector (side-view squat)', () => {
  it('counts complete reps, computes form metrics, and auto-ends after standing rest across variable frame rates', () => {
    const detector = createRepDetector(SQUAT_SIDE_PROFILE, { restEndMs: 3500 })

    // 10 FPS (100ms step) for arming and rep 1, 25 FPS (40ms step) for rep 2, 12.5 FPS (80ms step) for rep 3
    let t = armStanding(detector, 0, 100)
    expect(detector.getSnapshot().phase).toBe('armed')

    t = performSquatRep(detector, t, { bottomKneeDeg: 84, stepMs: 100 })
    expect(detector.getSnapshot().phase).toBe('active')
    expect(detector.getSnapshot().completeReps).toBe(1)

    t = performSquatRep(detector, t, { bottomKneeDeg: 90, stepMs: 40 })
    t = performSquatRep(detector, t, { bottomKneeDeg: 88, stepMs: 80 })
    expect(detector.getSnapshot().completeReps).toBe(3)
    expect(detector.getSnapshot().partialReps).toBe(0)

    // Stand still for 3.6s -> auto-ends set
    feedSegment(detector, t, 3700, 100, () => ({ kneeAngleDeg: 175, hipAngleDeg: 172 }))
    const snap = detector.getSnapshot()
    expect(snap.phase).toBe('set-ended')
    expect(snap.completedSet?.endReason).toBe('rest-timeout')
    expect(snap.completedSet?.completeReps).toBe(3)
    expect(snap.completedSet?.partialReps).toBe(0)
    expect(snap.completedSet?.reps).toHaveLength(3)
    expect(snap.completedSet?.reps[0]?.metricsReliable).toBe(true)
    expect(snap.completedSet?.reps[0]?.depth).toBe('below-parallel')
    expect(snap.completedSet?.reps[0]?.lockoutOk).toBe(true)
    expect(snap.completedSet?.reps[0]?.tempo?.eccentricSec).toBeGreaterThanOrEqual(0.5)
    expect(snap.completedSet?.reps[0]?.tempo?.concentricSec).toBeGreaterThanOrEqual(0.4)
  })

  it('tracks partial reps separately without inflating complete rep count', () => {
    const detector = createRepDetector(SQUAT_SIDE_PROFILE, { restEndMs: 3000 })
    let t = armStanding(detector, 0)

    // 1 complete rep
    t = performSquatRep(detector, t, { bottomKneeDeg: 85 })
    // 1 shallow partial rep (128 deg -> past partial threshold 135, above complete threshold 112)
    t = performSquatRep(detector, t, { bottomKneeDeg: 128, hipBelowKnee: false })
    // 1 more complete rep
    t = performSquatRep(detector, t, { bottomKneeDeg: 90 })

    const snap = detector.getSnapshot()
    expect(snap.completeReps).toBe(2)
    expect(snap.partialReps).toBe(1)
    expect(snap.reps.map(r => r.complete)).toEqual([true, false, true])
    expect(snap.reps[1]?.repNumber).toBeNull()
  })

  it('ignores setup motion and brief tracking dips without starting a set', () => {
    const detector = createRepDetector(SQUAT_SIDE_PROFILE)
    let t = armStanding(detector, 0)
    expect(detector.getSnapshot().phase).toBe('armed')

    // Small knee bend during walkout (149 deg) for 1 second -> stays armed
    t = feedSegment(detector, t, 1000, 100, () => ({ kneeAngleDeg: 149, hipAngleDeg: 162 }))
    expect(detector.getSnapshot().phase).toBe('armed')

    // Brief 160ms dip past descent threshold (138 deg), then back to standing -> ignored (< 280ms sustained)
    t = feedSegment(detector, t, 160, 40, () => ({ kneeAngleDeg: 138, hipAngleDeg: 150 }))
    t = feedSegment(detector, t, 500, 100, () => ({ kneeAngleDeg: 175, hipAngleDeg: 172 }))
    expect(detector.getSnapshot().phase).toBe('armed')
    expect(detector.getSnapshot().completeReps).toBe(0)
  })

  it('keeps the set open during a long pause at the bottom of a squat', () => {
    const detector = createRepDetector(SQUAT_SIDE_PROFILE, { restEndMs: 3000 })
    let t = armStanding(detector, 0)

    // Pause for 5.5s at the bottom (> 3s rest timeout)
    t = performSquatRep(detector, t, {
      bottomKneeDeg: 82,
      pauseMs: 5500,
      stepMs: 100,
    })

    const snap = detector.getSnapshot()
    expect(snap.phase).toBe('active')
    expect(snap.completeReps).toBe(1)
    expect(snap.reps[0]?.tempo?.pauseSec).toBeGreaterThanOrEqual(5)
  })

  it('keeps the set open during brief occlusion and resumes counting cleanly', () => {
    const detector = createRepDetector(SQUAT_SIDE_PROFILE, { restEndMs: 3000 })
    let t = armStanding(detector, 0)

    t = performSquatRep(detector, t, { bottomKneeDeg: 86 })
    expect(detector.getSnapshot().completeReps).toBe(1)

    // Stand for 2s (less than 3s restEndMs), then occluded for 2.5s
    t = feedSegment(detector, t, 2000, 100, () => ({ kneeAngleDeg: 175, hipAngleDeg: 172 }))
    t = feedSegment(detector, t, 2500, 100, () => ({ kneeAngleDeg: 175, visibility: 0.1 }))

    // Occlusion must NOT have ended the set
    expect(detector.getSnapshot().phase).toBe('active')
    expect(detector.getSnapshot().standingRestMs).toBe(0)

    // Perform rep 2 after occlusion clears
    t = performSquatRep(detector, t, { bottomKneeDeg: 88 })
    expect(detector.getSnapshot().completeReps).toBe(2)
  })

  it('omits depth, lockout, and tempo when shoulder landmark reliability is low', () => {
    const detector = createRepDetector(SQUAT_SIDE_PROFILE)
    let t = armStanding(detector, 0)

    t = performSquatRep(detector, t, {
      bottomKneeDeg: 85,
      shoulderVisibility: 0.3,
    })

    const snap = detector.getSnapshot()
    expect(snap.completeReps).toBe(1)
    expect(snap.reps[0]?.metricsReliable).toBe(false)
    expect(snap.reps[0]?.depth).toBeNull()
    expect(snap.reps[0]?.lockoutOk).toBeNull()
    expect(snap.reps[0]?.tempo).toBeNull()
  })

  it('supports manual finish and re-arming for consecutive sets', () => {
    const detector = createRepDetector(SQUAT_SIDE_PROFILE, { restEndMs: 4000 })
    let t = armStanding(detector, 0)
    t = performSquatRep(detector, t, { bottomKneeDeg: 85 })

    const set1 = detector.finishSet(t)
    expect(set1?.endReason).toBe('manual-finish')
    expect(set1?.completeReps).toBe(1)
    expect(detector.getSnapshot().phase).toBe('set-ended')

    // Re-arm for consecutive set 2
    detector.rearm(false)
    expect(detector.getSnapshot().phase).toBe('calibrating')
    expect(detector.getSnapshot().completeReps).toBe(0)

    t = armStanding(detector, t + 500)
    t = performSquatRep(detector, t, { bottomKneeDeg: 85 })
    t = performSquatRep(detector, t, { bottomKneeDeg: 85 })
    const set2 = detector.finishSet(t)
    expect(set2?.completeReps).toBe(2)
  })
})
