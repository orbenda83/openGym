import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const state = {
    S: null,
    autoTrackProps: null,
  }
  state.storeSnapshot = () => ({
    S: state.S,
    user: null,
    update: mut => {
      const next = structuredClone(state.S)
      mut(next)
      state.S = next
    },
  })
  state.uiSnapshot = () => ({
    timer: null,
    work: null,
    startRest: vi.fn(),
    stopRest: vi.fn(),
    stopWork: vi.fn(),
    shiftRestOwner: vi.fn(),
    addRest: vi.fn(),
    startWork: vi.fn(),
    toast: vi.fn(),
    sheets: [],
  })
  return state
})

vi.mock('../store/useStore.js', () => {
  const useStore = selector => selector(mocks.storeSnapshot())
  useStore.getState = mocks.storeSnapshot
  return { useStore }
})
vi.mock('../store/useUI.js', () => {
  const useUI = selector => (selector ? selector(mocks.uiSnapshot()) : mocks.uiSnapshot())
  useUI.getState = mocks.uiSnapshot
  useUI.setState = vi.fn()
  return { useUI }
})
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../components/AutoTrackSet.jsx', () => ({
  default: props => {
    mocks.autoTrackProps = props
    return React.createElement(
      'div',
      { 'data-testid': 'auto-track-mock' },
      React.createElement(
        'button',
        { type: 'button', onClick: () => props.onConfirmSet(6) },
        'Confirm 6 reps',
      ),
    )
  },
}))

import Workout from './Workout.jsx'

describe('Workout auto-track integration', () => {
  let container
  let root
  let origGlobals = {}

  beforeEach(() => {
    const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>')
    origGlobals = {
      window: globalThis.window,
      document: globalThis.document,
    }
    globalThis.window = dom.window
    globalThis.document = dom.window.document
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    mocks.autoTrackProps = null
    container = dom.window.document.getElementById('root')
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    globalThis.window = origGlobals.window
    globalThis.document = origGlobals.document
  })

  it('shows Auto-track set for squats, saves confirmed reps via normal set logging, and preserves weight/fields', async () => {
    mocks.S = {
      unit: 'kg',
      restSec: 90,
      sound: false,
      routines: [],
      workouts: [],
      exWeights: {},
      custom: [],
      barWeight: 20,
      active: {
        id: 'w1',
        name: 'Leg Day',
        start: Date.now(),
        cur: 0,
        entries: [
          {
            id: '0026', // barbell bench squat
            target: { mode: 'reps', sets: 2, reps: 5, weight: 100 },
            sets: [
              { w: 100, r: 5, done: false, note: 'keep chest up' },
              { w: 100, r: 5, done: false },
            ],
          },
          {
            id: '0025', // barbell bench press (not yet supported)
            target: { mode: 'reps', sets: 1, reps: 5, weight: 80 },
            sets: [{ w: 80, r: 5, done: false }],
          },
        ],
      },
    }

    await act(async () => {
      root.render(<Workout />)
    })

    const btn = [...container.querySelectorAll('button')].find(b =>
      b.textContent.includes('Auto-track set'),
    )
    expect(btn).toBeTruthy()

    await act(async () => {
      btn.click()
    })

    expect(mocks.autoTrackProps).not.toBeNull()
    expect(mocks.autoTrackProps.profile.id).toBe('squat-side')

    const confirmBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Confirm 6 reps',
    )
    await act(async () => {
      confirmBtn.click()
    })

    const savedSet = mocks.S.active.entries[0].sets[0]
    expect(savedSet.done).toBe(true)
    expect(savedSet.r).toBe(6)
    expect(savedSet.w).toBe(100)
    expect(savedSet.note).toBe('keep chest up')
    // No video or pose landmarks stored in workout state
    expect(savedSet.video).toBeUndefined()
    expect(savedSet.landmarks).toBeUndefined()
  })
})
