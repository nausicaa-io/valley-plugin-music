import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mockHost, register, VIEW_IDS, viewOf } from './host'
import { CoverImg, CoverPlaceholder } from '../src/Panel'

afterEach(() => { cleanup() })

const unavailable = () => new Error('Plugin backend is unavailable')

describe('Music views while the backend is unavailable', () => {
  it.each([
    ['rejects its calls', false],
    ['refuses calls and events synchronously', true]
  ])('renders every view with a playback notice when the backend %s', async (_name, synchronous) => {
    const mock = mockHost({ settings: { musicPath: 'Music' } })
    mock.api.backend.call = vi.fn(synchronous ? () => { throw unavailable() } : async () => { throw unavailable() }) as typeof mock.api.backend.call
    if (synchronous) mock.api.backend.on = vi.fn(() => { throw unavailable() }) as typeof mock.api.backend.on
    const off = register(mock.api)
    for (const id of VIEW_IDS) await act(async () => { render(React.createElement(viewOf(id))) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    expect(screen.getAllByText('Music playback is unavailable: Plugin backend is unavailable').length).toBeGreaterThan(0)
    await off()
  })
})

describe('Music cover images', () => {
  it('show the image-off placeholder when there is no image or the file fails to load', async () => {
    const mock = mockHost({ settings: { musicPath: 'Music' } })
    const off = register(mock.api)
    const { container } = render(<div>
      <CoverImg src={undefined} alt="" fallback={<CoverPlaceholder />} />
      <CoverImg src="valley-asset://missing.jpg" alt="" fallback={<CoverPlaceholder />} />
    </div>)
    expect(container.querySelectorAll('.music-cover-placeholder svg')).toHaveLength(1)
    fireEvent.error(container.querySelector('img')!)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelectorAll('.music-cover-placeholder svg')).toHaveLength(2)
    await off()
  })
})
