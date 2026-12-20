import { describe, expect, it, vi } from 'vitest'
import {
  createClipRecorder,
  fileExtensionForMime,
  pickSupportedVideoMimeType,
} from './auto-track-recorder.ts'

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = []
  static supportedMimes = new Set<string>(['video/webm;codecs=vp8', 'video/webm'])

  static isTypeSupported(mime: string): boolean {
    return FakeMediaRecorder.supportedMimes.has(mime)
  }

  readonly stream: MediaStream
  readonly mimeType: string
  state: 'inactive' | 'recording' | 'paused' = 'inactive'
  ondataavailable: ((ev: BlobEvent) => void) | null = null
  onstop: (() => void) | null = null
  onerror: ((ev: Event) => void) | null = null

  constructor(stream: MediaStream, opts?: MediaRecorderOptions) {
    this.stream = stream
    this.mimeType = opts?.mimeType || 'video/webm'
    FakeMediaRecorder.instances.push(this)
  }

  start(_timeslice?: number): void {
    this.state = 'recording'
  }

  emitChunk(sizeBytes: number): void {
    const data = new Blob([new Uint8Array(sizeBytes)], { type: this.mimeType })
    this.ondataavailable?.({ data } as BlobEvent)
  }

  stop(): void {
    if (this.state === 'inactive') return
    this.state = 'inactive'
    this.onstop?.()
  }
}

describe('pickSupportedVideoMimeType', () => {
  it('prefers MP4 H.264 on Safari/iOS runtimes and WebM VP8 on Chrome/Android', () => {
    expect(
      pickSupportedVideoMimeType(m => m === 'video/mp4;codecs=avc1.42E01E' || m === 'video/mp4'),
    ).toBe('video/mp4;codecs=avc1.42E01E')
    expect(
      pickSupportedVideoMimeType(m => m === 'video/webm;codecs=vp8' || m === 'video/webm'),
    ).toBe('video/webm;codecs=vp8')
    expect(pickSupportedVideoMimeType(() => false)).toBe('')
    expect(fileExtensionForMime('video/mp4;codecs=avc1.42E01E')).toBe('mp4')
    expect(fileExtensionForMime('video/webm;codecs=vp8')).toBe('webm')
  })
})

describe('createClipRecorder', () => {
  it('keeps chunk 0 intact for playable pre-roll, rotates while idle, and maps rep timestamps', async () => {
    FakeMediaRecorder.instances = []
    const createUrl = vi.fn(() => 'blob:fake-clip-1')
    const revokeUrl = vi.fn()
    const fakeStream = {} as MediaStream

    const recorder = createClipRecorder(fakeStream, {
      preRollMs: 2500,
      maxArmedBufferMs: 6000,
      MediaRecorderCtor: FakeMediaRecorder as unknown as typeof MediaRecorder,
      createObjectURL: createUrl,
      revokeObjectURL: revokeUrl,
    })

    expect(recorder.supported).toBe(true)
    expect(recorder.startArmed(1000)).toBe(true)
    expect(FakeMediaRecorder.instances).toHaveLength(1)
    const rec1 = FakeMediaRecorder.instances[0]!
    rec1.emitChunk(1024)

    // After 6.5s idle, rotates cleanly to a fresh MediaRecorder with its own chunk 0 header
    recorder.tickArmed(7500, true)
    expect(FakeMediaRecorder.instances).toHaveLength(2)
    expect(rec1.state).toBe('inactive')

    const rec2 = FakeMediaRecorder.instances[1]!
    rec2.emitChunk(2048) // header + pre-roll chunk at t=7500

    // Set starts 3 seconds after rotation -> full 2.5s pre-roll included in rec2
    recorder.markSetStart(10500, 10800)
    // Tick during active set must NOT rotate
    recorder.tickArmed(20000, true)
    expect(FakeMediaRecorder.instances).toHaveLength(2)

    rec2.emitChunk(4096) // set chunks
    const clip = await recorder.stopAndFinalize(10500)

    expect(clip).not.toBeNull()
    expect(clip!.preRollIncluded).toBe(true)
    expect(clip!.byteSize).toBe(2048 + 4096)
    expect(clip!.initialSeekSec).toBe(0.5) // (10500 - 7500 - 2500) / 1000
    expect(clip!.seekSecFor(10500)).toBe(3)
    expect(clip!.seekSecFor(13000)).toBe(5.5)
    expect(clip!.released).toBe(false)

    clip!.release()
    expect(clip!.released).toBe(true)
    expect(revokeUrl).toHaveBeenCalledWith('blob:fake-clip-1')
  })

  it('falls back to starting on descent when pre-roll was not active', async () => {
    FakeMediaRecorder.instances = []
    const recorder = createClipRecorder({} as MediaStream, {
      MediaRecorderCtor: FakeMediaRecorder as unknown as typeof MediaRecorder,
      createObjectURL: () => 'blob:fallback',
      revokeObjectURL: vi.fn(),
    })

    recorder.markSetStart(5000, 5200)
    const rec = FakeMediaRecorder.instances[0]!
    rec.emitChunk(1024)
    const clip = await recorder.stopAndFinalize(5000)

    expect(clip).not.toBeNull()
    expect(clip!.preRollIncluded).toBe(false)
    expect(clip!.initialSeekSec).toBe(0)
  })

  it('bounds temporary memory usage and stops recording at maxClipBytes', async () => {
    FakeMediaRecorder.instances = []
    const recorder = createClipRecorder({} as MediaStream, {
      maxClipBytes: 5000,
      MediaRecorderCtor: FakeMediaRecorder as unknown as typeof MediaRecorder,
      createObjectURL: () => 'blob:capped',
      revokeObjectURL: vi.fn(),
    })

    recorder.startArmed(0)
    const rec = FakeMediaRecorder.instances[0]!
    recorder.markSetStart(1000, 1100)
    rec.emitChunk(3000)
    rec.emitChunk(3000) // exceeds 5000 cap -> stops recorder

    const clip = await recorder.stopAndFinalize(1000)
    expect(clip).not.toBeNull()
    expect(clip!.cappedByMemory).toBe(true)
    expect(clip!.byteSize).toBe(3000)
  })
})
