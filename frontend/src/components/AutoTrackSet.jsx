// On-device automatic rep counting and set review overlay.
// Uses MediaPipe Pose Landmarker (lazy-loaded) + local rule-based detector state machine.
// Camera frames, landmarks, and review clips stay strictly on-device and in memory.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { t, tn } from '../lib/i18n.js'
import { beep, vibrate } from '../lib/sound.js'
import Icon from './Icon.jsx'
import { Button } from './ui.jsx'
import { MP_LANDMARK } from '../lib/auto-track-exercises.ts'
import {
  createRepDetector,
  DEFAULT_DETECTOR_CONFIG,
  REST_END_OPTIONS_SEC,
} from '../lib/auto-track-detector.ts'
import { createPoseTracker } from '../lib/auto-track-pose.ts'
import {
  createClipRecorder,
  saveReviewClipToDevice,
} from '../lib/auto-track-recorder.ts'
import './AutoTrackSet.css'

// Target ~15 FPS for pose inference so workout controls stay responsive on mid-range phones.
const INFERENCE_INTERVAL_MS = 66
const PREFS_KEY = 'opengym_autotrack_prefs_v1'

function loadPrefs(fallbackRestSec) {
  try {
    if (typeof localStorage === 'undefined') return { mode: 'count', restSec: fallbackRestSec }
    const raw = localStorage.getItem(PREFS_KEY)
    if (!raw) return { mode: 'count', restSec: fallbackRestSec }
    const parsed = JSON.parse(raw)
    const mode = parsed?.mode === 'record' ? 'record' : 'count'
    const restSec = REST_END_OPTIONS_SEC.includes(parsed?.restSec) ? parsed.restSec : fallbackRestSec
    return { mode, restSec }
  } catch {
    return { mode: 'count', restSec: fallbackRestSec }
  }
}

function savePrefs(mode, restSec) {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(PREFS_KEY, JSON.stringify({ mode, restSec }))
  } catch {
    // Ignore storage quota / private-browsing errors.
  }
}

const SIDE_BONES = [
  [MP_LANDMARK.LEFT_SHOULDER, MP_LANDMARK.LEFT_HIP],
  [MP_LANDMARK.LEFT_HIP, MP_LANDMARK.LEFT_KNEE],
  [MP_LANDMARK.LEFT_KNEE, MP_LANDMARK.LEFT_ANKLE],
  [MP_LANDMARK.RIGHT_SHOULDER, MP_LANDMARK.RIGHT_HIP],
  [MP_LANDMARK.RIGHT_HIP, MP_LANDMARK.RIGHT_KNEE],
  [MP_LANDMARK.RIGHT_KNEE, MP_LANDMARK.RIGHT_ANKLE],
]

function drawSkeleton(canvas, landmarks, trackedSide, mirrored) {
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const w = canvas.width
  const h = canvas.height
  ctx.clearRect(0, 0, w, h)
  if (!landmarks.length || !trackedSide) return

  const indices =
    trackedSide === 'left'
      ? [MP_LANDMARK.LEFT_SHOULDER, MP_LANDMARK.LEFT_HIP, MP_LANDMARK.LEFT_KNEE, MP_LANDMARK.LEFT_ANKLE]
      : [MP_LANDMARK.RIGHT_SHOULDER, MP_LANDMARK.RIGHT_HIP, MP_LANDMARK.RIGHT_KNEE, MP_LANDMARK.RIGHT_ANKLE]

  const bones = trackedSide === 'left' ? SIDE_BONES.slice(0, 3) : SIDE_BONES.slice(3, 6)
  const px = x => (mirrored ? (1 - x) * w : x * w)
  const py = y => y * h

  const scaleBase = Math.min(w, h)
  const lineWidth = Math.max(2, Math.round(scaleBase * 0.006))
  const jointRadius = Math.max(4, Math.round(scaleBase * 0.009))

  ctx.strokeStyle = 'rgba(72, 219, 172, 0.9)'
  ctx.lineWidth = lineWidth
  ctx.lineCap = 'round'
  for (const [aIdx, bIdx] of bones) {
    const a = landmarks[aIdx]
    const b = landmarks[bIdx]
    if (!a || !b) continue
    if ((a.visibility ?? 1) < 0.45 || (b.visibility ?? 1) < 0.45) continue
    ctx.beginPath()
    ctx.moveTo(px(a.x), py(a.y))
    ctx.lineTo(px(b.x), py(b.y))
    ctx.stroke()
  }

  ctx.fillStyle = '#ffffff'
  for (const idx of indices) {
    const lm = landmarks[idx]
    if (!lm || (lm.visibility ?? 1) < 0.45) continue
    ctx.beginPath()
    ctx.arc(px(lm.x), py(lm.y), jointRadius, 0, Math.PI * 2)
    ctx.fill()
  }
}

function depthText(depth) {
  if (depth === 'below-parallel') return t('Below parallel')
  if (depth === 'parallel') return t('Parallel')
  return t('Above parallel')
}

export default function AutoTrackSet({
  exerciseName,
  profile,
  setLabelText,
  onConfirmSet,
  onClose,
  soundEnabled = true,
  vibrateEnabled = true,
  createPoseTrackerFn = createPoseTracker,
  createClipRecorderFn = createClipRecorder,
  saveClipFn = saveReviewClipToDevice,
  getUserMediaFn,
  nowFn = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  initialRestSec = DEFAULT_DETECTOR_CONFIG.restEndMs / 1000,
}) {
  const initialPrefs = useMemo(() => loadPrefs(initialRestSec), [initialRestSec])
  const [screen, setScreen] = useState('setup')
  const [mode, setMode] = useState(initialPrefs.mode)
  const [restSec, setRestSec] = useState(initialPrefs.restSec)
  const [facing, setFacing] = useState('environment')
  const [loadingModel, setLoadingModel] = useState(false)
  const [liveError, setLiveError] = useState(null)
  const [cameraReady, setCameraReady] = useState(false)

  const detectorRef = useRef(null)
  if (!detectorRef.current) {
    detectorRef.current = createRepDetector(profile, { restEndMs: restSec * 1000 })
  }

  const [snapshot, setSnapshot] = useState(() => detectorRef.current.getSnapshot())
  const [reviewSet, setReviewSet] = useState(null)
  const [confirmedReps, setConfirmedReps] = useState(0)
  const [reviewClip, setReviewClip] = useState(null)
  const [selectedRepIdx, setSelectedRepIdx] = useState(null)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [savingVideo, setSavingVideo] = useState(false)
  const [videoSavedNotice, setVideoSavedNotice] = useState(false)
  const [setsLoggedCount, setSetsLoggedCount] = useState(0)

  const videoRef = useRef(null)
  const canvasRef = useRef(null)
  const reviewVideoRef = useRef(null)

  const streamRef = useRef(null)
  const trackerRef = useRef(null)
  const recorderRef = useRef(null)
  const rafRef = useRef(null)
  const lastInferAtRef = useRef(0)
  const inferringRef = useRef(false)
  const finalizingRef = useRef(false)
  const prevPhaseRef = useRef('calibrating')
  const prevRepsRef = useRef(0)
  const activeClipRef = useRef(null)
  const mountedRef = useRef(true)
  const screenRef = useRef(screen)
  screenRef.current = screen
  const modeRef = useRef(mode)
  modeRef.current = mode

  const mediaRecorderAvailable = useMemo(
    () => typeof MediaRecorder !== 'undefined',
    [],
  )

  useEffect(() => {
    savePrefs(mode, restSec)
  }, [mode, restSec])

  // Keep screen awake while live camera tracking is active so the phone doesn't dim/lock mid-set.
  useEffect(() => {
    if (screen !== 'live' || liveError) return undefined
    let released = false
    let sentinel = null
    if (typeof navigator !== 'undefined' && navigator.wakeLock?.request) {
      navigator.wakeLock
        .request('screen')
        .then(lock => {
          if (released) {
            lock.release?.().catch(() => {})
          } else {
            sentinel = lock
          }
        })
        .catch(() => {
          // Wake Lock is best-effort; ignore if unsupported or denied.
        })
    }
    return () => {
      released = true
      sentinel?.release?.().catch(() => {})
    }
  }, [screen, liveError])

  const releaseCurrentClip = useCallback(() => {
    const clip = activeClipRef.current
    if (clip) {
      clip.release()
      activeClipRef.current = null
    }
    setReviewClip(null)
    setVideoSavedNotice(false)
  }, [])

  const stopLoop = useCallback(() => {
    if (rafRef.current != null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafRef.current)
    }
    rafRef.current = null
    inferringRef.current = false
  }, [])

  const stopCameraAndResources = useCallback(() => {
    stopLoop()
    finalizingRef.current = false

    if (recorderRef.current) {
      recorderRef.current.discard()
      recorderRef.current = null
    }
    if (trackerRef.current) {
      trackerRef.current.dispose()
      trackerRef.current = null
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop()
        } catch {
          // Ignore track stop errors.
        }
      }
      streamRef.current = null
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null
    }
    releaseCurrentClip()
    setCameraReady(false)
    setLoadingModel(false)
  }, [releaseCurrentClip, stopLoop])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      stopCameraAndResources()
    }
  }, [stopCameraAndResources])

  // Stop media tracks and release temporary resources when app goes to background.
  // Never restart the camera silently when returning to the foreground.
  useEffect(() => {
    const handleHidden = () => {
      if (screenRef.current === 'setup' || screenRef.current === 'paused-bg') return
      stopCameraAndResources()
      setReviewSet(null)
      setSelectedRepIdx(null)
      detectorRef.current?.reset()
      setSnapshot(detectorRef.current.getSnapshot())
      setScreen('paused-bg')
    }

    const onVisChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        handleHidden()
      }
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisChange)
    }

    let removeAppListener = null
    let cancelled = false
    import('@capacitor/app')
      .then(({ App }) => {
        if (cancelled) return null
        return App.addListener('appStateChange', ({ isActive }) => {
          if (!isActive) handleHidden()
        })
      })
      .then(handle => {
        if (handle) {
          if (cancelled) {
            handle.remove().catch(() => {})
          } else {
            removeAppListener = () => {
              handle.remove().catch(() => {})
            }
          }
        }
      })
      .catch(() => {
        // Capacitor App plugin unavailable on web; visibilitychange handles it.
      })

    return () => {
      cancelled = true
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisChange)
      }
      removeAppListener?.()
    }
  }, [stopCameraAndResources])

  const enterReview = useCallback(
    async completed => {
      if (finalizingRef.current) return
      finalizingRef.current = true
      stopLoop()

      let clip = null
      if (modeRef.current === 'record' && recorderRef.current) {
        clip = await recorderRef.current.stopAndFinalize(completed.startedAtMs)
      }

      if (!mountedRef.current) {
        clip?.release()
        return
      }

      releaseCurrentClip()
      if (clip) {
        activeClipRef.current = clip
        setReviewClip(clip)
      }
      setReviewSet(completed)
      setConfirmedReps(completed.completeReps)
      setSelectedRepIdx(completed.reps.length > 0 ? 0 : null)
      setPlaybackRate(1)
      setScreen('review')
      finalizingRef.current = false
    },
    [releaseCurrentClip, stopLoop],
  )

  const startInferenceLoop = useCallback(() => {
    stopLoop()
    lastInferAtRef.current = 0

    const tick = () => {
      if (!mountedRef.current || screenRef.current !== 'live') return
      rafRef.current = requestAnimationFrame(tick)

      const now = nowFn()
      if (inferringRef.current || now - lastInferAtRef.current < INFERENCE_INTERVAL_MS) {
        return
      }
      const video = videoRef.current
      const tracker = trackerRef.current
      const detector = detectorRef.current
      if (!video || !tracker || !detector) return

      inferringRef.current = true
      lastInferAtRef.current = now
      try {
        const frame = tracker.detect(video, now)
        if (!frame) return

        const next = detector.update(frame)
        setSnapshot(next)

        if (canvasRef.current && video.videoWidth > 0 && video.videoHeight > 0) {
          if (
            canvasRef.current.width !== video.videoWidth ||
            canvasRef.current.height !== video.videoHeight
          ) {
            canvasRef.current.width = video.videoWidth
            canvasRef.current.height = video.videoHeight
          }
          drawSkeleton(canvasRef.current, frame.landmarks, next.trackedSide, facing === 'user')
        }

        const prevPhase = prevPhaseRef.current
        const prevReps = prevRepsRef.current
        prevPhaseRef.current = next.phase
        prevRepsRef.current = next.completeReps

        // Subtle audio/haptic cues for side-view lifters who cannot look at the screen mid-rep.
        if (prevPhase !== 'armed' && next.phase === 'armed') {
          if (soundEnabled) beep(true, 740, 0.08)
          if (vibrateEnabled) vibrate(20)
        } else if (next.completeReps > prevReps) {
          if (soundEnabled) beep(true, 980, 0.09)
          if (vibrateEnabled) vibrate(30)
        } else if (prevPhase !== 'set-ended' && next.phase === 'set-ended') {
          if (soundEnabled) {
            beep(true, 880, 0.08)
            beep(true, 1180, 0.12)
          }
          if (vibrateEnabled) vibrate([40, 60, 40])
        }

        if (modeRef.current === 'record' && recorderRef.current) {
          if (next.phase === 'armed' || next.phase === 'calibrating') {
            recorderRef.current.tickArmed(now, !next.descentCandidateActive)
          } else if (prevPhase !== 'active' && next.phase === 'active' && next.setStartedAtMs != null) {
            recorderRef.current.markSetStart(next.setStartedAtMs, now)
          }
        }

        if (next.phase === 'set-ended' && next.completedSet) {
          void enterReview(next.completedSet)
        }
      } finally {
        inferringRef.current = false
      }
    }

    rafRef.current = requestAnimationFrame(tick)
  }, [enterReview, facing, nowFn, stopLoop])

  const armCamera = useCallback(
    async (selectedFacing = facing) => {
      stopCameraAndResources()
      setLiveError(null)
      setReviewSet(null)
      setSelectedRepIdx(null)
      detectorRef.current?.setRestEndMs(restSec * 1000)
      detectorRef.current?.reset()
      prevPhaseRef.current = 'calibrating'
      prevRepsRef.current = 0
      setSnapshot(detectorRef.current.getSnapshot())
      setScreen('live')
      setLoadingModel(true)

      const acquireStream =
        getUserMediaFn ??
        (typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia
          ? c => navigator.mediaDevices.getUserMedia(c)
          : null)

      if (!acquireStream) {
        setLoadingModel(false)
        setLiveError('camera-unavailable')
        return
      }

      let stream
      try {
        stream = await acquireStream({
          video: { facingMode: { ideal: selectedFacing } },
          audio: false,
        })
      } catch (err) {
        if (!mountedRef.current) return
        setLoadingModel(false)
        const name = err && typeof err === 'object' && 'name' in err ? String(err.name) : ''
        setLiveError(
          name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError'
            ? 'permission-denied'
            : 'camera-unavailable',
        )
        return
      }

      if (!mountedRef.current) {
        stream.getTracks().forEach(tr => tr.stop())
        return
      }

      streamRef.current = stream
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        try {
          await videoRef.current.play()
        } catch {
          // Autoplay may settle on onPlaying.
        }
      }
      setCameraReady(true)

      try {
        const tracker = await createPoseTrackerFn()
        if (!mountedRef.current) {
          tracker.dispose()
          return
        }
        trackerRef.current = tracker
      } catch {
        if (!mountedRef.current) return
        stopCameraAndResources()
        setLiveError('model-unavailable')
        return
      }

      if (modeRef.current === 'record') {
        const rec = createClipRecorderFn(stream)
        recorderRef.current = rec
        if (rec.supported) {
          rec.startArmed(nowFn())
        }
      }

      setLoadingModel(false)
      startInferenceLoop()
    },
    [
      createClipRecorderFn,
      createPoseTrackerFn,
      facing,
      getUserMediaFn,
      nowFn,
      restSec,
      startInferenceLoop,
      stopCameraAndResources,
    ],
  )

  const rearmForNextSet = useCallback(() => {
    releaseCurrentClip()
    setReviewSet(null)
    setSelectedRepIdx(null)
    detectorRef.current?.rearm(false)
    prevPhaseRef.current = 'calibrating'
    setSnapshot(detectorRef.current.getSnapshot())
    setScreen('live')

    if (modeRef.current === 'record' && recorderRef.current && recorderRef.current.supported) {
      recorderRef.current.startArmed(nowFn())
    }
    startInferenceLoop()
  }, [nowFn, releaseCurrentClip, startInferenceLoop])

  const handleManualFinish = useCallback(() => {
    const detector = detectorRef.current
    if (!detector) return
    const completed = detector.finishSet(nowFn())
    if (completed) {
      setSnapshot(detector.getSnapshot())
      void enterReview(completed)
    }
  }, [enterReview, nowFn])

  const handleSaveSet = useCallback(() => {
    const repsToSave = Math.max(0, Math.round(confirmedReps))
    onConfirmSet(repsToSave)
    setSetsLoggedCount(c => c + 1)
    rearmForNextSet()
  }, [confirmedReps, onConfirmSet, rearmForNextSet])

  const handleDiscardReview = useCallback(() => {
    rearmForNextSet()
  }, [rearmForNextSet])

  const handleStopCamera = useCallback(() => {
    stopCameraAndResources()
    onClose()
  }, [onClose, stopCameraAndResources])

  // Escape key closes the modal cleanly and stops camera/resources.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const onKeyDown = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        handleStopCamera()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleStopCamera])

  const handleFlipCamera = useCallback(() => {
    const nextFacing = facing === 'environment' ? 'user' : 'environment'
    setFacing(nextFacing)
    void armCamera(nextFacing)
  }, [armCamera, facing])

  const handleSelectRep = useCallback(
    (rep, idx) => {
      setSelectedRepIdx(idx)
      const video = reviewVideoRef.current
      if (video && reviewClip) {
        const targetSec = reviewClip.seekSecFor(rep.startMs)
        try {
          video.currentTime = targetSec
          void video.play?.()
        } catch {
          // Ignore seek errors if metadata not yet loaded.
        }
      }
    },
    [reviewClip],
  )

  const handleSaveVideo = useCallback(async () => {
    if (!reviewClip || savingVideo) return
    setSavingVideo(true)
    try {
      const ok = await saveClipFn(reviewClip, exerciseName)
      if (mountedRef.current && ok) {
        setVideoSavedNotice(true)
      }
    } finally {
      if (mountedRef.current) setSavingVideo(false)
    }
  }, [exerciseName, reviewClip, saveClipFn, savingVideo])

  useEffect(() => {
    if (reviewVideoRef.current) {
      reviewVideoRef.current.playbackRate = playbackRate
    }
  }, [playbackRate, reviewClip])

  const statusInfo = useMemo(() => {
    if (loadingModel) return { label: t('Loading pose model'), tone: 'neutral' }
    if (snapshot.phase === 'active') {
      return mode === 'record'
        ? { label: t('Recording'), tone: 'recording' }
        : { label: t('Tracking set'), tone: 'active' }
    }
    if (snapshot.phase === 'armed') {
      return { label: t('Armed'), tone: 'armed' }
    }
    return { label: t('Framing'), tone: 'neutral' }
  }, [loadingModel, mode, snapshot.phase])

  const selectedRep =
    reviewSet && selectedRepIdx != null ? reviewSet.reps[selectedRepIdx] ?? null : null
  const reliableReps = reviewSet ? reviewSet.reps.filter(r => r.metricsReliable) : []

  return (
    <div
      className="mviewer at-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('Auto-track set')}
    >
      <div className="mviewer-bar">
        <button
          type="button"
          className="iconbtn"
          aria-label={t('Stop camera')}
          onClick={handleStopCamera}
        >
          <Icon name="xmark" />
        </button>
        <div className="at-header-title">
          <span className="mviewer-count">{exerciseName}</span>
          <span className="at-header-sub">{setLabelText}</span>
        </div>
        {screen === 'live' && !liveError ? (
          <button
            type="button"
            className="iconbtn"
            aria-label={t('Flip camera')}
            disabled={snapshot.phase === 'active' || loadingModel}
            onClick={handleFlipCamera}
          >
            <Icon name="repeat" />
          </button>
        ) : (
          <span style={{ width: 36 }} />
        )}
      </div>

      {screen === 'setup' && (
        <div className="at-body at-setup">
          <div className="card at-card">
            <div className="at-kicker">{t(profile.nameKey)}</div>
            <h2 className="at-title">{t('Auto-track set')}</h2>
            <p className="muted small" style={{ margin: '4px 0 14px' }}>
              {t(profile.framingHintKey)}
            </p>

            <div className="at-section-label">{t('Tracking mode')}</div>
            <div className="at-mode-grid" role="radiogroup" aria-label={t('Tracking mode')}>
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'count'}
                className={'at-mode-card' + (mode === 'count' ? ' on' : '')}
                onClick={() => setMode('count')}
              >
                <div className="at-mode-head">
                  <Icon name="target" />
                  <strong>{t('Count only')}</strong>
                </div>
                <span className="small muted">
                  {t('Count reps live without recording video.')}
                </span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={mode === 'record'}
                disabled={!mediaRecorderAvailable}
                className={'at-mode-card' + (mode === 'record' ? ' on' : '')}
                onClick={() => setMode('record')}
              >
                <div className="at-mode-head">
                  <Icon name="camera" />
                  <strong>{t('Record for review')}</strong>
                </div>
                <span className="small muted">
                  {mediaRecorderAvailable
                    ? t('Keep a temporary clip in memory so you can jump to each rep.')
                    : t('Video recording is not supported in this browser.')}
                </span>
              </button>
            </div>

            <div className="at-section-label" style={{ marginTop: 16 }}>
              {t('Standing rest to end set')}
            </div>
            <div className="at-rest-row" role="group" aria-label={t('Standing rest to end set')}>
              {REST_END_OPTIONS_SEC.map(sec => (
                <button
                  key={sec}
                  type="button"
                  className={'chip' + (restSec === sec ? ' on' : '')}
                  aria-pressed={restSec === sec}
                  onClick={() => setRestSec(sec)}
                >
                  {sec}s
                </button>
              ))}
            </div>

            <div className="at-privacy small dim">
              <Icon name="lock" />
              <span>
                {t('Camera frames, pose data, and review clips stay on this device.')}
              </span>
            </div>
          </div>
        </div>
      )}

      {screen === 'setup' && (
        <div className="at-footer">
          <div className="at-footer-inner at-setup-actions">
            <Button variant="ghost" className="dim" onClick={handleStopCamera}>
              {t('Cancel')}
            </Button>
            <Button variant="primary" icon="camera" onClick={() => void armCamera(facing)}>
              {t('Arm camera')}
            </Button>
          </div>
        </div>
      )}

      {screen === 'live' && (
        <div className="at-live">
          <div
            className={
              'at-stage' +
              (!liveError && !loadingModel
                ? snapshot.phase === 'active'
                  ? mode === 'record'
                    ? ' is-recording'
                    : ' is-active'
                  : snapshot.phase === 'armed'
                    ? ' is-armed'
                    : ''
                : '')
            }
            dir="ltr"
          >
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              onPlaying={() => setCameraReady(true)}
              style={facing === 'user' ? { transform: 'scaleX(-1)' } : undefined}
            />
            <canvas ref={canvasRef} className="at-canvas" aria-hidden="true" />

            {!liveError && (
              <>
                <div className={'at-pill ' + statusInfo.tone} role="status" aria-live="polite" dir="auto">
                  <span className="at-dot" aria-hidden="true" />
                  <span>{statusInfo.label}</span>
                  {setsLoggedCount > 0 && (
                    <span className="at-pill-meta">
                      · {tn('{0} set logged', '{0} sets logged', setsLoggedCount)}
                    </span>
                  )}
                </div>

                <div className="at-rep-hud" aria-live="polite">
                  <div className="at-rep-num" data-testid="live-rep-count">
                    {snapshot.completeReps}
                  </div>
                  <div className="at-rep-lbl">{t('Reps')}</div>
                  {snapshot.partialReps > 0 && (
                    <div className="at-partial-pill" data-testid="live-partial-count">
                      {tn('{0} partial', '{0} partials', snapshot.partialReps)}
                    </div>
                  )}
                </div>

                <div className="at-guidance" aria-live="polite" dir="auto">
                  {loadingModel
                    ? t('Loading on-device pose model...')
                    : !cameraReady
                      ? t('Starting camera...')
                      : snapshot.phase === 'calibrating'
                        ? t(profile.framingHintKey)
                        : snapshot.phase === 'armed'
                          ? t(profile.armedHintKey)
                          : snapshot.trackingOk
                            ? t(
                                'Stand tall for {0}s to end the set.',
                                snapshot.standingRestMs > 0
                                  ? Math.max(1, Math.ceil((restSec * 1000 - snapshot.standingRestMs) / 1000))
                                  : restSec,
                              )
                            : t('Joints briefly hidden. Set stays open.')}
                  {snapshot.phase === 'active' && snapshot.standingRestMs > 0 && (
                    <div
                      className="at-rest-progress"
                      role="progressbar"
                      aria-label={t('Standing rest to end set')}
                      aria-valuemin={0}
                      aria-valuemax={restSec * 1000}
                      aria-valuenow={Math.min(restSec * 1000, Math.round(snapshot.standingRestMs))}
                    >
                      <div
                        className="at-rest-progress-fill"
                        style={{ width: `${Math.min(100, Math.round((snapshot.standingRestMs / (restSec * 1000)) * 100))}%` }}
                      />
                    </div>
                  )}
                </div>
              </>
            )}

            {liveError && (
              <div className="at-error-card" role="alert">
                <Icon name="camera" />
                <h3>
                  {liveError === 'permission-denied'
                    ? t('Camera access denied')
                    : liveError === 'model-unavailable'
                      ? t('Pose model unavailable')
                      : t('Camera unavailable')}
                </h3>
                <p className="small muted">
                  {liveError === 'permission-denied'
                    ? t('Allow camera access in your browser or device settings, or log this set manually.')
                    : liveError === 'model-unavailable'
                      ? t('The on-device pose model could not load. You can still log this set manually.')
                      : t('No camera is available here. You can still log this set manually.')}
                </p>
                <div className="at-error-actions">
                  <Button variant="tinted" onClick={() => void armCamera(facing)}>
                    {t('Try again')}
                  </Button>
                  <Button variant="primary" onClick={handleStopCamera}>
                    {t('Log manually')}
                  </Button>
                </div>
              </div>
            )}
          </div>

          <div className="at-live-controls">
            {snapshot.phase === 'active' && (
              <Button variant="primary" icon="check" onClick={handleManualFinish}>
                {t('Finish set')}
              </Button>
            )}
            <Button variant="danger" icon="stop" onClick={handleStopCamera}>
              {t('Stop camera')}
            </Button>
          </div>
        </div>
      )}

      {screen === 'paused-bg' && (
        <div className="at-body at-setup">
          <div className="card at-card">
            <h2 className="at-title">{t('Camera stopped')}</h2>
            <p className="muted small" style={{ margin: '6px 0 0' }}>
              {t('The camera was stopped when the app moved to the background. Arm it again when you are ready.')}
            </p>
          </div>
        </div>
      )}

      {screen === 'paused-bg' && (
        <div className="at-footer">
          <div className="at-footer-inner at-setup-actions">
            <Button variant="ghost" className="dim" onClick={handleStopCamera}>
              {t('Close')}
            </Button>
            <Button variant="primary" icon="camera" onClick={() => void armCamera(facing)}>
              {t('Arm camera')}
            </Button>
          </div>
        </div>
      )}

      {screen === 'review' && reviewSet && (
        <div className="at-body at-review">
          <div className="card at-card">
            <div className="at-kicker">{t('Review set')}</div>
            <div className="at-confirm-row">
              <div>
                <div className="at-confirm-title">{t('Confirmed reps')}</div>
                <div className="at-confirm-sub small dim">
                  {t('Detected: {0}', reviewSet.completeReps)}
                  {reviewSet.partialReps > 0 &&
                    ' · ' + tn('{0} partial rep', '{0} partial reps', reviewSet.partialReps)}
                </div>
              </div>
              <div className="stp" role="group" aria-label={t('Confirmed reps')}>
                <button
                  type="button"
                  aria-label={t('Decrease reps')}
                  onClick={() => setConfirmedReps(r => Math.max(0, r - 1))}
                >
                  <Icon name="minus" />
                </button>
                <span className="val" data-testid="confirmed-rep-value">
                  {confirmedReps}
                </span>
                <button
                  type="button"
                  aria-label={t('Increase reps')}
                  onClick={() => setConfirmedReps(r => r + 1)}
                >
                  <Icon name="plus" />
                </button>
              </div>
            </div>

            {mode === 'record' && reviewClip && (
              <div className="at-clip-section">
                <div className="at-clip-stage" dir="ltr">
                  <video
                    ref={reviewVideoRef}
                    src={reviewClip.url}
                    playsInline
                    muted
                    controls
                    preload="auto"
                    onLoadedMetadata={e => {
                      const v = e.currentTarget
                      v.playbackRate = playbackRate
                      if (reviewClip.initialSeekSec > 0) {
                        try {
                          v.currentTime = reviewClip.initialSeekSec
                        } catch {
                          // Ignore seek before buffer ready.
                        }
                      }
                    }}
                  />
                </div>
                <div className="at-clip-bar">
                  <div className="fv-speed" role="group" aria-label={t('Playback speed')}>
                    {[0.5, 1].map(rate => (
                      <button
                        key={rate}
                        type="button"
                        className={'chip' + (playbackRate === rate ? ' on' : '')}
                        aria-pressed={playbackRate === rate}
                        onClick={() => setPlaybackRate(rate)}
                        dir="ltr"
                      >
                        {rate === 0.5 ? '0.5×' : '1×'}
                      </button>
                    ))}
                  </div>
                  <span style={{ flex: 1 }} />
                  <Button
                    size="sm"
                    variant="tinted"
                    disabled={savingVideo}
                    onClick={() => void handleSaveVideo()}
                  >
                    {videoSavedNotice ? t('Video saved') : t('Save video')}
                  </Button>
                </div>
                {!reviewClip.preRollIncluded && (
                  <div className="small dim" style={{ marginTop: 6 }}>
                    {t('Clip started when descent was detected.')}
                  </div>
                )}
                {reviewClip.cappedByMemory && (
                  <div className="small dim" style={{ marginTop: 4 }}>
                    {t('Clip reached the temporary memory limit and stopped early.')}
                  </div>
                )}
              </div>
            )}

            {reviewSet.reps.length > 0 && (
              <div className="at-reps-section">
                <div className="at-section-label">
                  {mode === 'record' && reviewClip
                    ? t('Tap a rep to jump to it')
                    : t('Detected reps')}
                </div>
                <div className="at-rep-chips">
                  {reviewSet.reps.map((rep, idx) => (
                    <button
                      key={rep.attemptIndex}
                      type="button"
                      className={
                        'chip' +
                        (selectedRepIdx === idx ? ' on' : '') +
                        (!rep.complete ? ' at-chip-partial' : '')
                      }
                      aria-pressed={selectedRepIdx === idx}
                      onClick={() => handleSelectRep(rep, idx)}
                    >
                      {rep.complete && rep.repNumber != null
                        ? t('Rep {0}', rep.repNumber)
                        : t('Partial')}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {selectedRep && selectedRep.metricsReliable ? (
              <div className="at-metrics" data-testid="form-metrics">
                <div className="at-metrics-head">
                  <strong>
                    {selectedRep.complete && selectedRep.repNumber != null
                      ? t('Rep {0} form', selectedRep.repNumber)
                      : t('Partial rep form')}
                  </strong>
                  <span className="small dim">{t(profile.metricDisclaimerKey)}</span>
                </div>
                <div className="at-metrics-grid">
                  {selectedRep.depth && (
                    <div className="at-metric-cell">
                      <span className="small dim">{t('Depth')}</span>
                      <strong>{depthText(selectedRep.depth)}</strong>
                    </div>
                  )}
                  {selectedRep.lockoutOk != null && (
                    <div className="at-metric-cell">
                      <span className="small dim">{t('Lockout')}</span>
                      <strong>
                        {selectedRep.lockoutOk ? t('Full lockout') : t('Soft lockout')}
                      </strong>
                    </div>
                  )}
                  {selectedRep.tempo && (
                    <div className="at-metric-cell">
                      <span className="small dim">{t('Tempo')}</span>
                      <strong dir="ltr">
                        {selectedRep.tempo.eccentricSec}s / {selectedRep.tempo.pauseSec}s /{' '}
                        {selectedRep.tempo.concentricSec}s
                      </strong>
                    </div>
                  )}
                </div>
              </div>
            ) : reviewSet.reps.length > 0 && reliableReps.length === 0 ? (
              <div className="small dim" style={{ marginTop: 12 }} data-testid="metrics-omitted">
                {t('Depth, lockout, and tempo were omitted because key landmarks were not reliably visible.')}
              </div>
            ) : null}
          </div>
        </div>
      )}

      {screen === 'review' && reviewSet && (
        <div className="at-footer">
          <div className="at-footer-inner at-review-actions">
            <Button variant="primary" icon="check" onClick={handleSaveSet}>
              {t('Save set')}
            </Button>
            <div className="at-review-secondary">
              <Button variant="danger" onClick={handleDiscardReview}>
                {t('Discard')}
              </Button>
              <Button variant="ghost" className="dim" onClick={handleStopCamera}>
                {t('Stop camera')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
