// Lazy-loaded MediaPipe Pose Landmarker wrapper for on-device joint tracking.
// Loads @mediapipe/tasks-vision only when the user arms auto-tracking, keeping normal
// workout startup free of ML/WASM overhead. No frames or landmarks ever leave the device.

import type { PoseFrame, PoseLandmark } from './auto-track-types.ts'

export const MEDIAPIPE_WASM_CDN =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.34/wasm'

export const POSE_LANDMARKER_LITE_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task'

export type PoseTrackerErrorCode = 'wasm-unavailable' | 'model-load-failed'

export class PoseTrackerError extends Error {
  readonly code: PoseTrackerErrorCode
  constructor(code: PoseTrackerErrorCode, message: string) {
    super(message)
    this.name = 'PoseTrackerError'
    this.code = code
  }
}

export interface PoseTracker {
  detect: (video: HTMLVideoElement, timestampMs: number) => PoseFrame | null
  dispose: () => void
  readonly delegate: 'GPU' | 'CPU'
}

export interface PoseTrackerOptions {
  wasmBaseUrl?: string
  modelAssetPath?: string
  minPoseDetectionConfidence?: number
  minPosePresenceConfidence?: number
  minTrackingConfidence?: number
}

interface MediaPipeVisionModule {
  FilesetResolver: {
    forVisionTasks: (wasmRoot: string) => Promise<unknown>
  }
  PoseLandmarker: {
    createFromOptions: (
      fileset: unknown,
      options: Record<string, unknown>,
    ) => Promise<{
      detectForVideo: (
        video: HTMLVideoElement,
        timestampMs: number,
      ) => { landmarks?: Array<Array<{ x: number; y: number; z?: number; visibility?: number }>> }
      close: () => void
    }>
  }
}

export async function createPoseTracker(options: PoseTrackerOptions = {}): Promise<PoseTracker> {
  if (typeof WebAssembly === 'undefined') {
    throw new PoseTrackerError(
      'wasm-unavailable',
      'WebAssembly is not available in this browser or WebView.',
    )
  }

  let mod: MediaPipeVisionModule
  try {
    mod = (await import('@mediapipe/tasks-vision')) as unknown as MediaPipeVisionModule
  } catch (err) {
    throw new PoseTrackerError(
      'model-load-failed',
      err instanceof Error ? err.message : 'Failed to load MediaPipe vision runtime.',
    )
  }

  const wasmBaseUrl = options.wasmBaseUrl ?? MEDIAPIPE_WASM_CDN
  const modelAssetPath = options.modelAssetPath ?? POSE_LANDMARKER_LITE_MODEL_URL
  const minPoseDetectionConfidence = options.minPoseDetectionConfidence ?? 0.5
  const minPosePresenceConfidence = options.minPosePresenceConfidence ?? 0.5
  const minTrackingConfidence = options.minTrackingConfidence ?? 0.5

  let fileset: unknown
  try {
    fileset = await mod.FilesetResolver.forVisionTasks(wasmBaseUrl)
  } catch (err) {
    throw new PoseTrackerError(
      'model-load-failed',
      err instanceof Error ? err.message : 'Failed to initialize MediaPipe WASM fileset.',
    )
  }

  const buildLandmarker = (delegate: 'GPU' | 'CPU') =>
    mod.PoseLandmarker.createFromOptions(fileset, {
      baseOptions: {
        modelAssetPath,
        delegate,
      },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence,
      minPosePresenceConfidence,
      minTrackingConfidence,
    })

  let delegate: 'GPU' | 'CPU' = 'GPU'
  let landmarker: Awaited<ReturnType<typeof buildLandmarker>>
  try {
    landmarker = await buildLandmarker('GPU')
  } catch {
    delegate = 'CPU'
    try {
      landmarker = await buildLandmarker('CPU')
    } catch (err) {
      throw new PoseTrackerError(
        'model-load-failed',
        err instanceof Error ? err.message : 'Failed to load pose landmarker model.',
      )
    }
  }

  let disposed = false
  let lastTimestampMs = -1

  return {
    delegate,
    detect(video: HTMLVideoElement, timestampMs: number): PoseFrame | null {
      if (disposed) return null
      if (!video || video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
        return null
      }
      // MediaPipe VIDEO mode requires strictly increasing integer timestamps.
      const ts = Math.max(Math.round(timestampMs), lastTimestampMs + 1)
      lastTimestampMs = ts
      const result = landmarker.detectForVideo(video, ts)
      const firstPose = result?.landmarks?.[0]
      if (!firstPose || firstPose.length === 0) {
        return { timestampMs: ts, landmarks: [] }
      }
      const landmarks: PoseLandmark[] = firstPose.map(lm => ({
        x: lm.x,
        y: lm.y,
        z: lm.z,
        visibility: lm.visibility,
      }))
      return { timestampMs: ts, landmarks }
    },
    dispose() {
      if (disposed) return
      disposed = true
      try {
        landmarker.close()
      } catch {
        // Ignore close errors during teardown.
      }
    },
  }
}
