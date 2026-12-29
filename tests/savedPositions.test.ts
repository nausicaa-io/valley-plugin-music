import { describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { NS, mockHost, startBackend } from './host'

type Player = Awaited<ReturnType<PluginBackendApi['playback']['createLocalPlayer']>>
type Snapshot = NonNullable<Awaited<ReturnType<Player['getSnapshot']>>>
type Entry = Snapshot['descriptor'] & { positionSeconds: number; durationSeconds: number | null; rate: number; updatedAt: number }

/**
 * `.valley/state/playback.json` as Music 3.1.14 left it: every entry names the source `music`. Valley's id tool gives the
 * moved plugin's entries its new `providerId` and leaves the rest.
 */
const saved = (providerId: string): string => JSON.stringify({
  version: 1, volume: 0.6, muted: false, activeKey: 'moss',
  positions: ['fern', 'canopy', 'moss'].map((id, index) => ({
    key: id, providerId, sourceId: 'music', kind: 'audio', path: `Music/${id}.mp3`, title: id, artists: ['Forest'], feat: [],
    restorationData: { trackId: id, playlistId: 'walk' }, positionSeconds: 41.5 + index, durationSeconds: 180, rate: 1, updatedAt: 1000 + index
  }))
}, null, 2)

/** Valley's side of the file: a player is given the newest entry of its plugin and its own id, and each report is saved. */
function host(file: string) {
  const state = JSON.parse(file) as { volume: number; muted: boolean; activeKey: string | null; positions: Entry[] }
  const created: string[] = []
  const createLocalPlayer = async ({ id }: { id: string }): Promise<Player> => {
    created.push(id)
    const entry = state.positions.filter(({ providerId, sourceId }) => providerId === NS && sourceId === id).sort((a, b) => b.updatedAt - a.updatedAt)[0]
    const listeners = new Set<(snapshot: Snapshot) => void>()
    const target = { realmGeneration: 1, sessionId: 'session', sessionGeneration: 1, sourceGeneration: 0 }
    const { positionSeconds = 0, durationSeconds = null, rate = 1, updatedAt: _updatedAt, ...descriptor } = entry ?? { key: `${NS}:${id}`, providerId: NS, sourceId: id, kind: 'audio', path: '', title: '', artists: [], feat: [] } as unknown as Entry
    let snapshot: Snapshot = {
      target, descriptor, revision: 0, primary: true, effectiveGain: 1, sampleAgeMs: 0, capabilities: { seek: true, rate: true, next: true, previous: true },
      state: { status: entry ? 'paused' : 'stopped', positionSeconds, durationSeconds, rate, volume: state.volume, muted: state.muted }
    }
    const report = (patch: Partial<Snapshot['state']>, source = snapshot.descriptor) => {
      snapshot = { ...snapshot, revision: snapshot.revision + 1, descriptor: source, state: { ...snapshot.state, ...patch } }
      const { positionSeconds: at, durationSeconds: length, rate: speed, status } = snapshot.state
      const before = state.positions.find(({ key }) => key === source.key)
      const moved = status === 'playing' || before !== undefined && at > before.positionSeconds + 0.1
      const next = { ...source, positionSeconds: at, durationSeconds: length, rate: speed, updatedAt: moved ? 5000 : before?.updatedAt ?? 0 }
      state.positions = [...state.positions.filter(({ key }) => key !== source.key), next].sort((a, b) => a.updatedAt - b.updatedAt)
      state.activeKey = source.key
      listeners.forEach((listener) => listener(snapshot))
      return { commandId: 'test', target: snapshot.target, status: 'observed' as const }
    }
    return {
      sourceId: id, sessionId: target.sessionId,
      load: vi.fn(async (source, options) => {
        snapshot = { ...snapshot, target: { ...snapshot.target, sourceGeneration: snapshot.target.sourceGeneration + 1 } }
        report({ status: options?.autoplay ? 'playing' : 'paused', positionSeconds: options?.position ?? 0, durationSeconds: 180 }, { ...source, providerId: NS, sourceId: id })
        return snapshot
      }),
      prepareNext: async () => {}, play: async () => report({ status: 'playing' }), pause: async () => report({ status: 'paused' }),
      seek: async (at: number) => report({ positionSeconds: at }),
      getSnapshot: async () => snapshot,
      onChange: (listener: (value: Snapshot) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      onAction: () => () => {}, dispose: async () => { listeners.clear() }
    } as unknown as Player
  }
  return { created, createLocalPlayer, text: () => JSON.stringify({ version: 1, ...state }, null, 2), entry: (key: string) => state.positions.find((value) => value.key === key) }
}

const track = (id: string) => ({ id, file: `Music/${id}.mp3`, title: id, artist: 'Forest' })
function open(file: string) {
  const valley = host(file)
  const mock = mockHost({ datasets: { [`${NS}/tracks`]: ['fern', 'moss', 'canopy'].map(track), [`${NS}/queue`]: [{ position: 0, songId: 'canopy' }] } })
  return { valley, ...startBackend(mock.api, { playback: { createLocalPlayer: valley.createLocalPlayer } }) }
}

describe('positions saved before 4.0.0', () => {
  it('opens on the track and the second Music 3.1.14 left, and leaves the file as it is while nothing plays', async () => {
    const file = saved(NS), { valley, invoke, dispose } = open(file)
    try {
      expect(await invoke('playback.snapshot', {})).toMatchObject({ current: { id: 'moss' }, position: 43.5, playing: false, playlistId: 'walk', queue: [{ id: 'moss' }, { id: 'canopy' }] })
      expect(valley.created).toEqual(['music'])
      await invoke('playback.flush', {})
      await invoke('playback.pause', {})
      expect(valley.text()).toBe(file)
    } finally { await dispose() }
  })

  it('plays on from there and writes the position back into the same entry', async () => {
    const { valley, invoke, dispose } = open(saved(NS))
    try {
      const others = ['fern', 'canopy'].map(valley.entry)
      expect(await invoke('playback.resume', {})).toMatchObject({ current: { id: 'moss' }, position: 43.5, playing: true })
      await invoke('playback.seek', { value: 90 })
      await invoke('playback.pause', {})
      expect(valley.entry('moss')).toEqual({ ...JSON.parse(saved(NS)).positions[2], positionSeconds: 90, updatedAt: 5000 })
      expect(['fern', 'canopy'].map(valley.entry)).toEqual(others)
      await invoke('playback.start', { ids: ['fern'], index: 0 })
      expect(JSON.parse(valley.text()).positions).toHaveLength(3)
      expect(valley.entry('fern')).toMatchObject({ providerId: NS, sourceId: 'music', path: 'Music/fern.mp3' })
    } finally { await dispose() }
  })

  it('goes on with the same track, second and queue on a backend started anew for every step', async () => {
    const steps: [string, object][] = [
      ['playback.start', { ids: ['fern', 'moss'], index: 0 }], ['playback.pause', {}], ['playback.seek', { value: 30 }],
      ['playback.add', { ids: ['canopy'], where: 'end' }], ['playback.next', {}], ['playback.pause', {}], ['playback.snapshot', {}]
    ]
    const run = async (restart: boolean) => {
      const valley = host(saved(NS))
      const mock = mockHost({ datasets: { [`${NS}/tracks`]: ['fern', 'moss', 'canopy'].map(track) } })
      const start = () => startBackend(mock.api, { playback: { createLocalPlayer: valley.createLocalPlayer } })
      let backend = start(), last: Record<string, any> = {}
      for (const [id, input] of steps) {
        if (restart) { await backend.dispose(); backend = start() }
        last = await backend.invoke(id, input)
      }
      await backend.dispose()
      const { current, position, playing, queue } = last, ids = queue.map(({ id }: { id: string }) => id)
      // Up Next is kept; the songs of the queue that already played are in the History only.
      return { current: current.id, position, playing, upNext: ids.slice(ids.indexOf(current.id) + 1), kept: valley.entry('fern')!.positionSeconds, players: valley.created.length }
    }
    const plain = await run(false), restarted = await run(true)
    expect([plain.players, restarted.players]).toEqual([1, 8])
    expect({ ...restarted, players: 0 }).toEqual({ ...plain, players: 0 })
    expect(plain).toMatchObject({ current: 'moss', playing: false, upNext: ['canopy'], kept: 30 })
  })

  it('starts empty on a file whose entries still carry the old plugin id, which is why the id tool runs first', async () => {
    const { invoke, dispose } = open(saved('music'))
    try { expect((await invoke('playback.snapshot', {})).current).toBeNull() } finally { await dispose() }
  })
})
