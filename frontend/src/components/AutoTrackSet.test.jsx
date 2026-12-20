import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AutoTrackSet from './AutoTrackSet.jsx'
import { MP_LANDMARK, SQUAT_SIDE_PROFILE } from '../lib/auto-track-exercises.ts'

function makePoseLandmarks(kneeAngleDeg, hipAngleDeg = 170, visibility = 0.95) {
  const landmarks = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0.1 }))
  const L = 0.25
  const ankle = { x: 0.5, y: 0.85, z: 0, visibility }
  const shinLeanRad = kneeAngleDeg < 150 ? 0.25 : 0.02
  const knee = {
    x: ankle.x + Math.sin(shinLeanRad) * L,
    y: ankle.y - Math.cos(shinLeanRad) * L,
    z: 0,
    visibility,
  }
  const kaAngle = Math.atan2(ankle.y - knee.y, ankle.x - knee.x)
  const rad = (kneeAngleDeg * Math.PI) / 180
  let hipX = knee.x + Math.cos(kaAngle + rad) * L
  let hipY = knee.y + Math.sin(kaAngle + rad) * L
  if (kneeAngleDeg <= 95 && hipY <= knee.y + 0.02) {
    hipY = knee.y + 0.03
  }
  const hip = { x: hipX, y: hipY, z: 0, visibility }
  const hkAngle = Math.atan2(knee.y - hip.y, knee.x - hip.x)
  const hipRad = (hipAngleDeg * Math.PI) / 180
  const shoulder = {
    x: hip.x + Math.cos(hkAngle - hipRad) * 0.28,
    y: hip.y + Math.sin(hkAngle - hipRad) * 0.28,
    z: 0,
    visibility,
  }
  landmarks[MP_LANDMARK.LEFT_SHOULDER] = shoulder
  landmarks[MP_LANDMARK.LEFT_HIP] = hip
  landmarks[MP_LANDMARK.LEFT_KNEE] = knee
  landmarks[MP_LANDMARK.LEFT_ANKLE] = ankle
  return landmarks
}

describe('AutoTrackSet component', () => {
  let container
  let root
  let rafQueue = []
  let origGlobals = {}

  beforeEach(() => {
    const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>')
    origGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      requestAnimationFrame: globalThis.requestAnimationFrame,
      cancelAnimationFrame: globalThis.cancelAnimationFrame,
      MediaRecorder: globalThis.MediaRecorder,
    }
    globalThis.window = dom.window
    globalThis.document = dom.window.document
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    rafQueue = []
    globalThis.requestAnimationFrame = cb => {
      rafQueue.push(cb)
      return rafQueue.length
    }
    globalThis.cancelAnimationFrame = () => {
      rafQueue = []
    }
    globalThis.MediaRecorder = class DummyMediaRecorder {}
    try { localStorage.removeItem('opengym_autotrack_prefs_v1') } catch {}
    container = dom.window.document.getElementById('root')
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    globalThis.window = origGlobals.window
    globalThis.document = origGlobals.document
    globalThis.requestAnimationFrame = origGlobals.requestAnimationFrame
    globalThis.cancelAnimationFrame = origGlobals.cancelAnimationFrame
    globalThis.MediaRecorder = origGlobals.MediaRecorder
  })

  const clickButton = label => {
    const btn = [...container.querySelectorAll('button')].find(
      b => b.textContent.trim() === label || b.getAttribute('aria-label') === label,
    )
    if (!btn) throw new Error(`Button not found: ${label}`)
    btn.click()
  }

  const makeFakeStream = () => {
    const stop = vi.fn()
    return {
      stop,
      stream: { getTracks: () => [{ stop }] },
    }
  }

  const flushRaf = async count => {
    for (let i = 0; i < count; i++) {
      const next = rafQueue.shift()
      if (!next) break
      await act(async () => {
        next()
      })
    }
  }

  it('shows camera permission failure fallback without crashing', async () => {
    const onClose = vi.fn()
    const deniedErr = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })
    await act(async () => {
      root.render(
        <AutoTrackSet
          exerciseName="Barbell Squat"
          profile={SQUAT_SIDE_PROFILE}
          setLabelText="Set 1 · 100 kg"
          onConfirmSet={vi.fn()}
          onClose={onClose}
          getUserMediaFn={vi.fn().mockRejectedValue(deniedErr)}
        />,
      )
    })

    await act(async () => {
      clickButton('Arm camera')
    })

    expect(container.textContent).toContain('Camera access denied')
    expect(container.textContent).toContain('Log manually')
    await act(async () => {
      clickButton('Log manually')
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('count-only mode creates no recording, never auto-saves, supports manual correction, and saves confirmed count', async () => {
    const { stream, stop } = makeFakeStream()
    const onConfirmSet = vi.fn()
    const createClipRecorderFn = vi.fn()
    let clock = 0

    // Scripted pose sequence: arm standing -> 2 complete squats -> 3.5s standing rest
    const scriptedAngles = [
      ...Array(8).fill(175), // 0..700ms calibrating -> armed
      // Rep 1
      155, 140, 125, 105, 85, 85, 105, 130, 160, 175, 175, 175,
      // Rep 2
      140, 120, 95, 85, 85, 110, 140, 175, 175, 175,
      // Standing rest (4.5s at 100ms/frame = 45 frames)
      ...Array(45).fill(175),
    ]
    let frameIdx = 0
    const tracker = {
      delegate: 'CPU',
      detect: (_video, ts) => {
        const angle = scriptedAngles[Math.min(frameIdx++, scriptedAngles.length - 1)]
        return { timestampMs: ts, landmarks: makePoseLandmarks(angle) }
      },
      dispose: vi.fn(),
    }

    await act(async () => {
      root.render(
        <AutoTrackSet
          exerciseName="Barbell Squat"
          profile={SQUAT_SIDE_PROFILE}
          setLabelText="Set 1 · 100 kg"
          onConfirmSet={onConfirmSet}
          onClose={vi.fn()}
          getUserMediaFn={vi.fn().mockResolvedValue(stream)}
          createPoseTrackerFn={vi.fn().mockResolvedValue(tracker)}
          createClipRecorderFn={createClipRecorderFn}
          nowFn={() => {
            clock += 100
            return clock
          }}
        />,
      )
    })

    // Default mode is "Count only" -> arm camera
    await act(async () => {
      clickButton('Arm camera')
    })

    // Count-only mode MUST NOT instantiate a clip recorder
    expect(createClipRecorderFn).not.toHaveBeenCalled()

    // Step through scripted frames until review appears
    await flushRaf(scriptedAngles.length + 5)

    // Never auto-saves
    expect(onConfirmSet).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Review set')
    expect(container.querySelector('[data-testid="confirmed-rep-value"]')?.textContent).toBe('2')
    expect(container.textContent).toContain('Estimated from a single side camera view.')

    // Manual correction: bump 2 -> 3
    await act(async () => {
      clickButton('Increase reps')
    })
    expect(container.querySelector('[data-testid="confirmed-rep-value"]')?.textContent).toBe('3')

    // Confirm and save -> passes 3 and keeps camera armed (stream track not stopped)
    await act(async () => {
      clickButton('Save set')
    })
    expect(onConfirmSet).toHaveBeenCalledWith(3)
    expect(stop).not.toHaveBeenCalled()

    // Stop camera releases media tracks
    await act(async () => {
      clickButton('Stop camera')
    })
    expect(stop).toHaveBeenCalledTimes(1)
    expect(tracker.dispose).toHaveBeenCalledTimes(1)
  })

  it('record mode allows tap-to-seek on reps and releases temporary clip on discard', async () => {
    const { stream } = makeFakeStream()
    const onConfirmSet = vi.fn()
    let clock = 0
    let clipReleased = false
    const fakeClip = {
      blob: new Blob([new Uint8Array(2048)], { type: 'video/webm' }),
      url: 'blob:review-1',
      mimeType: 'video/webm',
      byteSize: 2048,
      recordingStartedAtMs: 0,
      initialSeekSec: 0,
      preRollIncluded: true,
      cappedByMemory: false,
      seekSecFor: ms => Math.round((ms / 1000) * 100) / 100,
      release: vi.fn(() => {
        clipReleased = true
      }),
      get released() {
        return clipReleased
      },
    }
    const fakeRecorder = {
      supported: true,
      mimeType: 'video/webm',
      startArmed: vi.fn(() => true),
      tickArmed: vi.fn(),
      markSetStart: vi.fn(),
      stopAndFinalize: vi.fn().mockResolvedValue(fakeClip),
      discard: vi.fn(),
    }

    const scriptedAngles = [
      ...Array(8).fill(175),
      140, 120, 95, 85, 85, 115, 145, 175, 175, 175,
      ...Array(45).fill(175),
    ]
    let frameIdx = 0
    const tracker = {
      delegate: 'CPU',
      detect: (_video, ts) => ({
        timestampMs: ts,
        landmarks: makePoseLandmarks(scriptedAngles[Math.min(frameIdx++, scriptedAngles.length - 1)]),
      }),
      dispose: vi.fn(),
    }

    await act(async () => {
      root.render(
        <AutoTrackSet
          exerciseName="Air Squat"
          profile={SQUAT_SIDE_PROFILE}
          setLabelText="Set 1"
          onConfirmSet={onConfirmSet}
          onClose={vi.fn()}
          getUserMediaFn={vi.fn().mockResolvedValue(stream)}
          createPoseTrackerFn={vi.fn().mockResolvedValue(tracker)}
          createClipRecorderFn={() => fakeRecorder}
          nowFn={() => {
            clock += 100
            return clock
          }}
        />,
      )
    })

    // Select "Record for review" mode
    await act(async () => {
      const radio = [...container.querySelectorAll('[role="radio"]')].find(el =>
        el.textContent.includes('Record for review'),
      )
      radio.click()
    })
    await act(async () => {
      clickButton('Arm camera')
    })
    expect(fakeRecorder.startArmed).toHaveBeenCalled()

    await flushRaf(scriptedAngles.length + 5)

    // Review video is rendered and tapping Rep 1 seeks to its timestamp
    const videoEl = container.querySelector('video')
    expect(videoEl).not.toBeNull()
    videoEl.play = vi.fn()
    await act(async () => {
      clickButton('Rep 1')
    })
    expect(videoEl.currentTime).toBeGreaterThan(0)

    // Discard releases the temporary clip and never calls onConfirmSet
    await act(async () => {
      clickButton('Discard')
    })
    expect(onConfirmSet).not.toHaveBeenCalled()
    expect(fakeClip.release).toHaveBeenCalledTimes(1)
    expect(clipReleased).toBe(true)
  })

  it('stops camera and releases resources on backgrounding without silently restarting', async () => {
    const { stream, stop } = makeFakeStream()
    const tracker = {
      delegate: 'CPU',
      detect: () => null,
      dispose: vi.fn(),
    }
    const getUserMediaFn = vi.fn().mockResolvedValue(stream)

    await act(async () => {
      root.render(
        <AutoTrackSet
          exerciseName="Barbell Squat"
          profile={SQUAT_SIDE_PROFILE}
          setLabelText="Set 1"
          onConfirmSet={vi.fn()}
          onClose={vi.fn()}
          getUserMediaFn={getUserMediaFn}
          createPoseTrackerFn={vi.fn().mockResolvedValue(tracker)}
        />,
      )
    })

    await act(async () => {
      clickButton('Arm camera')
    })
    expect(getUserMediaFn).toHaveBeenCalledTimes(1)

    // App moves to background -> stops tracks & shows paused-bg state
    await act(async () => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      document.dispatchEvent(new window.Event('visibilitychange'))
    })
    expect(stop).toHaveBeenCalledTimes(1)
    expect(tracker.dispose).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Camera stopped')

    // Returning to foreground MUST NOT silently restart getUserMedia
    await act(async () => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false })
      document.dispatchEvent(new window.Event('visibilitychange'))
    })
    expect(getUserMediaFn).toHaveBeenCalledTimes(1)
  })

  it('shows manual fallback when pose model fails to load', async () => {
    const { stream, stop } = makeFakeStream()
    await act(async () => {
      root.render(
        <AutoTrackSet
          exerciseName="Barbell Squat"
          profile={SQUAT_SIDE_PROFILE}
          setLabelText="Set 1"
          onConfirmSet={vi.fn()}
          onClose={vi.fn()}
          getUserMediaFn={vi.fn().mockResolvedValue(stream)}
          createPoseTrackerFn={vi.fn().mockRejectedValue(new Error('WASM load failed'))}
        />,
      )
    })

    await act(async () => {
      clickButton('Arm camera')
    })

    expect(container.textContent).toContain('Pose model unavailable')
    expect(container.textContent).toContain('Log manually')
    expect(stop).toHaveBeenCalledTimes(1)
  })
})
