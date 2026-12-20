// In-memory temporary video recorder for "Record for review" mode.
//
// Container & pre-roll design:
// MediaRecorder chunks after chunk 0 depend on the container's initialization segment and
// keyframes, so arbitrary middle chunks cannot be concatenated into a valid standalone file.
// While armed (idle before a set starts), this recorder runs a single unbroken MediaRecorder
// and periodically rotates it every `maxArmedBufferMs` (default 6s) while the user is idle
// (never during a descent candidate or active set). When a set starts, rotation locks off so
// the active recorder continues seamlessly from chunk 0 through the end of the set.
// That guarantees:
//   1. Every exported review clip starts at chunk 0 with valid container headers + keyframes.
//   2. Up to ~2-3s of pre-roll before set start is included without re-muxing.
//   3. Temporary memory stays bounded both while armed (<= 6s) and during a set (<= 25 MB).
//   4. Clips live strictly in memory and are revoked/discarded on dismiss, next set, or exit.
//      They are never stored in workout history, IndexedDB sync, or backups.

export const DEFAULT_PRE_ROLL_MS = 2500
export const DEFAULT_MAX_ARMED_BUFFER_MS = 6000
export const DEFAULT_MAX_CLIP_BYTES = 25 * 1024 * 1024
export const DEFAULT_VIDEO_BITRATE = 1_500_000
export const DEFAULT_TIMESLICE_MS = 500

const CANDIDATE_MIME_TYPES = [
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4',
  'video/webm;codecs=vp8',
  'video/webm;codecs=vp9',
  'video/webm',
] as const

export interface RecordedReviewClip {
  readonly blob: Blob
  readonly url: string
  readonly mimeType: string
  readonly byteSize: number
  /** Clock timestamp (ms, matching detector timestamps) when this MediaRecorder started. */
  readonly recordingStartedAtMs: number
  /** Suggested initial playback offset (seconds) to show ~2-3s of pre-roll before rep 1. */
  readonly initialSeekSec: number
  /** True when the clip contains pre-roll captured before the detected set start. */
  readonly preRollIncluded: boolean
  /** True if the recording hit the memory cap and stopped early to bound RAM usage. */
  readonly cappedByMemory: boolean
  /** Map any detector event timestamp (ms) into seconds within this clip. */
  seekSecFor: (eventTimestampMs: number) => number
  /** Release the in-memory object URL immediately. Safe to call multiple times. */
  release: () => void
  readonly released: boolean
}

export interface ClipRecorder {
  readonly supported: boolean
  readonly mimeType: string
  /** Start armed pre-roll buffering. Safe to call after re-arming for consecutive sets. */
  startArmed: (nowMs: number) => boolean
  /** Notify recorder on periodic ticks while armed so it can rotate bounded pre-roll when idle. */
  tickArmed: (nowMs: number, isIdle: boolean) => void
  /** Lock recording for an active set (or start recording on descent if pre-roll was unavailable). */
  markSetStart: (setStartMs: number, nowMs: number) => void
  /** Finalize the active set into a single playable in-memory clip. */
  stopAndFinalize: (setStartMs: number) => Promise<RecordedReviewClip | null>
  /** Immediately abort and drop all in-memory chunks without producing a clip. */
  discard: () => void
}

export interface ClipRecorderOptions {
  preRollMs?: number
  maxArmedBufferMs?: number
  maxClipBytes?: number
  videoBitsPerSecond?: number
  timesliceMs?: number
  /** Injectable MediaRecorder constructor for deterministic unit testing. */
  MediaRecorderCtor?: typeof MediaRecorder
  /** Injectable URL.createObjectURL / revokeObjectURL for tests. */
  createObjectURL?: (blob: Blob) => string
  revokeObjectURL?: (url: string) => void
}

export function pickSupportedVideoMimeType(
  isTypeSupported?: (mime: string) => boolean,
): string {
  const check =
    isTypeSupported ??
    (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function'
      ? (m: string) => MediaRecorder.isTypeSupported(m)
      : null)
  if (!check) return ''
  for (const mime of CANDIDATE_MIME_TYPES) {
    try {
      if (check(mime)) return mime
    } catch {
      // Some WebViews throw on codec parameter queries; continue to simpler candidates.
    }
  }
  return ''
}

export function fileExtensionForMime(mimeType: string): string {
  if (/mp4/i.test(mimeType)) return 'mp4'
  return 'webm'
}

export function createClipRecorder(
  stream: MediaStream,
  options: ClipRecorderOptions = {},
): ClipRecorder {
  const preRollMs = options.preRollMs ?? DEFAULT_PRE_ROLL_MS
  const maxArmedBufferMs = options.maxArmedBufferMs ?? DEFAULT_MAX_ARMED_BUFFER_MS
  const maxClipBytes = options.maxClipBytes ?? DEFAULT_MAX_CLIP_BYTES
  const videoBitsPerSecond = options.videoBitsPerSecond ?? DEFAULT_VIDEO_BITRATE
  const timesliceMs = options.timesliceMs ?? DEFAULT_TIMESLICE_MS
  const RecorderCtor =
    options.MediaRecorderCtor ?? (typeof MediaRecorder !== 'undefined' ? MediaRecorder : undefined)
  const makeUrl =
    options.createObjectURL ??
    ((blob: Blob) => (typeof URL !== 'undefined' ? URL.createObjectURL(blob) : ''))
  const dropUrl =
    options.revokeObjectURL ??
    ((url: string) => {
      if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url)
      }
    })

  const supported = typeof RecorderCtor === 'function'
  const mimeType = supported
    ? pickSupportedVideoMimeType(
        typeof RecorderCtor.isTypeSupported === 'function'
          ? m => RecorderCtor.isTypeSupported(m)
          : undefined,
      )
    : ''

  let recorder: MediaRecorder | null = null
  let chunks: Blob[] = []
  let totalBytes = 0
  let recordingStartedAtMs = 0
  let inSet = false
  let cappedByMemory = false
  let rotating = false

  function detachAndClear(rec: MediaRecorder | null): void {
    if (!rec) return
    rec.ondataavailable = null
    rec.onstop = null
    rec.onerror = null
    if (rec.state !== 'inactive') {
      try {
        rec.stop()
      } catch {
        // Ignore stop errors if track already ended.
      }
    }
  }

  function startFreshRecorder(nowMs: number): boolean {
    if (!supported || !RecorderCtor) return false
    detachAndClear(recorder)
    recorder = null
    chunks = []
    totalBytes = 0
    cappedByMemory = false

    const recOpts: MediaRecorderOptions = { videoBitsPerSecond }
    if (mimeType) recOpts.mimeType = mimeType

    let next: MediaRecorder
    try {
      next = new RecorderCtor(stream, recOpts)
    } catch {
      try {
        next = new RecorderCtor(stream)
      } catch {
        return false
      }
    }

    recordingStartedAtMs = nowMs
    recorder = next

    next.ondataavailable = (ev: BlobEvent) => {
      if (recorder !== next) return
      if (!ev.data || ev.data.size === 0) return
      if (totalBytes + ev.data.size > maxClipBytes) {
        cappedByMemory = true
        if (next.state !== 'inactive') {
          try {
            next.stop()
          } catch {
            // Ignore stop error on cap.
          }
        }
        return
      }
      chunks.push(ev.data)
      totalBytes += ev.data.size
    }

    try {
      next.start(timesliceMs)
      return true
    } catch {
      recorder = null
      chunks = []
      totalBytes = 0
      return false
    }
  }

  function startArmed(nowMs: number): boolean {
    inSet = false
    rotating = false
    return startFreshRecorder(nowMs)
  }

  function tickArmed(nowMs: number, isIdle: boolean): void {
    if (!supported || inSet || rotating || !isIdle) return
    if (!recorder || recorder.state !== 'recording') return
    if (nowMs - recordingStartedAtMs < maxArmedBufferMs) return

    // Rotate cleanly while idle so pre-roll memory stays bounded and chunk 0 stays intact.
    rotating = true
    const old = recorder
    recorder = null
    chunks = []
    totalBytes = 0
    detachAndClear(old)
    startFreshRecorder(nowMs)
    rotating = false
  }

  function markSetStart(setStartMs: number, nowMs: number): void {
    inSet = true
    if (!recorder || recorder.state !== 'recording') {
      // Fallback: if pre-roll recorder wasn't running, start recording at sustained descent.
      startFreshRecorder(Math.min(setStartMs, nowMs))
    }
  }

  async function stopAndFinalize(setStartMs: number): Promise<RecordedReviewClip | null> {
    const active = recorder
    const startedAt = recordingStartedAtMs
    const wasCapped = cappedByMemory
    inSet = false

    if (!active) {
      chunks = []
      totalBytes = 0
      return null
    }

    const collected = chunks
    const effectiveMime = active.mimeType || mimeType || 'video/webm'

    const buildClip = (): RecordedReviewClip | null => {
      recorder = null
      const finalChunks = collected.slice()
      chunks = []
      totalBytes = 0

      if (finalChunks.length === 0) return null

      const blob = new Blob(finalChunks, { type: effectiveMime })
      if (blob.size === 0) return null

      const url = makeUrl(blob)
      let released = false

      const preRollWindowMs = Math.max(0, setStartMs - startedAt)
      const preRollIncluded = preRollWindowMs >= 500
      const initialSeekSec = Math.max(0, (setStartMs - startedAt - preRollMs) / 1000)

      return {
        blob,
        url,
        mimeType: effectiveMime,
        byteSize: blob.size,
        recordingStartedAtMs: startedAt,
        initialSeekSec: Math.round(initialSeekSec * 100) / 100,
        preRollIncluded,
        cappedByMemory: wasCapped,
        seekSecFor(eventTimestampMs: number): number {
          return Math.max(0, Math.round(((eventTimestampMs - startedAt) / 1000) * 100) / 100)
        },
        release() {
          if (released) return
          released = true
          dropUrl(url)
        },
        get released() {
          return released
        },
      }
    }

    if (active.state === 'inactive') {
      return buildClip()
    }

    return new Promise<RecordedReviewClip | null>(resolve => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        active.onstop = null
        active.onerror = null
        active.ondataavailable = null
        resolve(buildClip())
      }
      const timer = setTimeout(done, 1500)
      active.onstop = done
      active.onerror = done
      try {
        active.stop()
      } catch {
        done()
      }
    })
  }

  function discard(): void {
    inSet = false
    rotating = false
    const active = recorder
    recorder = null
    chunks = []
    totalBytes = 0
    cappedByMemory = false
    detachAndClear(active)
  }

  return {
    supported,
    mimeType,
    startArmed,
    tickArmed,
    markSetStart,
    stopAndFinalize,
    discard,
  }
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer()
  const bytes = new Uint8Array(buf)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/**
 * Explicitly save a temporary review clip when the user taps "Save video".
 * Uses Capacitor Cache + Share sheet on native Android/iOS, and Blob download on web.
 * Never writes into OpenGym's workout history, sync store, or backup archives.
 */
export async function saveReviewClipToDevice(
  clip: RecordedReviewClip,
  exerciseSlug = 'set',
): Promise<boolean> {
  const ext = fileExtensionForMime(clip.mimeType)
  const safeSlug = exerciseSlug.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'set'
  const filename = `opengym-${safeSlug}-${Date.now()}.${ext}`

  try {
    const { Capacitor } = await import('@capacitor/core')
    if (Capacitor.isNativePlatform()) {
      const [{ Filesystem, Directory }, { Share }] = await Promise.all([
        import('@capacitor/filesystem'),
        import('@capacitor/share'),
      ])
      const data = await blobToBase64(clip.blob)
      const written = await Filesystem.writeFile({
        path: filename,
        directory: Directory.Cache,
        data,
      })
      await Share.share({
        title: filename,
        url: written.uri,
      })
      return true
    }
  } catch {
    // Fall through to browser download when not on native or if share was unavailable.
  }

  if (typeof document !== 'undefined' && clip.url) {
    const a = document.createElement('a')
    a.href = clip.url
    a.download = filename
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    return true
  }
  return false
}
