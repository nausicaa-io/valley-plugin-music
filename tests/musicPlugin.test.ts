import Ajv from 'ajv'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IndexEntry, ValleyPluginManifest } from '@valley/plugin-sdk/types'
import {
  applyDeleteSong,
  computeLibrarySync,
  dedupeHistory,
  formatTime,
  mediaFilesInFolder,
  mostListened,
  resolveCoverPath,
  resolvePlaylistTracks,
  resolveQueue,
  serializeQueue,
  trackDetailsFromFileName
} from '../src/data'
import { createStore, disposeStore, getStore, MusicStore, nextIndex } from '../src/store'
import { connectPlayback } from './playbackFixture'
import { registerMusicCommands } from '../src/commands'
import { register } from '../src/index'
import { initRuntime } from '../src/runtime'
import { useMusic, useMusicCover } from '../src/hooks'
import { SongEditor } from '../src/SongEditor'
import { Page } from '../src/Page'
import { injectStyles } from '../src/styles'
import { Player } from '../src/Player'
import { NowPlaying } from '../src/surfaces'
import { Cover } from '../src/Panel'
import { PodcastPanelBody } from '../src/PodcastViews'
import { formatPageTarget, parsePageTarget, pinnedNavigator } from '../src/pageNavigator'
import { uiText } from '../src/localization'
import { MusicFence } from '../src/fence'
import {
  normalizeArtistName,
  resolveArtist,
  trackArtists,
  trackCredits,
  tracksForArtist,
  upsertArtists
} from '../src/artists'
import type { Artist, HistoryEntry, Playlist, QueueEntry, Track } from '../src/types'
import {
  createMockValleyApi as createBaseMockValleyApi,
  type MockApiOptions,
  type MockValleyApi
} from '@valley/plugin-testkit'
import { METADATA_PANEL_SEGMENT_V1, PLUGIN_SURFACE_V1, WORKSPACE_VIEW_STATE_V1, WORKSPACE_DETAILS_V1, type DatasetRecord, type PluginIndexPage, type SongMetadataResult } from '@valley/plugin-sdk'
import MUSIC_PLUGIN_CONFIG from '../config.json'

const audioRead = vi.fn(async () => new ArrayBuffer(8))
const media = new WeakMap<MockValleyApi, ReturnType<typeof connectPlayback>>()

interface MusicMockOptions extends Omit<MockApiOptions, 'manifest' | 'datasets'> {
  tracks?: Track[]
  playlists?: Playlist[]
  history?: HistoryEntry[]
  artists?: Artist[]
  queue?: QueueEntry[]
  navigationState?: Record<string, unknown>
}

function createMockValleyApi(options: MusicMockOptions = {}): MockValleyApi {
  const {
    tracks = [],
    playlists = [],
    history = [],
    artists = [],
    queue = [],
    navigationState,
    settings,
    ...rest
  } = options
  const datasets: Record<string, DatasetRecord[]> = {
    'music.tracks': tracks as unknown as DatasetRecord[],
    'music.playlists': playlists.map(({ songIds: _songIds, ...playlist }) => playlist as DatasetRecord),
    'music.playlist_tracks': playlists.flatMap((playlist) =>
      playlist.songIds.map((trackId, position) => ({ playlistId: playlist.id, trackId, position }))
    ),
    'music.play_events': history.map((entry, index) => ({ id: `test-play-${index}`, ...entry })),
    'music.artists': artists.map(({ aliases: _aliases, ...artist }) => artist as DatasetRecord),
    'music.artist_aliases': artists.flatMap((artist) =>
      (artist.aliases ?? []).map((alias) => ({ artistId: artist.id, alias }))
    ),
    'music.queue': queue.map((entry, position) => ({ position, ...entry }))
  }
  const mock = createBaseMockValleyApi({
    ...rest,
    manifest: {
      id: 'music',
      indexState: MUSIC_PLUGIN_CONFIG.indexState as 'scoped',
      datasets: MUSIC_PLUGIN_CONFIG.datasets as unknown as ValleyPluginManifest['datasets']
    },
    settings: { musicPath: 'Music', ...settings, ...(navigationState ? { navigationState } : {}) },
    datasets
  })
  mock.api.backend.call = vi.fn(async (method: string) => {
    if (method === 'audio.open') return { handle: 'audio', size: 8 }
    if (method === 'audio.read') return { base64: Buffer.from(await audioRead()).toString('base64'), done: true }
    if (method === 'audio.close') return null
    throw new Error(`Unexpected backend call: ${method}`)
  }) as unknown as typeof mock.api.backend.call
  const registrations = vi.spyOn(mock.api.commands, 'register')
  const execute = mock.api.commands.execute.bind(mock.api.commands)
  const validator = new Ajv({ strict: false, strictSchema: true, allErrors: true, validateFormats: false, ownProperties: true })
  mock.api.commands.execute = vi.fn(async (id, input, context) => {
    const result = await execute(id, input, context)
    if (result.ok) {
      const command = registrations.mock.calls.map(([value]) => value).find(value => `music:${value.id}` === id) as { outputSchema?: Record<string, unknown> } | undefined
      expect(command?.outputSchema, id).toBeDefined()
      const validate = validator.compile(command!.outputSchema!)
      expect(validate(result.value), `${id}: ${JSON.stringify(validate.errors)}`).toBe(true)
    }
    return result
  }) as typeof mock.api.commands.execute
  media.set(mock, connectPlayback(mock.api))
  mock.api.ui.MediaSurface = props => React.createElement('div', { 'data-media-session': props.sessionId })
  return mock
}

const tracksOf = (mock: MockValleyApi): Track[] =>
  (mock.datasets.get('music.tracks') ?? []) as unknown as Track[]

function playlistsOf(mock: MockValleyApi): Playlist[] {
  const members = mock.datasets.get('music.playlist_tracks') ?? []
  return (mock.datasets.get('music.playlists') ?? []).map((playlist) => {
    const result: Playlist = {
      id: String(playlist.id),
      name: String(playlist.name),
      songIds: members
      .filter((member) => member.playlistId === playlist.id)
      .sort((left, right) => Number(left.position) - Number(right.position))
      .map((member) => String(member.trackId))
    }
    if (typeof playlist.cover === 'string') result.cover = playlist.cover
    return result
  })
}

const historyOf = (mock: MockValleyApi): HistoryEntry[] =>
  (mock.datasets.get('music.play_events') ?? []).map(({ id: _id, ...entry }) => entry as unknown as HistoryEntry)

function artistsOf(mock: MockValleyApi): Artist[] {
  const aliases = mock.datasets.get('music.artist_aliases') ?? []
  return (mock.datasets.get('music.artists') ?? []).map((artist) => ({
    ...(artist as unknown as Omit<Artist, 'aliases'>),
    aliases: aliases.filter((entry) => entry.artistId === artist.id).map((entry) => String(entry.alias))
  }))
}

const track = (id: string, file = `${id}.mp4`): Track => ({ id, title: id, artist: 'a', file })
const byId = (ids: string[]): Map<string, Track> => new Map(ids.map((id) => [id, track(id)]))
const asset = (relPath: string): IndexEntry => ({ relPath, title: relPath, kind: 'asset', mtimeMs: 0 })

describe('Music Properties and explicit automation', () => {
  let restoreAudio: () => void
  beforeEach(() => { restoreAudio = installFakeAudio() })
  afterEach(() => { restoreAudio(); cleanup() })

  it('publishes all result contracts and observes persistent records and exact playlist restoration', async () => {
    const songs = [track('fern', 'Music/fern.mp4'), { ...track('moss', 'Music/moss.mp4'), artist: 'Meadow' }]
    const mock = createMockValleyApi({ tracks: songs, playlists: [{ id: 'canopy', name: 'Canopy', songIds: ['fern', 'moss'] }], history: [{ songId: 'fern', playedAt: '2026-10-05T10:00:00Z' }], indexEntries: songs.map(song => asset(song.file)) })
    const off = register(mock.api)
    try {
      await vi.waitFor(() => expect(getStore()?.getSnapshot().loading).toBe(false))
      const commands = vi.mocked(mock.api.commands.register).mock.calls.map(([value]) => value as typeof value & { outputSchema: Record<string, unknown> })
      expect(commands).toHaveLength(52)
      const ajv = new Ajv({ strict: false, strictSchema: true })
      for (const command of commands) {
        expect(command.outputSchema, command.id).toBeDefined()
        const validate = ajv.compile(command.outputSchema)
        expect(validate({ unexpected: true }), command.id).toBe(false)
      }
      for (const kind of ['tracks', 'artists', 'playlists', 'history']) expect((await mock.api.commands.execute('music:library-query', { kind })).ok).toBe(true)
      expect((await mock.api.commands.execute('music:history', {})).ok).toBe(true)
      const before = structuredClone(mock.datasets.get('music.playlist_tracks'))
      expect((await mock.api.commands.execute('music:playlist-reorder', { id: 'canopy', songIds: ['moss', 'fern'] })).ok).toBe(true)
      expect(playlistsOf(mock)[0].songIds).toEqual(['moss', 'fern'])
      await mock.busUndo.at(-1)!.undo()
      expect(mock.datasets.get('music.playlist_tracks')).toEqual(before)
      const artists = artistsOf(mock)
      expect((await mock.api.commands.execute('music:artist-update', { id: artists[0].id, bio: '' })).ok).toBe(true)
      expect(artistsOf(mock)[0].bio).toBeNull()
      expect((await mock.api.commands.execute('music:artist-merge', { sourceId: artists[1].id, targetId: artists[0].id })).ok).toBe(true)
      expect(artistsOf(mock)).toHaveLength(1)
      expect((await mock.api.commands.execute('music:track-delete', { id: 'moss' })).ok).toBe(true)
      expect(tracksOf(mock).map(song => song.id)).toEqual(['fern'])
    } finally { off() }
  })

  it('validates the remaining playback, queue, refresh and navigation results through their owners', async () => {
    const songs = ['fern', 'moss', 'lichen'].map(id => track(id, `Music/${id}.mp4`))
    const mock = createMockValleyApi({ tracks: songs, playlists: [{ id: 'canopy', name: 'Canopy', songIds: songs.map(song => song.id) }], indexEntries: songs.map(song => asset(song.file)) })
    const off = register(mock.api)
    const call = async (id: string, input?: unknown) => {
      const result = await mock.api.commands.execute(`music:${id}`, input)
      expect(result.ok, id).toBe(true)
      if (!result.ok) throw new Error(JSON.stringify(result))
      return result.value
    }
    try {
      await vi.waitFor(() => expect(getStore()?.getSnapshot().loading).toBe(false))
      await call('playlist', { name: 'Canopy' })
      expect(getStore()?.getSnapshot().currentPlaylistId).toBe('canopy')
      await call('pause')
      expect(getStore()?.getSnapshot().isPlaying).toBe(false)
      await call('toggle')
      expect(getStore()?.getSnapshot().isPlaying).toBe(true)
      await call('shuffle', { mode: 'off' })
      expect(getStore()?.getSnapshot().shuffle).toBe(false)
      await call('seek', { seconds: 0 })
      expect(getStore()?.getSnapshot().currentTime).toBe(0)
      await call('now')
      await call('play-last', { title: 'moss' })
      await call('play-last', { title: 'lichen' })
      const beforeQueue = structuredClone(mock.datasets.get('music.queue'))
      await call('queue-reorder', { from: 0, to: 1 })
      expect(mock.datasets.get('music.queue')).not.toEqual(beforeQueue)
      await call('queue')
      await call('skip')
      await call('back')
      await call('library')
      await call('refresh')
      expect(tracksOf(mock)).toHaveLength(3)
      await call('open-page')
      expect(mock.api.workspace.openMainTab).toHaveBeenLastCalledWith(undefined)
      await call('open-page', { newTab: true })
      expect(mock.api.workspace.openMainTab).toHaveBeenLastCalledWith({ newTab: true })
      const upNext = getStore()?.getSnapshot().upNext.map((song) => song.id)
      await call('stop')
      expect(getStore()?.getSnapshot()).toMatchObject({ isPlaying: false })
      expect(getStore()?.getSnapshot().upNext.map((song) => song.id)).toEqual(upNext)
    } finally { off() }
  })

  it('accepts rescanned tracks whose nullable columns are stored as null in every track result', async () => {
    const tagged = track('fern', 'Music/fern.mp4')
    const untagged = { ...track('moss', 'Music/moss.mp4'), artists: null, album: null, duration: null, favorite: null, addedAt: null, details: null } as unknown as Track
    const mock = createMockValleyApi({ tracks: [tagged, untagged], playlists: [{ id: 'canopy', name: 'Canopy', songIds: ['fern'] }], indexEntries: [tagged, untagged].map(song => asset(song.file)) })
    const off = register(mock.api)
    const call = async (id: string, input?: unknown) => {
      const result = await mock.api.commands.execute(`music:${id}`, input)
      expect(result.ok, `${id}: ${JSON.stringify(result)}`).toBe(true)
    }
    try {
      await vi.waitFor(() => expect(getStore()?.getSnapshot().loading).toBe(false))
      await call('songs')
      await call('library')
      await call('search', { query: 'moss' })
      await call('library-query', { kind: 'tracks' })
      await call('playlist', { name: 'Canopy' })
      await call('play-next', { title: 'moss' })
      await call('play-last', { title: 'moss' })
      await call('queue')
      await call('add-to-playlist', { playlist: 'Canopy', query: 'moss' })
      await call('favorite', { title: 'moss', on: true })
      expect(tracksOf(mock).find(song => song.id === 'moss')).toMatchObject({ album: null, favorite: true })
    } finally { off() }
  })

  it('rejects ambiguous playlist names and edits the explicit selection with undo', async () => {
    const mock = createMockValleyApi({ playlists: [{ id: 'forest', name: 'Nature', songIds: [] }, { id: 'wetlands', name: 'Nature', songIds: [] }] })
    const off = register(mock.api)
    try {
      await vi.waitFor(() => expect(getStore()?.getSnapshot().loading).toBe(false))
      expect(await mock.api.commands.execute('music:rename-playlist', { name: 'Nature', newName: 'Archive' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('Ambiguous') } })
      const subject = { pluginId: 'music', surface: 'main_workspace', view: { view: { mode: 'playlist', id: 'wetlands' } } }
      const result = await mock.api.commands.execute('music:properties-update', { subject, values: { name: 'Wetland songs', cover: 'Pictures/reeds.png' } })
      expect(result.ok).toBe(true)
      expect(getStore()?.getSnapshot().playlists.find((item) => item.id === 'wetlands')).toMatchObject({ name: 'Wetland songs', cover: 'Pictures/reeds.png' })
      expect(getStore()?.getSnapshot().playlists.find((item) => item.id === 'forest')?.name).toBe('Nature')
      await mock.busUndo.at(-1)!.undo()
      expect(getStore()?.getSnapshot().playlists.find((item) => item.id === 'wetlands')).toMatchObject({ name: 'Nature' })
    } finally { off() }
  })

  it('shows plain playlist info with resolved cover paths and deduplicated artist totals', async () => {
    const songs = [
      { ...track('fern', 'Music/fern.mp4'), artist: 'Fern', artists: ['Fern', 'Canopy'], duration: 120 },
      { ...track('moss', 'Music/moss.mp4'), artist: 'Fern alias', artists: ['Fern alias', 'Fern'], duration: 180 },
      { ...track('leaves', 'Music/leaves.mp4'), artist: 'Canopy' }
    ]
    const mock = createMockValleyApi({
      tracks: songs,
      artists: [{ id: 'fern-artist', name: 'Fern', aliases: ['Fern alias'] }, { id: 'canopy-artist', name: 'Canopy' }],
      playlists: [{ id: 'forest', name: 'Forest', cover: 'fern.png', songIds: songs.map(song => song.id) }],
      indexEntries: [...songs.map(song => asset(song.file)), asset('Music/Images/fern.png'), asset('Images/fern.png')]
    })
    const off = register(mock.api)
    try {
      await vi.waitFor(() => expect(getStore()?.getSnapshot().loading).toBe(false))
      const subject = { pluginId: 'music', surface: 'main_workspace' as const, view: { view: { mode: 'playlist', id: 'forest' } } }
      const segment = mock.api.interop.extensions.providers(METADATA_PANEL_SEGMENT_V1)[0].extension
      const { container } = render(React.createElement(React.Fragment, null, segment.render({ relPath: '', kind: 'unsupported', subject })))
      const values = Object.fromEntries([...container.querySelectorAll('.props-info-row')].map(row => [row.querySelector('dt')?.textContent, row.querySelector('dd')?.textContent]))
      expect(values).toMatchObject({ Name: 'Forest', Cover: 'Music/Images/fern.png', Tracks: '3', 'Total time': '5:00', 'Tracks without duration': '1', Artists: '2', Fern: '2 songs · 5 min', Canopy: '2 songs · 2 min' })
      expect(container.querySelector('input, textarea, img, button')).toBeNull()
    } finally { off() }
  })

  it('restores a selected track without starting playback and keeps imported fields read-only', async () => {
    const songs = [track('oak', 'Music/oak.mp4')]
    const mock = createMockValleyApi({ tracks: songs, indexEntries: songs.map((song) => asset(song.file)) })
    const off = register(mock.api)
    try {
      await vi.waitFor(() => expect(getStore()?.getSnapshot().tracks).toHaveLength(1))
      const surface = mock.api.interop.extensions.providers(PLUGIN_SURFACE_V1).find(({ extension }) => extension.surface === 'main_workspace')!.extension
      const state = { v: 1, view: { mode: 'song', id: 'oak' }, searchQuery: 'canopy' }
      await surface.restore(state, undefined, { background: true })
      expect(getStore()?.getSnapshot()).toMatchObject({ pageView: { mode: 'song', id: 'oak' }, currentTrack: null })
      expect(mock.api.workspace.openMainTab).not.toHaveBeenCalled()
      const subject = { pluginId: 'music', surface: 'main_workspace' as const, view: state }
      const segment = mock.api.interop.extensions.providers(METADATA_PANEL_SEGMENT_V1)[0].extension
      expect(await segment.inspect!({ relPath: '', kind: 'unsupported', subject })).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'title', readOnly: true }), expect.objectContaining({ id: 'favorite', type: 'boolean' })]))
      const { container } = render(React.createElement(React.Fragment, null, segment.render({ relPath: '', kind: 'unsupported', subject })))
      expect(container.querySelectorAll('.props-info-row')).toHaveLength(13)
      expect(screen.getByText('Music/oak.mp4', { selector: 'dd' })).toHaveClass('props-info-value')
      expect(container.querySelector('input:not([type="checkbox"]), .settings-row')).not.toBeInTheDocument()
      expect(screen.queryByRole('switch')).toBeNull()
      await act(async () => { await mock.api.commands.execute('music:properties-update', { subject, values: { favorite: true } }) })
      expect(getStore()?.getSnapshot().favorites.has('oak')).toBe(true)
      expect(await mock.api.commands.execute('music:properties-update', { subject, values: { title: 'Changed tag' } })).toMatchObject({ ok: false, error: { message: expect.stringContaining('read-only') } })
      await expect(surface.restore({ view: { mode: 'song', id: 'missing' } })).rejects.toThrow('no longer exists')
    } finally { off() }
  })
})

function createRuntimeStore(mock: ReturnType<typeof createMockValleyApi>): MusicStore {
  initRuntime(mock.api)
  return createStore(mock.api)
}

class FakeAudio {
  static instances: FakeAudio[] = []
  static play = vi.fn(async () => {})
  currentTime = 0
  duration = 100
  readyState = 4
  preload = ''
  volume = 1
  src = ''
  paused = true
  onloadedmetadata: (() => void) | null = null
  onplaying: (() => void) | null = null
  onwaiting: (() => void) | null = null
  onseeking: (() => void) | null = null
  onseeked: (() => void) | null = null
  onerror: (() => void) | null = null
  onended: (() => void) | null = null
  constructor() { FakeAudio.instances.push(this) }
  load(): void { if (this.src) this.onloadedmetadata?.() }
  async play(): Promise<void> {
    this.paused = false
    await FakeAudio.play()
    if (!this.paused) this.onplaying?.()
  }
  pause(): void { this.paused = true }
  removeAttribute(name: string): void { if (name === 'src') this.src = '' }
}

function installFakeAudio(): () => void {
  FakeAudio.instances = []
  FakeAudio.play.mockReset().mockResolvedValue(undefined)
  const savedAudio = globalThis.Audio
  const savedFetch = globalThis.fetch
  globalThis.Audio = FakeAudio as unknown as typeof Audio
  audioRead.mockReset().mockResolvedValue(new ArrayBuffer(8))
  globalThis.fetch = vi.fn(async () => { throw new Error('Direct fetch is forbidden in the plugin sandbox') })
  return () => {
    globalThis.Audio = savedAudio
    globalThis.fetch = savedFetch
  }
}

describe('resolvePlaylistTracks', () => {
  it('resolves ordered ids and drops unknown ones', () => {
    const map = byId(['a', 'b', 'c'])
    expect(resolvePlaylistTracks(['c', 'a', 'missing', 'b'], map).map((t) => t.id)).toEqual(['c', 'a', 'b'])
  })
})

describe('applyDeleteSong', () => {
  it('strips the id from every playlist that contains it', () => {
    const playlists: Playlist[] = [
      { id: 'p1', name: 'P1', songIds: ['a', 'b', 'c'] },
      { id: 'p2', name: 'P2', songIds: ['x', 'y'] },
      { id: 'p3', name: 'P3', songIds: ['b'] }
    ]
    const changed = applyDeleteSong(playlists, 'b')
    expect(changed.map((p) => p.id)).toEqual(['p1', 'p3'])
    expect(changed[0].songIds).toEqual(['a', 'c'])
    expect(changed[1].songIds).toEqual([])
    // original untouched (pure)
    expect(playlists[0].songIds).toEqual(['a', 'b', 'c'])
  })
})

describe('dedupeHistory', () => {
  it('returns most-recent-first, de-duplicated tracks', () => {
    const entries: HistoryEntry[] = [
      { songId: 'a', playedAt: '1' },
      { songId: 'b', playedAt: '2' },
      { songId: 'a', playedAt: '3' },
      { songId: 'gone', playedAt: '4' }
    ]
    expect(dedupeHistory(entries, byId(['a', 'b'])).map((t) => t.id)).toEqual(['a', 'b'])
  })

  it('keeps only the most recently played songs up to the limit', () => {
    const ids = Array.from({ length: 131 }, (_, i) => `s${i}`)
    const entries: HistoryEntry[] = ids.map((songId, i) => ({ songId, playedAt: String(i) }))
    const recent = dedupeHistory(entries, byId(ids), 100)
    expect(recent).toHaveLength(100)
    expect(recent[0].id).toBe('s130')
    expect(recent[99].id).toBe('s31')
  })
})

describe('mostListened', () => {
  it('ranks tracks by play count, dropping deleted songs and capping at the limit', () => {
    const entries: HistoryEntry[] = [
      { songId: 'a', playedAt: '1' },
      { songId: 'b', playedAt: '2' },
      { songId: 'b', playedAt: '3' },
      { songId: 'b', playedAt: '4' },
      { songId: 'a', playedAt: '5' },
      { songId: 'gone', playedAt: '6' },
      { songId: 'c', playedAt: '7' }
    ]
    const ranked = mostListened(entries, byId(['a', 'b', 'c']))
    expect(ranked.map((r) => [r.track.id, r.plays])).toEqual([
      ['b', 3],
      ['a', 2],
      ['c', 1]
    ])
    expect(mostListened(entries, byId(['a', 'b', 'c']), 2)).toHaveLength(2)
  })
})

describe('serializeQueue / resolveQueue', () => {
  it('round-trips through queue entries, dropping missing tracks', () => {
    const tracks = [track('a'), track('b')]
    const entries: QueueEntry[] = serializeQueue(tracks)
    expect(entries).toEqual([{ songId: 'a' }, { songId: 'b' }])
    expect(resolveQueue(entries, byId(['a'])).map((t) => t.id)).toEqual(['a'])
  })
})

describe('mediaFilesInFolder', () => {
  it('keeps only media files under the music folder', () => {
    const entries = [
      asset('Music/song.mp4'),
      asset('Music/cover.jpg'),
      asset('Music/nested/tune.mp3'),
      asset('Else/other.mp4'),
      asset('Music/notes.md')
    ]
    expect(mediaFilesInFolder(entries, 'Music')).toEqual(['Music/song.mp4', 'Music/nested/tune.mp3'])
  })
})

describe('computeLibrarySync', () => {
  it('adds new folder files not yet represented by track rows', () => {
    const tracks = [track('a', 'Music/a.mp4')]
    const entries = [asset('Music/a.mp4'), asset('Music/b.mp4')]
    const sync = computeLibrarySync(tracks, ['Music/a.mp4', 'Music/b.mp4'], entries)
    expect(sync.toAdd).toEqual(['Music/b.mp4'])
    expect(sync.toHeal).toEqual([])
    expect(sync.missing.size).toBe(0)
  })

  it('heals a moved file by searching the realm for its filename', () => {
    const moved = track('a', 'Music/a.mp4')
    const entries = [asset('Archive/old/a.mp4')]
    const sync = computeLibrarySync([moved], [], entries)
    expect(sync.toAdd).toEqual([])
    expect(sync.toHeal).toEqual([{ track: moved, newPath: 'Archive/old/a.mp4' }])
    expect(sync.missing.size).toBe(0)
  })

  it('treats a file renamed within the music folder as a heal, not a new song', () => {
    const moved = track('a', 'Music/old-name (1).mp4')
    // Same basename reappears at a new path inside the folder.
    const entries = [asset('Music/sub/old-name (1).mp4')]
    const sync = computeLibrarySync([moved], ['Music/sub/old-name (1).mp4'], entries)
    expect(sync.toHeal).toEqual([{ track: moved, newPath: 'Music/sub/old-name (1).mp4' }])
    expect(sync.toAdd).toEqual([])
  })

  it('flags tracks whose file is gone from the realm entirely', () => {
    const lost = track('a', 'Music/a.mp4')
    const sync = computeLibrarySync([lost], [], [])
    expect(sync.missing.has('a')).toBe(true)
    expect(sync.toHeal).toEqual([])
  })

  it('keeps a track moved out of the music folder valid without healing', () => {
    const moved = track('a', 'Else/a.mp4')
    const entries = [asset('Else/a.mp4')]
    const sync = computeLibrarySync([moved], [], entries)
    expect(sync.missing.size).toBe(0)
    expect(sync.toHeal).toEqual([])
  })

  it('re-links a whole library moved to a new music folder without adding duplicate songs', () => {
    const songs = [track('a', 'Lounge/Music/Pre-2000/a.mp3'), track('b', 'Lounge/Music/Field Recordings/b.wav')]
    const folder = ['plugins/music/Music/Pre-2000/a.mp3', 'plugins/music/Music/Field Recordings/b.wav']
    const sync = computeLibrarySync(songs, folder, folder.map(asset))
    expect(sync.toAdd).toEqual([])
    expect(sync.toHeal).toEqual([{ track: songs[0], newPath: folder[0] }, { track: songs[1], newPath: folder[1] }])
    expect(sync.missing.size).toBe(0)
  })
})

describe('trackDetailsFromFileName', () => {
  it('humanizes the title and artist filename convention', () => {
    expect(trackDetailsFromFileName('Music/riders_on_the_storm--the_doors.mp4')).toEqual({
      title: 'Riders on the Storm',
      artist: 'The Doors'
    })
    expect(trackDetailsFromFileName('Music/one--u2.mp4')).toEqual({ title: 'One', artist: 'U2' })
  })

  it('humanizes a filename without an artist', () => {
    expect(trackDetailsFromFileName('Music/fresh-song.mp4')).toEqual({ title: 'Fresh Song', artist: '' })
  })
})

describe('nextIndex', () => {
  it('steps forward, wraps on repeat all, and stops at the end otherwise', () => {
    expect(nextIndex(3, 0, 'off')).toBe(1)
    expect(nextIndex(3, 1, 'off')).toBe(2)
    expect(nextIndex(3, 2, 'off')).toBeNull()
    expect(nextIndex(3, 2, 'all')).toBe(0)
    expect(nextIndex(0, -1, 'all')).toBeNull()
    // repeat-one never advances through nextIndex — it rewinds the active element.
    expect(nextIndex(3, 2, 'one')).toBeNull()
  })
})

describe('resolveCoverPath', () => {
  const entries = [asset('Pictures/Summer.JPG'), asset('Music/cover.png'), asset('a/b/c.md')]

  it('prefers an exact path match', () => {
    expect(resolveCoverPath(entries, 'Music/cover.png')).toBe('Music/cover.png')
  })
  it('matches by basename, case-insensitively', () => {
    expect(resolveCoverPath(entries, 'summer.jpg')).toBe('Pictures/Summer.JPG')
  })
  it('follows a stored path whose folder moved, and keeps an unlisted explicit path', () => {
    expect(resolveCoverPath(entries, 'Old/Pictures/summer.jpg')).toBe('Pictures/Summer.JPG')
    expect(resolveCoverPath(entries, '.valley/imported.png')).toBe('.valley/imported.png')
  })
  it('returns null for unknown or empty covers', () => {
    expect(resolveCoverPath(entries, 'nope.png')).toBeNull()
    expect(resolveCoverPath(entries, undefined)).toBeNull()
  })
})

describe('MusicStore', () => {
  let restoreAudio: () => void

  beforeEach(() => {
    restoreAudio = installFakeAudio()
  })

  afterEach(() => {
    cleanup()
    restoreAudio()
  })

  it('keeps a stale hot-reload disposer from tearing down the replacement store', () => {
    const mock = createMockValleyApi()
    initRuntime(mock.api)
    const first = createStore(mock.api)
    const second = createStore(mock.api)
    disposeStore(mock.api, first)
    expect(getStore()).toBe(second)
    disposeStore(mock.api, second)
    expect(getStore()).toBeNull()
  })

  function makeStore(options: MusicMockOptions = {}): {
    store: MusicStore
    mock: ReturnType<typeof createMockValleyApi>
  } {
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      ...options
    })
    return { store: new MusicStore(mock.api), mock }
  }

  it('leaves loading after a failed library read and recovers on refresh', async () => {
    const mock = createMockValleyApi({ settings: { musicPath: '' } })
    const dataset = mock.api.data.dataset.bind(mock.api.data)
    const query = vi.fn().mockRejectedValue(new Error('Library unavailable'))
    vi.spyOn(mock.api.data, 'dataset').mockImplementation(id => id === 'music.tracks' ? { ...dataset(id), query } : dataset(id))
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot()).toMatchObject({ loading: false, libraryError: 'Library unavailable' }))
      query.mockResolvedValue({ rows: [], revision: 0 })
      await store.refresh()
      expect(store.getSnapshot()).toMatchObject({ loading: false, libraryError: null, tracks: [] })
    } finally { await store.dispose() }
  })

  it('reads only the liked track by key, only a new play, and keeps unchanged tracks', async () => {
    const tracks = [
      { id: 'a', title: 'Alpha', artist: 'Nova', file: 'Music/a.mp3' },
      { id: 'b', title: 'Beta', artist: 'Nova', file: 'Music/b.mp3', details: { genre: 'Jazz' } }
    ] as Track[]
    const mock = createMockValleyApi({ tracks, history: [{ songId: 'a', playedAt: '2026-01-01T00:00:00.000Z' }] })
    const dataset = mock.api.data.dataset.bind(mock.api.data)
    const reads: string[] = []
    vi.spyOn(mock.api.data, 'dataset').mockImplementation(id => {
      const handle = dataset(id)
      return { ...handle, query: (query: Parameters<typeof handle.query>[0]) => { if (!(query?.where?.id as { in?: unknown[] } | undefined)?.in) reads.push(id); return handle.query(query) } }
    })
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot()).toMatchObject({ loading: false }))
      await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(2))
      const before = store.getSnapshot()
      reads.length = 0
      await store.toggleFavorite('a')
      await vi.waitFor(() => expect(store.getSnapshot().favorites.has('a')).toBe(true))
      expect(reads).toEqual([])
      const liked = store.getSnapshot()
      expect(liked.tracks[1]).toBe(before.tracks[1])
      expect(liked.tracks[0]).not.toBe(before.tracks[0])
      reads.length = 0
      await act(async () => { await dataset('music.play_events').insert({ id: 'play:new', songId: 'b', playedAt: '2026-01-02T00:00:00.000Z' } as DatasetRecord) })
      await vi.waitFor(() => expect(store.getSnapshot().history.map(track => track.id)).toEqual(['b', 'a']))
      // The testkit also notifies other datasets' subscribers of the insert; the host notifies only the touched one.
      expect(reads).toContain('music.play_events')
      expect(reads.filter(id => !['music.play_events', 'music.tracks'].includes(id))).toEqual([])
      expect(store.getSnapshot().tracks).toBe(liked.tracks)
    } finally { await store.dispose() }
  })

  it('applies changed tracks by key and rereads the dataset for a new track or too many keys', async () => {
    const tracks = ['a', 'c', 'd'].map(id => ({ id, title: id.toUpperCase(), artist: 'Nova', file: `Music/${id}.mp3` })) as Track[]
    const mock = createMockValleyApi({ tracks })
    const dataset = mock.api.data.dataset.bind(mock.api.data)
    const queries: string[] = []
    vi.spyOn(mock.api.data, 'dataset').mockImplementation(id => {
      const handle = dataset(id)
      return { ...handle, query: (query: Parameters<typeof handle.query>[0]) => { if (!(query?.where?.id as { in?: unknown[] } | undefined)?.in) queries.push(id); return handle.query(query) } }
    })
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot()).toMatchObject({ loading: false }))
      await vi.waitFor(() => expect(store.getSnapshot().tracks.map(track => track.id)).toEqual(['a', 'c', 'd']))
      queries.length = 0
      await act(async () => { await dataset('music.tracks').update({ id: 'c' }, { title: 'Cee' }) })
      await vi.waitFor(() => expect(store.getSnapshot().tracks.map(track => track.title)).toEqual(['A', 'Cee', 'D']))
      await act(async () => { await dataset('music.tracks').delete({ id: 'a' }) })
      await vi.waitFor(() => expect(store.getSnapshot().tracks.map(track => track.id)).toEqual(['c', 'd']))
      expect(queries.filter(id => id === 'music.tracks')).toEqual([])
      await act(async () => { await dataset('music.tracks').insert({ id: 'b', title: 'B', artist: 'Nova', file: 'Music/b.mp3' } as DatasetRecord) })
      // A new track takes its place in the dataset's own order (the host's is the primary key).
      await vi.waitFor(() => expect(store.getSnapshot().tracks.map(track => track.id)).toEqual(mock.datasets.get('music.tracks')!.map(row => row.id)))
      expect(store.getSnapshot().tracks).toHaveLength(3)
      expect(queries.filter(id => id === 'music.tracks').length).toBeGreaterThan(0)
      queries.length = 0
      const many = Array.from({ length: 201 }, (_, index) => ({ id: `z${String(index).padStart(3, '0')}`, title: `Z${index}`, artist: 'Nova', file: `Music/z${index}.mp3` }))
      await act(async () => { await dataset('music.tracks').upsert([{ id: 'c', title: 'C', artist: 'Nova', file: 'Music/c.mp3' }, ...many] as DatasetRecord[]) })
      await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(204))
      expect(store.getSnapshot().tracks.find(track => track.id === 'c')?.title).toBe('C')
      expect(queries.filter(id => id === 'music.tracks').length).toBeGreaterThan(0)
    } finally { await store.dispose() }
  })

  it('reads only a newly recorded play and rereads the whole history for a row out of order', async () => {
    const tracks = [{ id: 'a', title: 'Alpha', artist: 'Nova', file: 'Music/a.mp3' }, { id: 'b', title: 'Beta', artist: 'Nova', file: 'Music/b.mp3' }] as Track[]
    const mock = createMockValleyApi({ tracks })
    mock.datasets.set('music.play_events', [{ id: 'play:1000:a', songId: 'a', playedAt: '2026-01-01T00:00:00.000Z' }])
    const dataset = mock.api.data.dataset.bind(mock.api.data)
    const queries: string[] = []
    vi.spyOn(mock.api.data, 'dataset').mockImplementation(id => {
      const handle = dataset(id)
      return { ...handle, query: (query: Parameters<typeof handle.query>[0]) => { if (!(query?.where?.id as { in?: unknown[] } | undefined)?.in) queries.push(id); return handle.query(query) } }
    })
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot()).toMatchObject({ loading: false }))
      await vi.waitFor(() => expect(store.getSnapshot().history.map(track => track.id)).toEqual(['a']))
      queries.length = 0
      await act(async () => { await dataset('music.play_events').insert({ id: 'play:2000:b', songId: 'b', playedAt: '2026-01-02T00:00:00.000Z' }) })
      await vi.waitFor(() => expect(store.getSnapshot().history.map(track => track.id)).toEqual(['b', 'a']))
      expect(queries).not.toContain('music.play_events')
      expect(store.getSnapshot().topPlayed.map(entry => entry.track.id)).toEqual(['a', 'b'])
      await act(async () => { await dataset('music.play_events').insert({ id: 'play:0500:b', songId: 'b', playedAt: '2025-12-31T00:00:00.000Z' }) })
      await vi.waitFor(() => expect(queries).toContain('music.play_events'))
      await vi.waitFor(() => expect(store.getSnapshot().topPlayed).toEqual([expect.objectContaining({ plays: 2 }), expect.objectContaining({ plays: 1 })]))
      expect(store.getSnapshot().history.map(track => track.id)).toEqual(['b', 'a'])
    } finally { await store.dispose() }
  })

  it('waits for complete path hydration before marking tracks missing or resolving covers', async () => {
    const song = track('a', 'Music/a.mp3')
    const entries = [...Array.from({ length: 128 }, (_, i) => asset(`Music/Notes/${i}.md`)), asset(song.file), asset('Music/Images/cover.png'), asset('Notes/outside.md')]
    const mock = createMockValleyApi({ tracks: [song], playlists: [{ id: 'mix', name: 'Mix', songIds: ['a'], cover: 'cover.png' }], indexEntries: entries })
    const observe = mock.api.index.observe
    let release!: (page: PluginIndexPage) => void
    const gate = new Promise<PluginIndexPage>(resolve => { release = resolve })
    let captured: PluginIndexPage | undefined
    vi.spyOn(mock.api.index, 'observe').mockImplementation(async (scope, listener) => {
      const observation = await observe(scope, listener)
      return { ...observation, read: async request => {
        const page = await observation.read(request)
        if (request?.offset === 128) { captured = page; return gate }
        return page
      } }
    })
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(captured).toBeDefined())
      const syncing = store.syncLibrary()
      let settled = false
      void syncing.then(() => { settled = true })
      expect(mock.api.getState().indexEntries).toEqual([])
      expect(store.getIndexEntries()).toEqual([])
      expect(store.getSnapshot().missing.size).toBe(0)
      expect(settled).toBe(false)
      release(captured!)
      await syncing
      expect(store.getIndexEntries()).toHaveLength(130)
      expect(Object.keys(store.getIndexEntries()[0])).toEqual(['relPath'])
      expect(store.getSnapshot().missing.size).toBe(0)
      expect(store.getSnapshot().playlistCovers.mix).toBe('Music/Images/cover.png')
      expect(mock.api.index.observe).toHaveBeenCalledOnce()
      expect(mock.api.index.observe).toHaveBeenCalledWith({ pathPrefix: 'Music', fields: [] }, expect.any(Function))
    } finally { release(captured!); await store.dispose() }
  })

  it('resynchronizes a skipped path revision and refreshes shared cover projections', async () => {
    const song = track('a', 'Music/a.mp3')
    const mock = createMockValleyApi({ tracks: [song], playlists: [{ id: 'mix', name: 'Mix', songIds: ['a'], cover: 'cover.png' }], indexEntries: [asset(song.file)] })
    const observe = mock.api.index.observe
    let skip = true
    vi.spyOn(mock.api.index, 'observe').mockImplementation((scope, listener) => observe(scope, change => {
      if (skip) { skip = false; return }
      listener(change)
    }))
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      await store.syncLibrary()
      mock.emitState({ indexEntries: [asset('Music/Archive/a.mp3')] })
      mock.emitState({ indexEntries: [asset('Music/Archive/a.mp3'), asset('Music/Images/cover.png')] })
      await vi.waitFor(() => expect(store.getSnapshot().playlistCovers.mix).toBe('Music/Images/cover.png'))
      await store.syncLibrary()
      expect(store.getSnapshot().tracks[0].file).toBe('Music/Archive/a.mp3')
      expect(store.getSnapshot().missing.size).toBe(0)
      expect(mock.api.getState().indexEntries).toEqual([])
    } finally { await store.dispose() }
  })

  it('joins a held path read on disposal and never publishes its late snapshot', async () => {
    const mock = createMockValleyApi({ indexEntries: [asset('Music/a.mp3')] })
    const observe = mock.api.index.observe
    let release!: (page: PluginIndexPage) => void
    const gate = new Promise<PluginIndexPage>(resolve => { release = resolve })
    let captured: PluginIndexPage | undefined
    const closed = vi.fn()
    vi.spyOn(mock.api.index, 'observe').mockImplementation(async (scope, listener) => {
      const observation = await observe(scope, listener)
      return { read: async request => { captured = await observation.read(request); return gate }, dispose: async () => { closed(); await observation.dispose() } }
    })
    const store = new MusicStore(mock.api)
    await vi.waitFor(() => expect(captured).toBeDefined())
    const listener = vi.fn()
    store.subscribe(listener)
    const before = store.getSnapshot()
    let settled = false
    const closing = store.dispose()
    void closing.then(() => { settled = true })
    expect(store.dispose()).toBe(closing)
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(closed).toHaveBeenCalledOnce()
    release(captured!)
    await closing
    expect(store.getIndexEntries()).toEqual([])
    expect(store.getSnapshot()).toBe(before)
    expect(listener).not.toHaveBeenCalled()
    expect(tracksOf(mock)).toEqual([])
  })

  it('coalesces pending scans and reuses accepted metadata for visible covers', async () => {
    const mock = createMockValleyApi({ settings: { musicPath: 'Music' }, indexEntries: [asset('Music/fresh.mp3')] })
    let settle!: (result: SongMetadataResult) => void
    const read = vi.spyOn(mock.api.drivers.media, 'readMetadata').mockReturnValue(new Promise((resolve) => { settle = resolve }))
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
      const first = store.syncLibrary()
      expect(store.syncLibrary()).toBe(first)
      expect(store.syncLibrary()).toBe(first)
      settle({ ok: true, data: { title: 'Fresh', artist: 'Canopy', album: null, cover: null } })
      await first
      expect(tracksOf(mock)).toHaveLength(1)
      expect(tracksOf(mock)[0]).toMatchObject({ title: 'Fresh', artist: 'Canopy' })
      const off = store.subscribeCover(tracksOf(mock)[0].id, vi.fn())
      await Promise.resolve()
      expect(read).toHaveBeenCalledTimes(1)
      off()
    } finally { store.dispose() }
  })

  it.each(['dispose', 'realm round trip'] as const)('does not write a held scan after %s', async (change) => {
    const realm = { path: '/fixture-a', name: 'fixture-a', displayName: 'Fixture A' }
    const mock = createMockValleyApi({ realm, settings: { musicPath: 'Music' }, indexEntries: [asset('Music/fresh.mp3')] })
    let settle!: (result: SongMetadataResult) => void
    const read = vi.spyOn(mock.api.drivers.media, 'readMetadata').mockReturnValue(new Promise((resolve) => { settle = resolve }))
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
      const pending = store.syncLibrary()
      if (change === 'dispose') store.dispose()
      else {
        mock.emitState({ realm: { ...realm, path: '/fixture-b' } })
        mock.emitState({ realm })
      }
      settle({ ok: true, data: { title: 'Late', artist: 'Canopy', album: null, cover: null } })
      await pending
      await store.syncLibrary()
      expect(tracksOf(mock)).toEqual([])
      expect(read).toHaveBeenCalledTimes(1)
    } finally { store.dispose() }
  })

  it('invalidates retained native metadata on realm changes and detaches on unload', async () => {
    const songs = [track('a', 'Music/a.mp3')]
    const mock = createMockValleyApi({ tracks: songs, indexEntries: songs.map((song) => asset(song.file)) })
    let changed!: () => void
    const detached = vi.fn()
    vi.spyOn(mock.api.realm, 'onChanged').mockImplementation((listener) => { changed = () => listener({ full: true }); return detached })
    const read = vi.spyOn(mock.api.drivers.media, 'readMetadata')
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const listener = vi.fn()
      const off = store.subscribeCover('a', listener)
      await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1))
      store.getCoverUrl('a')
      mock.emitState({ activePath: 'Elsewhere.md' })
      expect(read).toHaveBeenCalledTimes(1)
      changed()
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
      off()
      store.dispose()
      expect(detached).toHaveBeenCalledTimes(1)
      changed()
      expect(read).toHaveBeenCalledTimes(2)
    } finally { store.dispose() }
  })

  it('retargets playback cover demand when the accepted track path changes', async () => {
    const song = track('canopy', 'Music/canopy.mp3')
    const { store, mock } = makeStore({ tracks: [song], indexEntries: [asset(song.file)] })
    const read = vi.spyOn(mock.api.drivers.media, 'readMetadata')
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      store.playTrack(song)
      await store.flushPersistence()
      await vi.waitFor(() => expect(read).toHaveBeenCalledWith(song.file))
      mock.datasets.set('music.tracks', [{ ...song, file: 'Music/renamed.mp3' }])
      mock.emitState({ indexEntries: [asset('Music/renamed.mp3')] })
      await store.load()
      await vi.waitFor(() => expect(read).toHaveBeenCalledWith('Music/renamed.mp3'))
      expect(read).toHaveBeenCalledTimes(2)
    } finally { store.dispose() }
  })

  it('trusts the newest visibility change in a delivery and loads the now-playing cover without an observer', async () => {
    const songs = [track('a', 'Music/a.mp3'), track('b', 'Music/b.mp3')]
    const { store, mock } = makeStore({ tracks: songs, indexEntries: songs.map((song) => asset(song.file)) })
    initRuntime(mock.api)
    let visibility!: (entries: IntersectionObserverEntry[]) => void
    const observed = vi.fn()
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof visibility) { visibility = callback }
      observe = observed
      disconnect = vi.fn()
    })
    const read = vi.spyOn(mock.api.drivers.media, 'readMetadata')
    function Probe({ id, eager }: { id: string; eager?: boolean }) {
      const { ref } = useMusicCover(store, id, { eager })
      return React.createElement('span', { ref })
    }
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      render(React.createElement(Probe, { id: 'b', eager: true }))
      await vi.waitFor(() => expect(read).toHaveBeenCalledWith('Music/b.mp3'))
      expect(observed).not.toHaveBeenCalled()
      render(React.createElement(Probe, { id: 'a' }))
      expect(observed).toHaveBeenCalledOnce()
      act(() => visibility([{ isIntersecting: false }, { isIntersecting: true }] as IntersectionObserverEntry[]))
      await vi.waitFor(() => expect(read).toHaveBeenCalledWith('Music/a.mp3'))
    } finally { vi.unstubAllGlobals(); store.dispose() }
  })

  it('observes visible cover demand, reuses it on reentry, and ignores late observer delivery', async () => {
    const songs = [track('a', 'Music/a.mp3')]
    const { store, mock } = makeStore({ tracks: songs, indexEntries: songs.map((song) => asset(song.file)) })
    initRuntime(mock.api)
    let visibility!: (entries: IntersectionObserverEntry[]) => void
    const disconnect = vi.fn()
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof visibility) { visibility = callback }
      observe = vi.fn()
      disconnect = disconnect
    })
    const read = vi.spyOn(mock.api.drivers.media, 'readMetadata')
    const subscribe = vi.spyOn(store, 'subscribeCover')
    function CoverProbe() {
      const { url, ref } = useMusicCover(store, 'a')
      return React.createElement('span', { ref }, url ?? 'Placeholder')
    }
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const view = render(React.createElement(CoverProbe))
      expect(read).not.toHaveBeenCalled()
      const setVisible = (isIntersecting: boolean) => act(() => visibility([{ isIntersecting } as IntersectionObserverEntry]))
      setVisible(true)
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
      setVisible(false)
      setVisible(true)
      await Promise.resolve()
      expect(read).toHaveBeenCalledTimes(1)
      expect(subscribe).toHaveBeenCalledTimes(2)
      view.unmount()
      expect(disconnect).toHaveBeenCalledTimes(1)
      setVisible(true)
      expect(subscribe).toHaveBeenCalledTimes(2)
    } finally { cleanup(); store.dispose(); vi.unstubAllGlobals() }
  })

  it('keeps the observed cover element stable when the placeholder becomes an image', async () => {
    const song = track('canopy', 'Music/canopy.mp3')
    const mock = createMockValleyApi({ tracks: [song], indexEntries: [asset(song.file)], songMetadata: {
      [song.file]: { title: null, artist: null, album: null, cover: { data: new Uint8Array([1, 2, 3]), mime: 'image/png' } }
    } })
    initRuntime(mock.api)
    let visibility!: (entries: IntersectionObserverEntry[]) => void
    const observed = vi.fn()
    const disconnected = vi.fn()
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof visibility) { visibility = callback }
      observe = observed
      disconnect = disconnected
    })
    const revoked = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:canopy-cover')
      static revokeObjectURL = revoked
    })
    const store = createStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const view = render(React.createElement(Cover, { trackId: song.id }))
      const element = observed.mock.calls[0][0]
      act(() => visibility([{ isIntersecting: true } as IntersectionObserverEntry]))
      await waitFor(() => expect(view.container.querySelector('img')?.getAttribute('src')).toBe('blob:canopy-cover'))
      expect(observed).toHaveBeenCalledTimes(1)
      expect(element).toBe(view.container.firstElementChild)
      expect(disconnected).not.toHaveBeenCalled()
      view.unmount()
      expect(disconnected).toHaveBeenCalledTimes(1)
      disposeStore(mock.api, store)
      expect(revoked).toHaveBeenCalledTimes(1)
      expect(revoked).toHaveBeenCalledWith('blob:canopy-cover')
    } finally { cleanup(); disposeStore(mock.api, store); vi.unstubAllGlobals() }
  })

  it('updates real playback ticks without rebuilding library, queue, or view projections', async () => {
    const songs = [track('a', 'Music/a.mp4'), track('b', 'Music/b.mp4')]
    const { store, mock } = makeStore({ tracks: songs, playlists: [{ id: 'mix', name: 'Mix', songIds: ['a', 'b'], cover: 'cover.png' }], indexEntries: [...songs.map((song) => asset(song.file)), asset('Music/cover.png')] })
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      vi.useFakeTimers()
      store.playQueue(songs, 0, 'mix')
      await store.flushPersistence()
      await vi.advanceTimersByTimeAsync(0)
      await store.flushPersistence()
      const before = store.getSnapshot()
      const readIndex = vi.spyOn(mock.api, 'getState')
      const readSettings = vi.spyOn(mock.api.settings, 'get')
      const readData = vi.spyOn(mock.api.data, 'dataset')
      media.get(mock)!.observe({ positionSeconds: 3 })
      await vi.advanceTimersByTimeAsync(1000)
      expect(store.getSnapshot().currentTime).toBe(3)
      expect(media.get(mock)!.getSnapshot()?.state.positionSeconds).toBe(3)
      expect(readIndex).not.toHaveBeenCalled()
      expect(readSettings).not.toHaveBeenCalled()
      expect(readData).not.toHaveBeenCalled()
      store.setVolume(0.4)
      await store.flushPersistence()
      store.pause()
      await store.flushPersistence()
      const after = store.getSnapshot()
      expect(after).toMatchObject({ volume: 0.4, isPlaying: false })
      for (const key of ['tracks', 'playlists', 'artists', 'playlistTracks', 'playlistCovers', 'favorites', 'history', 'recentlyPlayed', 'topPlayed', 'missing', 'upNext', 'leftPanelSections'] as const) {
        expect(after[key], key).toBe(before[key])
      }
    } finally { store.dispose(); vi.useRealTimers() }
  })

  it('keeps queue edits and navigation separate from library history and playback publication', async () => {
    const songs = [track('a', 'Music/a.mp4'), track('b', 'Music/b.mp4')]
    const { store, mock } = makeStore({ tracks: songs, playlists: [{ id: 'mix', name: 'Mix', songIds: ['a', 'b'] }], indexEntries: songs.map((song) => asset(song.file)) })
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const before = store.getSnapshot()
      const changed = vi.fn()
      const offPlayback = mock.api.backend.on('playback.changed', changed)
      store.showPlaylist('mix')
      store.setPageSearch('song')
      store.setLeftPanelSearch('mix')
      store.setRightQueueOpen(false)
      expect(changed).not.toHaveBeenCalled()
      expect(store.getSnapshot().upNext).toBe(before.upNext)
      store.addTracksToQueue(songs)
      await store.flushPersistence()
      store.reorderQueue(0, 1)
      await store.flushPersistence()
      expect(store.getSnapshot().upNext.map((song) => song.id)).toEqual(['b', 'a'])
      store.removeFromQueue(0)
      await store.flushPersistence()
      expect(store.getSnapshot().upNext.map((song) => song.id)).toEqual(['a'])
      store.clearQueue()
      await store.flushPersistence()
      expect(store.getSnapshot().upNext).toEqual([])
      for (const key of ['tracks', 'playlists', 'playlistTracks', 'playlistCovers', 'favorites', 'history', 'topPlayed'] as const) {
        expect(store.getSnapshot()[key], key).toBe(before[key])
      }
      expect(historyOf(mock)).toEqual([])
      expect(changed.mock.calls.length).toBeGreaterThanOrEqual(4)
      offPlayback()
    } finally { store.dispose() }
  })

  it('refreshes library projections when favorites, history, or playlist contents change', async () => {
    const songs = [track('a', 'Music/a.mp4'), track('b', 'Music/b.mp4')]
    const { store } = makeStore({ tracks: songs, playlists: [{ id: 'mix', name: 'Mix', songIds: ['a', 'b'] }], indexEntries: songs.map((song) => asset(song.file)) })
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const before = store.getSnapshot()
      await store.toggleFavorite('a')
      expect(store.getSnapshot().favorites).not.toBe(before.favorites)
      expect(store.getSnapshot().favorites.has('a')).toBe(true)
      expect(store.getSnapshot().playlistTracks.mix[0].favorite).toBe(true)
      store.playTrack(store.getSnapshot().tracks.find(track => track.id === 'b')!, { playlistId: 'mix' })
      await store.flushPersistence()
      await store.flushPersistence()
      expect(store.getSnapshot().history.map((song) => song.id)).toEqual(['b'])
      expect(store.getSnapshot().topPlayed[0]).toMatchObject({ track: { id: 'b' }, plays: 1 })
      await store.reorderPlaylist('mix', ['b'])
      expect(store.getSnapshot().playlistTracks.mix.map((song) => song.id)).toEqual(['b'])
    } finally { store.dispose() }
  })

  it.each([999, 1000, 1001])('preserves every relationship when editing %i-track playlists and artist aliases', async (count) => {
    const songs = Array.from({ length: count }, (_, index) => track(`song-${index}`, `Music/song-${index}.mp4`))
    const aliases = Array.from({ length: count }, (_, index) => `alias-${index}`)
    const { store, mock } = makeStore({
      tracks: songs, playlists: [{ id: 'large', name: 'Large', songIds: songs.map((song) => song.id) }],
      artists: [{ id: 'artist', name: 'a', aliases }], indexEntries: songs.map((song) => asset(song.file))
    })
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const transaction = vi.spyOn(mock.api.data, 'transaction')
      await store.renamePlaylist('large', 'Renamed')
      await store.updateArtistProperties('artist', { name: 'Renamed artist' })
      expect(playlistsOf(mock)[0].songIds).toEqual(songs.map((song) => song.id))
      expect(artistsOf(mock).find((artist) => artist.id === 'artist')?.aliases).toEqual(expect.arrayContaining([...aliases, 'a']))
      expect(artistsOf(mock).find((artist) => artist.id === 'artist')?.aliases).toHaveLength(count + 1)
      const changed = songs.map((song) => song.id).reverse().slice(1)
      await store.reorderPlaylist('large', changed)
      expect(playlistsOf(mock)[0].songIds).toEqual(changed)
      expect(transaction.mock.calls.every(([operations]) => operations.length <= 1000)).toBe(true)
    } finally { store.dispose() }
  })

  it('clears a large playlist atomically and leaves every row intact when a late grouped key is rejected', async () => {
    const songs = Array.from({ length: 1001 }, (_, index) => track(`song-${index}`, `Music/song-${index}.mp4`))
    const original = songs.map((song) => song.id)
    const { store, mock } = makeStore({ tracks: songs, playlists: [{ id: 'large', name: 'Large', songIds: original }], indexEntries: songs.map((song) => asset(song.file)) })
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const transact = mock.api.data.transaction
      const transaction = vi.spyOn(mock.api.data, 'transaction')
      transaction.mockImplementationOnce((operations, options) => transact([...operations, { dataset: 'music.playlist_tracks', operation: 'delete-many', keys: [{ playlistId: 'large' }] }], options))
      await expect(store.reorderPlaylist('large', [])).rejects.toThrow()
      expect(transaction).toHaveBeenCalledOnce()
      expect(playlistsOf(mock)[0].songIds).toEqual(original)
      expect(store.getSnapshot().playlists[0].songIds).toEqual(original)
      await store.reorderPlaylist('large', [])
      expect(transaction).toHaveBeenCalledTimes(2)
      expect(transaction.mock.calls[1][0]).toHaveLength(2)
      expect(transaction.mock.calls[1][0][1]).toEqual({ dataset: 'music.playlist_tracks', operation: 'delete-many', keys: original.map((_id, position) => ({ playlistId: 'large', position })) })
      expect(playlistsOf(mock)[0].songIds).toEqual([])
      expect(store.getSnapshot().playlists[0].songIds).toEqual([])
    } finally { store.dispose() }
  })

  it('persists a large queue with one batch and removes it with one exact-key group', async () => {
    const songs = Array.from({ length: 1001 }, (_, index) => track(`song-${index}`, `Music/song-${index}.mp4`))
    const { store, mock } = makeStore({ tracks: songs, indexEntries: songs.map(song => asset(song.file)) })
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const dataset = mock.api.data.dataset, queue = dataset('music.queue')
      vi.spyOn(mock.api.data, 'dataset').mockImplementation(((id) => id === 'music.queue' ? queue : dataset(id)) as typeof dataset)
      const applyBatch = queue.batch, batch = vi.spyOn(queue, 'batch')
      store.addTracksToQueue(songs, 'end')
      await store.flushPersistence()
      await mock.runBeforeUnload()
      expect(batch).toHaveBeenCalledOnce()
      expect(batch.mock.calls[0][0]).toHaveLength(1)
      expect(mock.datasets.get('music.queue')).toHaveLength(1001)
      batch.mockImplementationOnce((operations, options) => applyBatch([...operations, { operation: 'delete-many', keys: [{}] }], options))
      store.clearQueue()
      await expect(mock.runBeforeUnload()).rejects.toThrow()
      expect(mock.datasets.get('music.queue')).toHaveLength(1001)
      await mock.runBeforeUnload()
      expect(batch).toHaveBeenCalledTimes(3)
      expect(batch.mock.calls[2][0]).toEqual([{ operation: 'delete-many', keys: songs.map((_song, position) => ({ position })) }])
      expect(mock.datasets.get('music.queue')).toEqual([])
    } finally { store.dispose() }
  })

  it('merges and restores more than one thousand artist aliases in one transaction per action', async () => {
    const aliases = Array.from({ length: 1001 }, (_, index) => `alias-${index}`)
    const { store, mock } = makeStore({ artists: [{ id: 'source', name: 'Source', aliases }, { id: 'target', name: 'Target', aliases: ['existing'] }] })
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const transaction = vi.spyOn(mock.api.data, 'transaction')
      await store.mergeArtists('source', 'target')
      expect(transaction).toHaveBeenCalledOnce()
      expect(transaction.mock.calls[0][0].length).toBeLessThan(1000)
      expect(transaction.mock.calls[0][1]?.expected).toEqual(expect.arrayContaining([
        expect.objectContaining({ dataset: 'music.artists', key: { id: 'source' }, revision: expect.any(Number) }),
        expect.objectContaining({ dataset: 'music.artists', key: { id: 'target' }, revision: expect.any(Number) }),
        expect.objectContaining({ dataset: 'music.artist_aliases', revision: expect.any(Number) })
      ]))
      expect(artistsOf(mock).find(artist => artist.id === 'target')?.aliases).toHaveLength(1003)
      const action = mock.undoActions.at(-1)!
      await action.undo()
      expect(transaction).toHaveBeenCalledTimes(2)
      expect(artistsOf(mock).find(artist => artist.id === 'source')?.aliases).toEqual(aliases)
      expect(artistsOf(mock).find(artist => artist.id === 'target')?.aliases).toEqual(['existing'])
      await action.redo!()
      expect(transaction).toHaveBeenCalledTimes(3)
      expect(artistsOf(mock).some(artist => artist.id === 'source')).toBe(false)
    } finally { store.dispose() }
  })

  it('flushes pending navigation and queue state before unload and leaves no disposal writes', async () => {
    const songs = ['oak', 'fern'].map((id) => track(id, `Music/${id}.mp4`))
    const { store, mock } = makeStore({ tracks: songs, indexEntries: songs.map((song) => asset(song.file)) })
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      store.setPageSearch('forest')
      let finish!: () => void
      const pending = new Promise<void>((resolve) => { finish = resolve })
      const dataset = mock.api.data.dataset
      const queue = dataset('music.queue')
      const batch = queue.batch
      vi.spyOn(mock.api.data, 'dataset').mockImplementation(((id) => id === 'music.queue' ? queue : dataset(id)) as typeof dataset)
      const writes = vi.spyOn(queue, 'batch').mockImplementation(async (...args) => {
        await pending
        return batch(...args)
      })
      const setSetting = mock.api.settings.set
      const navigationWrites = vi.spyOn(mock.api.settings, 'set').mockImplementation(async (...args) => {
        if (args[0] === 'navigationState') await pending
        return setSetting(...args)
      })
      const flushPlayback = vi.spyOn(store, 'flushPersistence')
      store.addTracksToQueue(store.getSnapshot().tracks, 'end')
      let prepared = false
      const saving = mock.runBeforeUnload().then(() => { prepared = true })
      await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(1))
      expect(prepared).toBe(false)
      expect(flushPlayback).not.toHaveBeenCalled()
      store.setPageSearch('new forest')
      store.addTracksToQueue([songs[0]], 'end')
      finish()
      await saving
      expect(flushPlayback).toHaveBeenCalled()
      expect(mock.api.settings.get().navigationState).toMatchObject({ searchQuery: 'new forest' })
      expect(mock.datasets.get('music.queue')?.map((row) => row.songId)).toEqual(['oak', 'fern', 'oak'])
      expect(writes).toHaveBeenCalledTimes(2)
      const savedNavigationWrites = navigationWrites.mock.calls.length
      const savedWrites = writes.mock.calls.length
      store.dispose()
      await mock.runBeforeUnload()
      expect(writes).toHaveBeenCalledTimes(savedWrites)
      expect(navigationWrites).toHaveBeenCalledTimes(savedNavigationWrites)
    } finally { store.dispose() }
  })

  it('hydrates the saved queue before publishing the interactive library', async () => {
    const songs = ['oak', 'fern'].map((id) => track(id, `Music/${id}.mp4`))
    const mock = createMockValleyApi({ tracks: songs, queue: serializeQueue([songs[0]]), indexEntries: songs.map((song) => asset(song.file)) })
    const dataset = mock.api.data.dataset
    const queue = dataset('music.queue')
    const query = queue.query
    let finish!: () => void
    const blocked = new Promise<void>((resolve) => { finish = resolve })
    const read = vi.spyOn(queue, 'query').mockImplementationOnce(async (...args) => { await blocked; return query(...args) })
    vi.spyOn(mock.api.data, 'dataset').mockImplementation(((id) => id === 'music.queue' ? queue : dataset(id)) as typeof dataset)
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
      expect(store.getSnapshot()).toMatchObject({ loading: true, tracks: [] })
      finish()
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      expect(store.getSnapshot().upNext.map((song) => song.id)).toEqual(['oak'])
      store.addTracksToQueue([songs[1]], 'end')
      await store.flushPersistence()
      await mock.runBeforeUnload()
      expect(mock.datasets.get('music.queue')?.map((row) => row.songId)).toEqual(['oak', 'fern'])
    } finally { finish(); store.dispose() }
  })

  it('refuses unload on a failed queue save, retains the queue, and retries the pending state', async () => {
    const songs = [track('oak', 'Music/oak.mp4')]
    const { store, mock } = makeStore({ tracks: songs, indexEntries: songs.map((song) => asset(song.file)) })
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const dataset = mock.api.data.dataset
      const queue = dataset('music.queue')
      vi.spyOn(mock.api.data, 'dataset').mockImplementation(((id) => id === 'music.queue' ? queue : dataset(id)) as typeof dataset)
      const writes = vi.spyOn(queue, 'batch').mockRejectedValue(new Error('disk full'))
      store.addTracksToQueue(store.getSnapshot().tracks, 'end')
      await expect(mock.runBeforeUnload()).rejects.toThrow('Could not save Music state')
      expect(writes).toHaveBeenCalledTimes(1)
      expect(store.getSnapshot().upNext.map((song) => song.id)).toEqual(['oak'])
      expect(mock.datasets.get('music.queue')).toEqual([])
      writes.mockRestore()
      await mock.runBeforeUnload()
      expect(mock.datasets.get('music.queue')?.map((row) => row.songId)).toEqual(['oak'])
    } finally { store.dispose() }
  })

  it('loads the library, registers a playback source and scans the folder', async () => {
    const existing = track('a', 'Music/a.mp4')
    const { store, mock } = makeStore({
      tracks: [existing],
      indexEntries: [asset('Music/a.mp4'), asset('Music/fresh-song.mp4')]
    })

    await vi.waitFor(() => {
      expect(tracksOf(mock)).toHaveLength(2)
    })
    const added = tracksOf(mock)[1]
    expect(added.file).toBe('Music/fresh-song.mp4')
    expect(added.title).toBe('Fresh Song')

    expect(store.getSnapshot().sessionId).toBe('music-session')
    expect(mock.playbackSources.size).toBe(0)
    store.dispose()
    expect(media.get(mock)!.player.dispose).not.toHaveBeenCalled()
  })

  it('repairs legacy filename titles from embedded media metadata', async () => {
    const file = 'Music/riders_on_the_storm--the_doors.mp4'
    const legacy = {
      ...track('riders', file),
      title: 'riders_on_the_storm--the_doors',
      artist: '',
      addedAt: '2026-08-29T21:12:32.499Z'
    }
    const { store, mock } = makeStore({
      tracks: [legacy],
      indexEntries: [asset(file)],
      songMetadata: {
        [file]: { title: 'Riders on the Storm', artist: 'The Doors', album: 'L.A. Woman', cover: null }
      }
    })

    await vi.waitFor(() => {
      expect(tracksOf(mock)[0]).toMatchObject({
        id: 'riders',
        title: 'Riders on the Storm',
        artist: 'The Doors',
        album: 'L.A. Woman'
      })
    })
    expect(store.getSnapshot().tracks[0]).toMatchObject({ title: 'Riders on the Storm', artist: 'The Doors' })
    store.dispose()
  })

  it('renders a functional settings pane that saves the folder and rescans', async () => {
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      indexEntries: [
        asset('Music/old.mp3'),
        asset('Audio/new.mp3'),
        asset('Audio/live.mov')
      ]
    })
    const dispose = register(mock.api)
    const calls = (mock.api.registerView as unknown as { mock: { calls: [string, React.ComponentType][] } }).mock.calls
    const SettingsView = calls.find(([key]) => key === 'music.settings')?.[1]
    expect(SettingsView).toBeDefined()

    render(React.createElement(SettingsView!))
    expect(await screen.findByText('1 media file found in this folder.')).toHaveClass('music-settings-positive')

    const folderField = screen.getByLabelText('Music folder')
    fireEvent.change(folderField, { target: { value: 'Audio' } })
    expect(await screen.findByText('2 media files found in this folder.')).toHaveClass('music-settings-positive')
    // RealmFolderField has no Save button — it commits on Enter/blur.
    fireEvent.blur(folderField)

    await waitFor(() => {
      expect(mock.driverCalls).toContainEqual({
        driver: 'settings',
        method: 'updatePluginSettings',
        payload: { pluginId: 'music', key: 'musicPath', value: 'Audio' }
      })
      expect(tracksOf(mock).map((track) => track.file)).toEqual(
        expect.arrayContaining(['Audio/new.mp3', 'Audio/live.mov'])
      )
    })
    await screen.findByText('Saved and rescanned.')
    dispose()
  })

  it('scans the podcast folder into shows kept apart from music and navigates them in podcast mode', async () => {
    const { store, mock } = makeStore({
      settings: { musicPath: 'Music', podcastPath: 'Podcasts' },
      indexEntries: [
        asset('Music/song.mp3'),
        asset('Podcasts/Daily/001-intro.mp3'),
        asset('Podcasts/Daily/002-next.mp3'),
        asset('Podcasts/Daily/cover.png'),
        asset('Podcasts/loose.mp3')
      ]
    })
    try {
      await vi.waitFor(() => expect(store.getSnapshot().episodes).toHaveLength(3))
      const snap = store.getSnapshot()
      expect(snap.tracks.map((item) => item.file)).toEqual(['Music/song.mp3'])
      expect(snap.shows.map((show) => [show.id, show.coverPath, show.episodes.map((episode) => episode.file)])).toEqual([
        ['daily', 'Podcasts/Daily/cover.png', ['Podcasts/Daily/002-next.mp3', 'Podcasts/Daily/001-intro.mp3']],
        ['podcasts', null, ['Podcasts/loose.mp3']]
      ])
      expect(snap.libraryMode).toBe('music')
      store.setLibraryMode('podcast')
      expect(store.getSnapshot().libraryMode).toBe('podcast')
      await vi.waitFor(() => expect(mock.api.settings.get().libraryMode).toBe('podcast'))
      store.showPodcastShow('daily')
      expect(store.getSnapshot()).toMatchObject({ podcastView: { mode: 'show', id: 'daily' }, podcastCanGoBack: true })
      store.goPodcastHistory(-1)
      expect(store.getSnapshot().podcastView).toEqual({ mode: 'home' })
    } finally { await store.dispose() }
  })

  it('resumes an episode at its saved position and records progress on pause', async () => {
    const episode: Track = { id: 'ep', title: 'Episode', artist: '', file: 'Podcasts/Show/ep.mp3' }
    const { store, mock } = makeStore({
      settings: { musicPath: 'Music', podcastPath: 'Podcasts', podcastProgress: { ep: { position: 120, duration: 1800, updatedAt: '2026-11-01T00:00:00.000Z' } } },
      tracks: [episode],
      indexEntries: [asset(episode.file)]
    })
    const set = vi.spyOn(mock.api.settings, 'set')
    try {
      await vi.waitFor(() => expect(store.getSnapshot().episodes).toHaveLength(1))
      store.playEpisodes(store.getSnapshot().episodes, 0)
      await store.flushPersistence()
      expect(media.get(mock)!.getSnapshot()?.state.positionSeconds).toBe(120)
      store.pause()
      await store.flushPersistence()
      await vi.waitFor(async () => expect((JSON.parse((await mock.api.data.files.readText('podcast-progress.json')) ?? '{}') as Record<string, { position: number } | undefined>).ep?.position).toBe(120), { timeout: 4000 })
      // The setting is no longer written: it only seeds older positions (GODS G6).
      expect(set.mock.calls.some(([key]) => key === 'podcastProgress')).toBe(false)
    } finally { await store.dispose() }
  })

  it('resumes from the progress file over the older position kept in the settings (GODS G6)', async () => {
    const episode: Track = { id: 'ep', title: 'Episode', artist: '', file: 'Podcasts/Show/ep.mp3' }
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music', podcastPath: 'Podcasts', podcastProgress: { ep: { position: 120, duration: 1800, updatedAt: '2026-11-01T00:00:00.000Z' } } },
      tracks: [episode],
      indexEntries: [asset(episode.file)]
    })
    await mock.api.data.files.writeTextGuarded('podcast-progress.json', JSON.stringify({ ep: { position: 300, duration: 1800, updatedAt: '2026-11-02T00:00:00.000Z' } }), null)
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().episodes).toHaveLength(1))
      await vi.waitFor(() => expect(store.getSnapshot().episodeProgress.ep?.position).toBe(300))
      store.playEpisodes(store.getSnapshot().episodes, 0)
      await store.flushPersistence()
      expect(media.get(mock)!.getSnapshot()?.state.positionSeconds).toBe(300)
    } finally { await store.dispose() }
  })

  it('keeps key moments per episode and applies the podcast speed only to episodes', async () => {
    const episode: Track = { id: 'ep', title: 'Episode', artist: '', file: 'Podcasts/Show/ep.mp3', duration: 1800 }
    const song: Track = { id: 'song', title: 'Song', artist: 'Band', file: 'Music/song.mp3' }
    const { store, mock } = makeStore({ settings: { musicPath: 'Music', podcastPath: 'Podcasts' }, tracks: [episode, song], indexEntries: [asset(episode.file), asset(song.file)] })
    try {
      await vi.waitFor(() => expect(store.getSnapshot().episodes).toHaveLength(1))
      store.addMoment('ep', 300, 'Intro ends')
      store.addMoment('ep', 120)
      store.addMoment('ep', 301)
      expect(store.getSnapshot().episodeMoments.ep).toEqual([{ at: 120, label: '' }, { at: 300, label: 'Intro ends' }])
      store.renameMoment('ep', 120, '  Guest joins ')
      store.removeMoment('ep', 300)
      expect(store.getSnapshot().episodeMoments.ep).toEqual([{ at: 120, label: 'Guest joins' }])
      await vi.waitFor(() => expect(mock.api.settings.get().podcastMoments).toEqual({ ep: [{ at: 120, label: 'Guest joins' }] }))

      store.setPodcastRate(1.5)
      store.playEpisodes(store.getSnapshot().episodes, 0)
      await store.flushPersistence()
      await vi.waitFor(() => expect(media.get(mock)!.getSnapshot()?.state.rate).toBe(1.5))
      expect(mock.api.settings.get().podcastRate).toBe(1.5)
      store.playTrack(store.getSnapshot().tracks.find(track => track.id === 'song')!)
      await store.flushPersistence()
      await vi.waitFor(() => expect(media.get(mock)!.getSnapshot()?.state.rate).toBe(1))
    } finally { await store.dispose() }
  })

  it('fits a wide show cover into the sidebar row instead of showing its corner', async () => {
    const episode: Track = { id: 'ep', title: 'Episode', artist: '', file: 'Podcasts/Show/ep.mp3' }
    const mock = createMockValleyApi({ settings: { musicPath: 'Music', podcastPath: 'Podcasts' }, tracks: [episode], indexEntries: [asset(episode.file), asset('Podcasts/Show/cover.jpg')] })
    const store = createRuntimeStore(mock)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().shows[0]?.coverPath).toBe('Podcasts/Show/cover.jpg'))
      const { container } = render(React.createElement(PodcastPanelBody))
      const img = await vi.waitFor(() => { const found = container.querySelector<HTMLImageElement>('.music-row-play img'); expect(found).not.toBeNull(); return found! })
      expect(img.parentElement).toHaveClass('music-row-play')
      expect(img.style.width).toBe('32px')
      expect(img.style.height).toBe('32px')
    } finally { await disposeStore(mock.api, store) }
  })

  it('shows the podcast player with speed, ±seconds and key moments instead of the queue for an episode', async () => {
    const episode: Track = { id: 'ep', title: 'Episode one', artist: 'Host', file: 'Podcasts/Show/ep.mp3', duration: 1800, details: { description: 'What we talk about', season: '2', episode: '7' } }
    const mock = createMockValleyApi({ settings: { musicPath: 'Music', podcastPath: 'Podcasts', podcastMoments: { ep: [{ at: 90, label: 'Topic' }] } }, tracks: [episode], indexEntries: [asset(episode.file)] })
    const dispose = register(mock.api)
    const store = getStore()!
    try {
      await vi.waitFor(() => expect(store.getSnapshot().episodes).toHaveLength(1))
      store.playEpisodes(store.getSnapshot().episodes, 0)
      await store.flushPersistence()
      render(React.createElement(Player))
      await screen.findByText('Episode one')
      expect(screen.getByText('Key moments')).toBeInTheDocument()
      expect(screen.getByDisplayValue('Topic')).toBeInTheDocument()
      expect(screen.getByDisplayValue('What we talk about')).toBeInTheDocument()
      expect(screen.getByText('Host · S2 · E7')).toBeInTheDocument()
      expect(screen.getByLabelText('Back 15 seconds')).toBeInTheDocument()
      expect(screen.queryByText('Up Next')).not.toBeInTheDocument()
      expect(screen.queryByLabelText('Previous')).not.toBeInTheDocument()
      fireEvent.click(screen.getByLabelText('Playback speed 1×'))
      expect(store.getSnapshot().podcastRate).toBe(1.25)
    } finally { await dispose() }
  })

  it('keeps the initial path empty and persists only an explicit valid choice once', async () => {
    const mock = createMockValleyApi({
      settings: { musicPath: '' },
      indexEntries: [asset('Audio/song.mp3')]
    })
    const dispose = register(mock.api)
    const calls = (mock.api.registerView as unknown as { mock: { calls: [string, React.ComponentType][] } }).mock.calls
    const SettingsView = calls.find(([key]) => key === 'music.settings')?.[1]
    render(React.createElement(SettingsView!))
    const folderField = screen.getByLabelText('Music folder')
    expect(folderField).toHaveValue('')
    expect(folderField).not.toHaveAttribute('placeholder', 'Lifestyle/music')
    expect(screen.queryByText('Folder is not in the current realm index yet.')).not.toBeInTheDocument()

    const settingsWrites = (): typeof mock.driverCalls =>
      mock.driverCalls.filter((call) => call.driver === 'settings' && call.method === 'updatePluginSettings')
    fireEvent.focus(folderField)
    fireEvent.blur(folderField)
    fireEvent.change(folderField, { target: { value: '../outside' } })
    fireEvent.blur(folderField)
    expect(settingsWrites()).toHaveLength(0)

    fireEvent.change(folderField, { target: { value: 'Audio' } })
    fireEvent.blur(folderField)
    await waitFor(() => expect(settingsWrites()).toHaveLength(1))
    expect(settingsWrites()[0]?.payload).toEqual({ pluginId: 'music', key: 'musicPath', value: 'Audio' })
    await screen.findByText('Saved and rescanned.')
    fireEvent.change(folderField, { target: { value: '' } })
    fireEvent.blur(folderField)
    await waitFor(() => expect(mock.api.settings.get().musicPath).toBe(''))
    expect(folderField).toHaveValue('')
    dispose()
  })

  it('rescans when the folder setting changes outside Music', async () => {
    const file = 'plugins/music/Music/Pre-2000/so_what--miles_davis.mp3'
    const { store, mock } = makeStore({ indexEntries: [asset(file)] })
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      expect(tracksOf(mock)).toEqual([])
      await mock.api.settings.set('musicPath', 'plugins/music')
      await vi.waitFor(() => expect(tracksOf(mock).map((song) => song.file)).toEqual([file]))
      expect(store.getSnapshot().musicPath).toBe('plugins/music')
    } finally { store.dispose() }
  })

  it('keeps saved playlists and history when the library folder moves', async () => {
    const songs = [
      track('so-what', 'Lounge/Music/Pre-2000/so_what--miles_davis.mp3'),
      track('field-01', 'Lounge/Music/Field Recordings/field-recording-01.wav')
    ]
    const moved = songs.map((song) => song.file.replace('Lounge/Music/', 'plugins/music/Music/'))
    const history: HistoryEntry[] = [{ songId: 'so-what', playedAt: '2026-09-09T10:00:00.000Z' }]
    const { store, mock } = makeStore({
      settings: { musicPath: 'plugins/music' },
      tracks: songs,
      playlists: [{ id: 'mix', name: 'Mix', songIds: ['field-01', 'so-what'] }],
      history,
      indexEntries: moved.map(asset)
    })
    try {
      await vi.waitFor(() => expect(tracksOf(mock).map((song) => song.file)).toEqual(moved))
      expect(tracksOf(mock).map((song) => song.id)).toEqual(['so-what', 'field-01'])
      expect(playlistsOf(mock)).toEqual([{ id: 'mix', name: 'Mix', songIds: ['field-01', 'so-what'] }])
      expect(historyOf(mock)).toEqual(history)
      await vi.waitFor(() => expect(store.getSnapshot().missing.size).toBe(0))
    } finally { store.dispose() }
  })

  it('clears a page search when a playlist or song is opened from outside the page', async () => {
    const songs = [track('a', 'Music/a.mp3')]
    const { store } = makeStore({ tracks: songs, playlists: [{ id: 'mix', name: 'Mix', songIds: ['a'] }], indexEntries: songs.map((song) => asset(song.file)) })
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      store.setPageSearch('forest')
      store.showPlaylist('mix')
      expect(store.getSnapshot()).toMatchObject({ pageSearch: '', pageView: { mode: 'playlist', id: 'mix' } })
      store.setPageSearch('forest')
      store.revealSong('a')
      expect(store.getSnapshot()).toMatchObject({ pageSearch: '', pageView: { mode: 'playlist', id: 'mix', reveal: 'a' } })
    } finally { store.dispose() }
  })

  it('keeps volume in the host while preserving plugin shuffle and repeat settings', async () => {
    const { store, mock } = makeStore({ settings: { musicPath: 'Music', player: { volume: 0.25, shuffle: true, repeat: 'one' } } })
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    const playerWrites = (): typeof mock.driverCalls =>
      mock.driverCalls.filter((call) => call.driver === 'settings' && (call.payload as { key?: string }).key === 'player')
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      expect(store.getSnapshot()).toMatchObject({ volume: 0.8, shuffle: true, repeatMode: 'one' })
      vi.useFakeTimers()
      store.setVolume(0.6)
      await store.flushPersistence()
      store.setVolume(0.5)
      await store.flushPersistence()
      store.toggleShuffle()
      await store.flushPersistence()
      store.cycleRepeat()
      await store.flushPersistence()
      await vi.advanceTimersByTimeAsync(300)
      expect(playerWrites()).toHaveLength(2)
      expect(mock.api.settings.get().player).toEqual({ volume: 0.25, shuffle: false, repeat: 'off' })
      expect(media.get(mock)!.getSnapshot()?.state.volume).toBe(0.5)
      store.setVolume(0)
      await store.flushPersistence()
      await mock.runBeforeUnload()
      expect(playerWrites()).toHaveLength(2)
      expect(mock.api.settings.get().player).toEqual({ volume: 0.25, shuffle: false, repeat: 'off' })
      expect(media.get(mock)!.getSnapshot()?.state.volume).toBe(0)
      expect(storage).not.toHaveBeenCalled()
    } finally { store.dispose(); vi.useRealTimers(); storage.mockRestore() }
    const restored = new MusicStore(mock.api)
    await vi.waitFor(() => expect(restored.getSnapshot().loading).toBe(false))
    expect(restored.getSnapshot()).toMatchObject({ volume: 0, shuffle: false, repeatMode: 'off' })
    restored.dispose()
  })

  it('publishes separate artist and featured credits with neighboring file paths', async () => {
    const songs = [track('a', 'Music/a.mp4'), { ...track('b', 'Music/b.mp4'), artist: 'Lead & Second feat. Guest', title: 'Song (feat. Guest)' }, track('c', 'Music/c.mp4')]
    const { store, mock } = makeStore({ tracks: songs, indexEntries: songs.map((song) => asset(song.file)) })
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(3))
    store.playQueue(songs, 1, 'playlist-runtime')
    await store.flushPersistence()
    expect(media.get(mock)!.getSnapshot()?.descriptor).toMatchObject({
      artists: ['Lead', 'Second'], feat: ['Guest'], path: 'Music/b.mp4'
    })
    expect(mock.playbackSources.size).toBe(0)
    store.next()
    await store.flushPersistence()
    expect(media.get(mock)!.getSnapshot()?.descriptor).toMatchObject({ path: 'Music/c.mp4' })
    expect(store.getSnapshot().currentPlaylistId).toBe('playlist-runtime')
    store.dispose()
  })

  it('restores a host session paused and resumes before its saved up-next queue', async () => {
    const songs = [track('a', 'Music/a.mp4'), track('b', 'Music/b.mp4'), track('c', 'Music/c.mp4')]
    const mock = createMockValleyApi({ tracks: songs, queue: [{ songId: 'c' }], indexEntries: songs.map(song => asset(song.file)) })
    await media.get(mock)!.player.load({ key: 'b', providerId: 'music', sourceId: 'music', kind: 'video', path: songs[1].file, title: 'b', artists: [], feat: [] }, { position: 47, autoplay: false })
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      expect(store.getSnapshot()).toMatchObject({ currentTrack: { id: 'b' }, currentTime: 47, isPlaying: false })
      store.resumeLast()
      await store.flushPersistence()
      expect(store.getSnapshot()).toMatchObject({ currentTrack: { id: 'b' }, currentTime: 47, isPlaying: true })
      expect(store.getSnapshot().upNext.map(song => song.id)).toEqual(['c'])
    } finally { await store.dispose() }
  })

  it('records play events and claims playback when a track starts', async () => {
    const song = track('a', 'Music/a.mp4')
    const { store, mock } = makeStore({
      tracks: [song],
      indexEntries: [asset('Music/a.mp4')]
    })
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(1))

    store.playTrack(store.getSnapshot().tracks[0])

    await store.flushPersistence()
    await vi.waitFor(() => {
      expect(historyOf(mock)).toHaveLength(1)
    })
    const entry = historyOf(mock)[0]
    expect(entry.songId).toBe('a')
    expect(store.getSnapshot().currentTrack?.id).toBe('a')

    store.dispose()
  })

  it('surfaces a failed media start as a play error', async () => {
    const song = track('a', 'Music/a.mp4')
    const { store, mock } = makeStore({
      tracks: [song],
      indexEntries: [asset('Music/a.mp4')]
    })
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(1))
    vi.mocked(media.get(mock)!.player.load).mockRejectedValueOnce(new Error('Media failed'))
    store.playTrack(store.getSnapshot().tracks[0])

    await store.flushPersistence()
    await vi.waitFor(() => {
      expect(store.getSnapshot().playError).toBe(
        'Media failed'
      )
    })
    store.dispose()
  })

  it('starts immediately and preloads the next queued file without reading full audio bytes', async () => {
    const songs = [track('a', 'Music/a.mp4'), track('b', 'Music/b.mp4')]
    const { store, mock } = makeStore({ tracks: songs, indexEntries: songs.map(song => asset(song.file)) })
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(2))
    store.playQueue(store.getSnapshot().tracks, 0)
    await store.flushPersistence()
    await vi.waitFor(() => expect(store.getSnapshot().buffering).toBe(false))
    expect(FakeAudio.instances).toHaveLength(0)
    expect(media.get(mock)!.player.load).toHaveBeenCalledWith(expect.objectContaining({ path: 'Music/a.mp4' }), { position: 0, autoplay: true })
    expect(media.get(mock)!.player.prepareNext).toHaveBeenCalledWith(expect.objectContaining({ path: 'Music/b.mp4' }))
    expect(audioRead).not.toHaveBeenCalled()
    expect(globalThis.fetch).not.toHaveBeenCalled()
    store.dispose()
  })

  it('advances the queue by promoting the preloaded next stream', async () => {
    const a = track('a', 'Music/a.mp4')
    const b = track('b', 'Music/b.mp4')
    const { store, mock } = makeStore({
      tracks: [a, b],
      indexEntries: [asset('Music/a.mp4'), asset('Music/b.mp4')]
    })
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(2))

    store.playQueue(store.getSnapshot().tracks, 0)

    await store.flushPersistence()
    media.get(mock)!.observe({ status: 'ended' })
    await store.flushPersistence()
    await vi.waitFor(() => expect(store.getSnapshot().currentTrack?.id).toBe('b'))
    expect(store.getSnapshot().isPlaying).toBe(true)
    await vi.waitFor(() => {
      expect(historyOf(mock)).toHaveLength(2)
    })
    store.dispose()
  })

  it('persists playlist covers by filename and resolves them against the Music folder', async () => {
    const { store } = makeStore({
      playlists: [{ id: 'p1', name: 'Sommer', songIds: [] }],
      indexEntries: [asset('Music/Pictures/strand.jpg'), asset('Pictures/strand.jpg')]
    })
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))

    await store.setPlaylistCover('p1', 'strand.jpg')
    await vi.waitFor(() => {
      expect(store.getSnapshot().playlists[0].cover).toBe('strand.jpg')
      expect(store.getSnapshot().playlistCovers['p1']).toBe('Music/Pictures/strand.jpg')
    })

    // A full realm path (as the picker now stores) round-trips verbatim.
    await store.setPlaylistCover('p1', 'Music/Pictures/strand.jpg')
    await vi.waitFor(() => {
      expect(store.getSnapshot().playlists[0].cover).toBe('Music/Pictures/strand.jpg')
      expect(store.getSnapshot().playlistCovers['p1']).toBe('Music/Pictures/strand.jpg')
    })

    // A stored path outside the library folders whose file is in the library follows it (the folder moved).
    await store.setPlaylistCover('p1', 'Old/Pictures/strand.jpg')
    await vi.waitFor(() => {
      expect(store.getSnapshot().playlists[0].cover).toBe('Old/Pictures/strand.jpg')
      expect(store.getSnapshot().playlistCovers['p1']).toBe('Music/Pictures/strand.jpg')
    })

    await store.setPlaylistCover('p1', null)
    await vi.waitFor(() => {
      expect(store.getSnapshot().playlists[0].cover).toBeUndefined()
    })
    store.dispose()
  })

  it('creates, renames and deletes playlists through relational datasets', async () => {
    const { store, mock } = makeStore({ indexEntries: [asset('Music/a.mp4')] })
    await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))

    const id = await store.createPlaylist('Canopy Trail')
    expect(id).toBe('canopy-trail')
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))

    await store.renamePlaylist('canopy-trail', 'Canopy Trail 2026')
    expect(playlistsOf(mock)[0].name).toBe('Canopy Trail 2026')

    await store.deletePlaylist('canopy-trail')
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(0))

    // Deleting a playlist is undoable: ⌘Z restores it with name and members.
    const action = mock.undoActions.at(-1)!
    expect(action.label).toContain('Canopy Trail 2026')
    await action.undo()
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))
    expect(store.getSnapshot().playlists[0].name).toBe('Canopy Trail 2026')

    await action.redo!()
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(0))
    store.dispose()
  })

  it('creates a persistent playlist with its initial song in one write', async () => {
    const existing = track('a', 'Music/a.mp4')
    const { store, mock } = makeStore({
      tracks: [existing],
      indexEntries: [asset(existing.file)]
    })
    await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))

    const id = await store.createPlaylist('Canopy Song', ['a', 'a', 'missing'])

    expect(id).toBe('canopy-song')
    expect(playlistsOf(mock)).toEqual([
      { id: 'canopy-song', name: 'Canopy Song', songIds: ['a'] }
    ])
    await store.load()
    expect(store.getSnapshot().playlistTracks['canopy-song']?.map((song) => song.id)).toEqual(['a'])
    store.dispose()
  })

  it('never adds the same song to a playlist twice', async () => {
    const existing = track('a', 'Music/a.mp4')
    const { store } = makeStore({
      tracks: [existing],
      indexEntries: [asset('Music/a.mp4')]
    })
    await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))

    await store.createPlaylist('Mix')
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))

    await store.addToPlaylist('mix', 'a')
    await vi.waitFor(() => expect(store.getSnapshot().playlists[0].songIds).toEqual(['a']))
    await store.addToPlaylist('mix', 'a')
    expect(store.getSnapshot().playlists[0].songIds).toEqual(['a'])
    store.dispose()
  })

  it('queues multiple tracks next without reversing their order', async () => {
    const songs = ['a', 'b', 'c', 'd'].map((id) => track(id, `Music/${id}.mp4`))
    const { store } = makeStore({
      tracks: songs,
      indexEntries: songs.map((song) => asset(song.file))
    })
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(4))

    const tracks = store.getSnapshot().tracks
    store.playQueue(tracks.slice(0, 2), 0)
    await store.flushPersistence()
    store.addTracksToQueue(tracks.slice(2), 'next')
    await store.flushPersistence()
    expect(store.getSnapshot().upNext.map((t) => t.id)).toEqual(['c', 'd', 'b'])
    store.dispose()
  })

  it('returns a resume failure when the completed backend response still says paused', async () => {
    const song = track('a', 'Music/a.mp4')
    const mock = createMockValleyApi({ tracks: [song], indexEntries: [asset(song.file)] })
    const store = createRuntimeStore(mock)
    const off = registerMusicCommands(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(1))
      store.playTrack(song)
      await store.flushPersistence()
      store.pause()
      await store.flushPersistence()
      const invoke = mock.api.backend.call.bind(mock.api.backend)
      mock.api.backend.call = vi.fn(async (method, input) => method === 'playback.action' && (input as { type?: string })?.type === 'resume'
        ? media.get(mock)!.backend.snapshot()
        : invoke(method, input)) as typeof mock.api.backend.call
      const result = await mock.api.commands.execute('music:resume')
      expect(result.ok).toBe(false)
      expect(store.getSnapshot().isPlaying).toBe(false)
      expect(mock.api.backend.call).toHaveBeenCalledWith('playback.action', { type: 'resume' })
      expect(media.get(mock)!.player.play).not.toHaveBeenCalled()
    } finally { off(); disposeStore(mock.api, store) }
  })

  it('reports nothing left to play when resuming a finished last song with repeat off', async () => {
    const song = track('a', 'Music/a.mp4')
    const mock = createMockValleyApi({ tracks: [song], indexEntries: [asset(song.file)] })
    const store = createRuntimeStore(mock)
    const off = registerMusicCommands(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(1))
      store.playTrack(song)
      await store.flushPersistence()
      const player = media.get(mock)!
      player.observe({ status: 'ended', positionSeconds: 0.1, durationSeconds: 0.1 })
      vi.mocked(player.player.load).mockImplementationOnce(async descriptor => ({ ...player.getSnapshot()!, descriptor, state: { ...player.getSnapshot()!.state, status: 'ended', positionSeconds: 0.1, durationSeconds: 0.1 } }))
      expect(await mock.api.commands.execute('music:resume')).toMatchObject({ ok: true, value: { playing: false, resumed: false, track: { id: 'a' } } })
      expect(store.getSnapshot()).toMatchObject({ isPlaying: false, currentTime: 0.1, duration: 0.1 })
      expect(player.player.load).toHaveBeenCalledOnce()
    } finally { off(); disposeStore(mock.api, store) }
  })

  it('reports the end of the queue when skipping past the last song with repeat off', async () => {
    const song = track('a', 'Music/a.mp4')
    const mock = createMockValleyApi({ tracks: [song], indexEntries: [asset(song.file)] })
    const store = createRuntimeStore(mock)
    const off = registerMusicCommands(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(1))
      store.playTrack(song)
      await store.flushPersistence()
      const result = await mock.api.commands.execute('music:skip')
      expect(result).toMatchObject({ ok: true, value: { track: null } })
    } finally { off(); disposeStore(mock.api, store) }
  })

  it('exposes selected playlist actions to the command palette', async () => {
    const songs = ['a', 'b', 'c'].map((id) => track(id, `Music/${id}.mp4`))
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      playlists: [{ id: 'mix', name: 'Mix', songIds: ['b', 'c'] }],
      indexEntries: songs.map((song) => asset(song.file))
    })
    const store = createRuntimeStore(mock)
    const off = registerMusicCommands(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))
      const paletteIds = [
        'selected-playlist-play',
        'selected-playlist-shuffle',
        'selected-playlist-next',
        'selected-playlist-last'
      ]
      for (const id of paletteIds) {
        expect(mock.commands.find((command) => command.id === id)?.paletteSafe).not.toBe(false)
      }

      store.setFocusedPlaylist('mix')
      const next = await mock.api.commands.execute('music:selected-playlist-next')
      expect(next.ok).toBe(true)
      expect(store.getSnapshot().upNext.map((t) => t.id)).toEqual(['b', 'c'])

      const play = await mock.api.commands.execute('music:selected-playlist-play')
      expect(play.ok).toBe(true)
      expect(store.getSnapshot().currentTrack?.id).toBe('b')
      expect(store.getSnapshot().currentPlaylistId).toBe('mix')

      const last = await mock.api.commands.execute('music:selected-playlist-last')
      expect(last.ok).toBe(true)
      expect(store.getSnapshot().upNext.map((t) => t.id)).toEqual(['c', 'b', 'c'])

      const shuffle = await mock.api.commands.execute('music:selected-playlist-shuffle')
      expect(shuffle.ok).toBe(true)
      expect(store.getSnapshot().shuffle).toBe(true)
      expect(store.getSnapshot().currentPlaylistId).toBe('mix')
    } finally {
      off()
      disposeStore(mock.api, store)
    }
  })

  it('waits for each repeat change before requesting the next mode', async () => {
    const mock = createMockValleyApi()
    const store = createRuntimeStore(mock)
    const off = registerMusicCommands(mock.api)
    const release: (() => void)[] = []
    const call = mock.api.backend.call.bind(mock.api.backend)
    const cycle = store.cycleRepeat.bind(store)
    let cycles = 0
    vi.spyOn(store, 'cycleRepeat').mockImplementation(() => {
      if (++cycles > 3) throw new Error('Repeat command did not wait for the backend')
      cycle()
    })
    mock.api.backend.call = vi.fn(async (method, payload) => {
      if (method === 'playback.action' && (payload as { type?: string })?.type === 'repeat') await new Promise<void>(resolve => release.push(resolve))
      return call(method, payload)
    }) as typeof mock.api.backend.call
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      expect(mock.commands.find(command => command.id === 'repeat')?.sideEffect).toBe('execute')
      let settled = false
      const result = mock.api.commands.execute('music:repeat', { mode: 'one' }).then(value => { settled = true; return value })
      await vi.waitFor(() => expect(release).toHaveLength(1))
      expect(cycles).toBe(1)
      expect(settled).toBe(false)
      release[0]()
      await vi.waitFor(() => expect(release).toHaveLength(2))
      expect(cycles).toBe(2)
      expect(store.getSnapshot().repeatMode).toBe('all')
      expect(settled).toBe(false)
      release[1]()
      expect(await result).toMatchObject({ ok: true, value: { mode: 'one' } })
      expect(store.getSnapshot().repeatMode).toBe('one')
      expect(mock.api.settings.get().player).toMatchObject({ repeat: 'one' })
      expect(await mock.api.commands.execute('music:repeat', { mode: 'one' })).toMatchObject({ ok: true, value: { mode: 'one' } })
      expect(cycles).toBe(2)
    } finally {
      release.forEach(resolve => resolve())
      off()
      disposeStore(mock.api, store)
    }
  })

  it('does not repeat a mode change after losing its backend acknowledgement', async () => {
    const mock = createMockValleyApi()
    const store = createRuntimeStore(mock)
    const off = registerMusicCommands(mock.api)
    const call = mock.api.backend.call.bind(mock.api.backend)
    let cycles = 0
    mock.api.backend.call = vi.fn(async (method, payload) => {
      if (method === 'playback.action' && (payload as { type?: string })?.type === 'repeat') {
        cycles++
        await call(method, payload)
        throw new Error('Backend acknowledgement lost')
      }
      return call(method, payload)
    }) as typeof mock.api.backend.call
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const result = await mock.api.commands.execute('music:repeat', { mode: 'one' })
      expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('unknown') } })
      expect(cycles).toBe(1)
      expect(store.getSnapshot().repeatMode).toBe('all')
    } finally {
      off()
      disposeStore(mock.api, store)
    }
  })

  it('opens a media file by path, and refuses one the library does not know', async () => {
    const songs = ['a', 'b'].map((id) => track(id, `Music/${id}.mp4`))
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      indexEntries: songs.map((song) => asset(song.file))
    })
    const store = createRuntimeStore(mock)
    const off = registerMusicCommands(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(2))

      const opened = await mock.api.commands.execute('music:open-media', { path: 'Music/b.mp4' })
      expect(opened.ok).toBe(true)
      expect(store.getSnapshot().currentTrack?.id).toBe('b')
      expect(store.getSnapshot().pageView).toMatchObject({ reveal: 'b' })

      // A file outside the library is refused — that is what lets the host fall
      // back to the built-in media player instead of opening an empty Music tab.
      const missing = await mock.api.commands.execute('music:open-media', { path: 'Elsewhere/x.mp3' })
      expect(missing.ok).toBe(false)
      expect(store.getSnapshot().currentTrack?.id).toBe('b')
    } finally {
      off()
      disposeStore(mock.api, store)
    }
  })

  it('queues playlist actions by name through the command bus', async () => {
    const songs = ['a', 'b', 'c'].map((id) => track(id, `Music/${id}.mp4`))
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      playlists: [{ id: 'mix', name: 'Canopy Mix', songIds: ['b', 'c'] }],
      indexEntries: songs.map((song) => asset(song.file))
    })
    const store = createRuntimeStore(mock)
    const off = registerMusicCommands(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))
      const first = store.getSnapshot().tracks[0]
      expect(first).toBeDefined()
      store.playQueue([first!], 0, null)
      await store.flushPersistence()
      const next = await mock.api.commands.execute('music:playlist-next', { name: 'canopy' })
      expect(next.ok).toBe(true)
      expect(store.getSnapshot().upNext.map((t) => t.id)).toEqual(['b', 'c'])

      const last = await mock.api.commands.execute('music:playlist-last', { name: 'canopy' })
      expect(last.ok).toBe(true)
      expect(store.getSnapshot().upNext.map((t) => t.id)).toEqual(['b', 'c', 'b', 'c'])

      const shuffle = await mock.api.commands.execute('music:playlist-shuffle', { name: 'canopy' })
      expect(shuffle.ok).toBe(true)
      expect(store.getSnapshot().shuffle).toBe(true)
      expect(store.getSnapshot().currentPlaylistId).toBe('mix')
    } finally {
      off()
      disposeStore(mock.api, store)
    }
  })

  it('requires an explicit track or queue position when names or queued IDs are ambiguous', async () => {
    const songs = [
      { ...track('a', 'Music/a.mp4'), title: 'Shared title' },
      { ...track('b', 'Music/b.mp4'), title: 'Shared title' },
      track('c', 'Music/c.mp4')
    ]
    const mock = createMockValleyApi({ tracks: songs, indexEntries: songs.map((song) => asset(song.file)) })
    const store = createRuntimeStore(mock), off = registerMusicCommands(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(3))
      expect(await mock.api.commands.execute('music:play', { title: 'Shared title' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('a, b') } })
      expect(store.getSnapshot().currentTrack).toBeNull()
      expect(await mock.api.commands.execute('music:play', { title: 'Music/b.mp4', exact: true })).toMatchObject({ ok: true, value: { played: true, track: { id: 'b' }, alternatives: [] } })
      expect(await mock.api.commands.execute('music:play', { title: 'a' })).toMatchObject({ ok: true, value: { played: true, track: { id: 'a' } } })

      store.playQueue([songs[2], songs[0], songs[1], songs[0]], 0)

      await store.flushPersistence()
      expect(await mock.api.commands.execute('music:remove-from-queue', { title: 'Shared title' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('1 [a], 2 [b], 3 [a]') } })
      expect(await mock.api.commands.execute('music:remove-from-queue', { title: 'a' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('1 [a], 3 [a]') } })
      expect(store.getSnapshot().upNext.map((song) => song.id)).toEqual(['a', 'b', 'a'])
      expect(await mock.api.commands.execute('music:remove-from-queue', { title: 'b' })).toMatchObject({ ok: true, value: { track: { id: 'b' }, position: 2 } })
      const remove = mock.commands.find((command) => command.id === 'remove-from-queue')!
      const cliInput = remove.input!.fromCli!([], { index: '2' })
      expect(await mock.api.commands.execute('music:remove-from-queue', cliInput)).toMatchObject({ ok: true, value: { track: { id: 'a' }, position: 2 } })
      expect(await mock.api.commands.execute('music:remove-from-queue', { index: 0 })).toMatchObject({ ok: false })
      expect(store.getSnapshot().upNext.map((song) => song.id)).toEqual(['a'])
    } finally { off(); disposeStore(mock.api, store) }
  })

  it('revises only the affected music records and ignores playback time and unrelated edits', async () => {
    const songs = ['a', 'b', 'c'].map((id) => track(id, `Music/${id}.mp4`))
    const mock = createMockValleyApi({
      tracks: songs,
      playlists: [{ id: 'first', name: 'First', songIds: ['a', 'b'] }, { id: 'other', name: 'Other', songIds: ['c'] }],
      indexEntries: songs.map((song) => asset(song.file))
    })
    const store = createRuntimeStore(mock), off = registerMusicCommands(mock.api)
    const revision = async (id: string, input: unknown = undefined): Promise<string> => JSON.stringify(await mock.commands.find((command) => command.id === id)!.revision!(input))
    try {
      await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(3))
      store.playQueue(songs, 0)
      await store.flushPersistence()
      const favorite = await revision('favorite', { title: 'a', exact: false })
      const rename = await revision('rename-playlist', { name: 'first' })
      const clear = await revision('clear-playlist', { name: 'first' })
      const cover = await revision('set-cover', { name: 'first' })
      const remove = await revision('track-delete', { id: 'a' })
      const append = await revision('play-last', { title: 'b', exact: false })
      const playback = await revision('skip')
      store.seek(42)
      await store.flushPersistence()
      await store.renamePlaylist('other', 'Other renamed')
      await store.toggleFavorite('c')
      expect(await revision('favorite', { title: 'a', exact: false })).toBe(favorite)
      expect(await revision('rename-playlist', { name: 'first' })).toBe(rename)
      expect(await revision('clear-playlist', { name: 'first' })).toBe(clear)
      expect(await revision('track-delete', { id: 'a' })).toBe(remove)
      expect(await revision('skip')).toBe(playback)
      store.addToQueue(songs[2])
      await store.flushPersistence()
      expect(await revision('play-last', { title: 'b', exact: false })).toBe(append)
      await store.addToPlaylist('first', 'c')
      expect(await revision('clear-playlist', { name: 'first' })).not.toBe(clear)
      expect(await revision('rename-playlist', { name: 'first' })).toBe(rename)
      expect(await revision('set-cover', { name: 'first' })).toBe(cover)
      expect(await revision('track-delete', { id: 'a' })).not.toBe(remove)
      await store.toggleFavorite('a')
      expect(await revision('favorite', { title: 'a', exact: false })).not.toBe(favorite)
      await store.renamePlaylist('first', 'First renamed')
      expect(await revision('rename-playlist', { name: 'first' })).not.toBe(rename)
    } finally { off(); disposeStore(mock.api, store) }
  })

  it('previews persistent mutations without writing and classifies volume as an execution', async () => {
    const songs = ['a', 'b'].map((id) => track(id, `Music/${id}.mp4`))
    const mock = createMockValleyApi({ tracks: songs, playlists: [{ id: 'mix', name: 'Mix', songIds: ['a'] }], indexEntries: songs.map((song) => asset(song.file)) })
    const store = createRuntimeStore(mock), off = registerMusicCommands(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(2))
      const snapshot = store.getSnapshot(), datasets = structuredClone([...mock.datasets])
      const preview = (id: string, input: unknown): unknown => mock.commands.find((command) => command.id === id)!.preview!(input)
      expect(preview('play', { title: 'a', exact: false })).toMatchObject({ action: 'play', track: { id: 'a' } })
      expect(preview('favorite', { title: 'a', exact: false, on: true })).toMatchObject({ previous: false, favorite: true })
      expect(preview('track-delete', { id: 'a' })).toMatchObject({ track: { id: 'a' }, playlists: [{ id: 'mix' }] })
      expect(preview('clear-playlist', { name: 'mix' })).toMatchObject({ songIds: ['a'] })
      expect(preview('volume', { level: 37 })).toMatchObject({ volume: 37 })
      expect(store.getSnapshot()).toBe(snapshot)
      expect([...mock.datasets]).toEqual(datasets)
      expect(mock.commands.find((command) => command.id === 'volume')!.sideEffect).toBe('execute')
      expect(await mock.api.commands.execute('music:volume', { level: 37 })).toMatchObject({ ok: true, value: { volume: 37 } })
      expect(store.getSnapshot().volume).toBe(0.37)
    } finally { off(); disposeStore(mock.api, store) }
  })

  it('queues, reorders and clears single tracks through the new queue commands', async () => {
    const songs = ['a', 'b', 'c', 'd'].map((id) => track(id, `Music/${id}.mp4`))
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      indexEntries: songs.map((song) => asset(song.file))
    })
    const store = createRuntimeStore(mock)
    const off = registerMusicCommands(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(4))
      store.playQueue([store.getSnapshot().tracks[0]!], 0, null)
      await store.flushPersistence()
      // play-last appends; play-next jumps to the front of up-next.
      expect((await mock.api.commands.execute('music:play-last', { title: 'b' })).ok).toBe(true)
      expect((await mock.api.commands.execute('music:play-last', { title: 'c' })).ok).toBe(true)
      expect((await mock.api.commands.execute('music:play-next', { title: 'd' })).ok).toBe(true)
      expect(store.getSnapshot().upNext.map((t) => t.id)).toEqual(['d', 'b', 'c'])

      // remove by title, then by 1-based index.
      expect((await mock.api.commands.execute('music:remove-from-queue', { title: 'b' })).ok).toBe(true)
      expect(store.getSnapshot().upNext.map((t) => t.id)).toEqual(['d', 'c'])
      expect((await mock.api.commands.execute('music:remove-from-queue', { index: 1 })).ok).toBe(true)
      expect(store.getSnapshot().upNext.map((t) => t.id)).toEqual(['c'])

      const cleared = await mock.api.commands.execute('music:clear-queue')
      expect(cleared.ok).toBe(true)
      if (cleared.ok) expect((cleared.value as { removed: number }).removed).toBe(1)
      expect(store.getSnapshot().upNext).toHaveLength(0)
    } finally {
      off()
      disposeStore(mock.api, store)
    }
  })

  it('sets a playlist cover and toggles a track favorite with reverts', async () => {
    const songs = ['a', 'b'].map((id) => track(id, `Music/${id}.mp4`))
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      playlists: [{ id: 'mix', name: 'Mix', songIds: ['a'] }],
      indexEntries: songs.map((song) => asset(song.file))
    })
    const store = createRuntimeStore(mock)
    const off = registerMusicCommands(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(2))

      const cover = await mock.api.commands.execute('music:set-cover', { name: 'mix', cover: 'art.png' })
      expect(cover.ok).toBe(true)
      await vi.waitFor(() => expect(store.getSnapshot().playlists.find((p) => p.id === 'mix')?.cover).toBe('art.png'))

      // favorite explicitly on, then idempotent (no double-toggle), then off.
      expect((await mock.api.commands.execute('music:favorite', { title: 'a', on: true })).ok).toBe(true)
      await vi.waitFor(() => expect(store.getSnapshot().favorites.has('a')).toBe(true))
      expect((await mock.api.commands.execute('music:favorite', { title: 'a', on: true })).ok).toBe(true)
      expect(store.getSnapshot().favorites.has('a')).toBe(true)
      expect((await mock.api.commands.execute('music:favorite', { title: 'a' })).ok).toBe(true)
      await vi.waitFor(() => expect(store.getSnapshot().favorites.has('a')).toBe(false))
    } finally {
      off()
      disposeStore(mock.api, store)
    }
  })

  it('searches songs artists and playlists through music commands', async () => {
    const songs = [
      { ...track('a', 'Music/a.mp4'), title: 'Forest Echo', artist: 'Chanterelle Ensemble' },
      { ...track('b', 'Music/b.mp4'), title: 'Fungi Song', artist: 'Chanterelle Ensemble' },
      { ...track('c', 'Music/c.mp4'), title: 'Seasons', artist: 'Fern Chorus' }
    ]
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      playlists: [
        { id: 'focus', name: 'Canopy', songIds: ['a'] },
        { id: 'fungi', name: 'Fungi', songIds: ['b'] }
      ],
      indexEntries: songs.map((song) => asset(song.file))
    })
    const store = createRuntimeStore(mock)
    const off = registerMusicCommands(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(3))

      const search = await mock.api.commands.execute('music:search', { query: 'Chanterelle' })
      expect(search.ok).toBe(true)
      if (search.ok) {
        const value = search.value as { tracks: Track[]; artists: { artist: string; count: number }[]; playlists: Playlist[] }
        expect(value.tracks.map((t) => t.title)).toEqual(['Forest Echo', 'Fungi Song'])
        expect(value.artists).toEqual([{ artist: 'Chanterelle Ensemble', count: 2 }])
      }

      const artists = await mock.api.commands.execute('music:artists')
      expect(artists.ok).toBe(true)
      if (artists.ok) expect((artists.value as { artist: string }[]).map((a) => a.artist)).toEqual(['Chanterelle Ensemble', 'Fern Chorus'])

      const songsResult = await mock.api.commands.execute('music:songs', { search: 'season' })
      expect(songsResult.ok).toBe(true)
      if (songsResult.ok) expect((songsResult.value as Track[]).map((t) => t.title)).toEqual(['Seasons'])

      const playlists = await mock.api.commands.execute('music:playlists', { search: 'fungi' })
      expect(playlists.ok).toBe(true)
      if (playlists.ok) expect((playlists.value as Playlist[]).map((pl) => pl.name)).toEqual(['Fungi'])
    } finally {
      off()
      disposeStore(mock.api, store)
    }
  })

  it('mutates playlists through write commands with undo reverts', async () => {
    const songs = ['a', 'b', 'c'].map((id) => track(id, `Music/${id}.mp4`))
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      playlists: [{ id: 'mix', name: 'Mix', songIds: ['a', 'b'] }],
      indexEntries: songs.map((song) => asset(song.file))
    })
    const store = createRuntimeStore(mock)
    const off = registerMusicCommands(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))

      const create = await mock.api.commands.execute('music:create-playlist', { name: 'Canopy' })
      expect(create.ok).toBe(true)
      await vi.waitFor(() => expect(store.getSnapshot().playlists.some((pl) => pl.name === 'Canopy')).toBe(true))
      await mock.busUndo.at(-1)!.undo()
      await vi.waitFor(() => expect(store.getSnapshot().playlists.some((pl) => pl.name === 'Canopy')).toBe(false))

      const rename = await mock.api.commands.execute('music:rename-playlist', { name: 'Mix', newName: 'Canopy Mix' })
      expect(rename.ok).toBe(true)
      await vi.waitFor(() => expect(store.getSnapshot().playlists[0].name).toBe('Canopy Mix'))
      await mock.busUndo.at(-1)!.undo()
      await vi.waitFor(() => expect(store.getSnapshot().playlists[0].name).toBe('Mix'))

      const add = await mock.api.commands.execute('music:add-to-playlist', { playlist: 'Mix', query: 'c' })
      expect(add.ok).toBe(true)
      await vi.waitFor(() => expect(store.getSnapshot().playlists[0].songIds).toEqual(['a', 'b', 'c']))
      await mock.busUndo.at(-1)!.undo()
      await vi.waitFor(() => expect(store.getSnapshot().playlists[0].songIds).toEqual(['a', 'b']))

      const remove = await mock.api.commands.execute('music:remove-from-playlist', { playlist: 'Mix', query: 'a' })
      expect(remove.ok).toBe(true)
      await vi.waitFor(() => expect(store.getSnapshot().playlists[0].songIds).toEqual(['b']))
      await mock.busUndo.at(-1)!.undo()
      await vi.waitFor(() => expect(store.getSnapshot().playlists[0].songIds).toEqual(['a', 'b']))

      const clear = await mock.api.commands.execute('music:clear-playlist', { name: 'Mix' })
      expect(clear.ok).toBe(true)
      await vi.waitFor(() => expect(store.getSnapshot().playlists[0].songIds).toEqual([]))
      await mock.busUndo.at(-1)!.undo()
      await vi.waitFor(() => expect(store.getSnapshot().playlists[0].songIds).toEqual(['a', 'b']))

      const del = await mock.api.commands.execute('music:delete-playlist', { name: 'Mix' })
      expect(del.ok).toBe(true)
      await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(0))
      await mock.busUndo.at(-1)!.undo()
      await vi.waitFor(() => expect(store.getSnapshot().playlists[0].name).toBe('Mix'))
    } finally {
      off()
      disposeStore(mock.api, store)
    }
  })
})

describe('MusicStore page navigation', () => {
  let restoreAudio: () => void
  beforeEach(() => {
    restoreAudio = installFakeAudio()
  })
  afterEach(() => {
    restoreAudio()
  })

  function makeNavStore(): { store: MusicStore; mock: ReturnType<typeof createMockValleyApi> } {
    const songs = ['a', 'b'].map((id) => track(id, `Music/${id}.mp4`))
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      playlists: [{ id: 'mix', name: 'Mix', songIds: ['a'] }],
      indexEntries: songs.map((song) => asset(song.file))
    })
    return { store: new MusicStore(mock.api), mock }
  }

  it('showPlaylist opens the Music tab and shows the playlist detail', async () => {
    const { store, mock } = makeNavStore()
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))
    const before = store.getSnapshot().pageViewNonce

    store.showPlaylist('mix')
    expect(store.getSnapshot().pageView).toEqual({ mode: 'playlist', id: 'mix' })
    expect(store.getSnapshot().pageViewNonce).toBe(before + 1)
    expect(mock.api.workspace.openMainTab).toHaveBeenCalled()
    store.dispose()
  })

  it('revealSong routes into the playlist that contains the song; re-revealing bumps the nonce', async () => {
    const { store, mock } = makeNavStore()
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(2))

    // 'a' is in playlist 'mix' → reveal it there, carrying the song id to flash.
    store.revealSong('a')
    expect(store.getSnapshot().pageView).toEqual({ mode: 'playlist', id: 'mix', reveal: 'a' })
    const once = store.getSnapshot().pageViewNonce
    expect(mock.api.workspace.openMainTab).toHaveBeenCalledTimes(1)

    // Same target again still notifies (nonce++) so the page re-runs the scroll.
    store.revealSong('a')
    expect(store.getSnapshot().pageViewNonce).toBe(once + 1)
    expect(mock.api.workspace.openMainTab).toHaveBeenCalledTimes(2)
    store.dispose()
  })

  it('revealSong routes to the artist page when the song is in no playlist', async () => {
    const { store } = makeNavStore()
    await vi.waitFor(() => expect(store.getSnapshot().artists.length).toBeGreaterThan(0))
    const artist = store.getSnapshot().artists[0]

    // 'b' is in no playlist but is credited to artist 'a' → reveal on the artist page.
    store.revealSong('b')
    expect(store.getSnapshot().pageView).toEqual({ mode: 'artist', id: artist.id, reveal: 'b' })
    store.dispose()
  })

  it('revealSong falls back to the all-songs list when there is no playlist or artist', async () => {
    const songs = [{ id: 'x', title: 'X', artist: '', file: 'Music/x.mp4' }] as Track[]
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      indexEntries: songs.map((s) => asset(s.file))
    })
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(1))
      store.revealSong('x')
      expect(store.getSnapshot().pageView).toEqual({ mode: 'song', id: 'x' })
    } finally {
      store.dispose()
    }
  })

  it('showHome returns to the home view without opening a tab', async () => {
    const { store, mock } = makeNavStore()
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))
    store.showPlaylist('mix')
    ;(mock.api.workspace.openMainTab as ReturnType<typeof vi.fn>).mockClear()

    store.showHome()
    expect(store.getSnapshot().pageView).toEqual({ mode: 'home' })
    expect(mock.api.workspace.openMainTab).not.toHaveBeenCalled()
    store.dispose()
  })

  it('walks page destinations through the shared main-page navigation controller', async () => {
    const { store } = makeNavStore()
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))

    store.showPlaylist('mix')
    expect(store.getSnapshot().canGoBack).toBe(true)
    store.goPageBack()
    expect(store.getSnapshot().pageView).toEqual({ mode: 'home' })
    expect(store.getSnapshot().canGoForward).toBe(true)
    store.goPageForward()
    expect(store.getSnapshot().pageView).toEqual({ mode: 'playlist', id: 'mix' })
    store.dispose()
  })

  it('round-trips linked page, reveal target, and search without playback state', async () => {
    const { store } = makeNavStore()
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))
    store.revealSong('a')
    store.setPageSearch('canopy')

    const state = store.buildLinkState()
    expect(state).toEqual({
      v: 1,
      view: { mode: 'playlist', id: 'mix', reveal: 'a' },
      searchQuery: 'canopy'
    })
    expect(state).not.toHaveProperty('currentTime')

    store.showHome()
    store.setPageSearch('')
    expect(store.applyLinkState(state)).toBe(true)
    expect(store.getSnapshot().pageView).toEqual({ mode: 'playlist', id: 'mix', reveal: 'a' })
    expect(store.getSnapshot().pageSearch).toBe('canopy')
    expect(store.applyLinkState({ ...state, v: 2 })).toBe(false)
    store.dispose()
  })

  it('restores all three workspace view surfaces while playlist, queue and playback stay live', async () => {
    const { store } = makeNavStore()
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))

    store.showPlaylist('mix')
    store.setPageSearch('canopy')
    store.setLeftPanelSearch('forest')
    store.setLeftPanelSection('songs', true)
    store.setLeftPanelSection('playlists', false)
    store.setRightQueueOpen(false)
    store.setRightHistoryOpen(true)
    store.setRightPanelScrollTop(184)
    const saved = {
      main: store.captureMainWorkspaceView(),
      left: store.captureLeftWorkspaceView(),
      right: store.captureRightWorkspaceView()
    }
    const encoded = JSON.stringify(saved)
    for (const liveField of ['songIds', 'currentTrack', 'currentTime', 'upNext']) {
      expect(encoded).not.toContain(liveField)
    }

    const tracks = store.getSnapshot().tracks
    store.playQueue(tracks, 0, 'mix')
    await store.flushPersistence()
    store.seek(37)
    await store.flushPersistence()
    await store.addToPlaylist('mix', 'b')
    await store.toggleFavorite('b')

    store.showHome()
    store.setPageSearch('')
    store.setLeftPanelSearch('')
    store.setLeftPanelSection('songs', false)
    store.setLeftPanelSection('playlists', true)
    store.setRightQueueOpen(true)
    store.setRightHistoryOpen(false)
    store.setRightPanelScrollTop(0)

    store.restoreMainWorkspaceView(saved.main)
    store.restoreLeftWorkspaceView(saved.left)
    store.restoreRightWorkspaceView(saved.right)
    const restored = store.getSnapshot()
    expect(restored.pageView).toEqual({ mode: 'playlist', id: 'mix' })
    expect(restored.pageSearch).toBe('canopy')
    expect(restored.canGoBack).toBe(true)
    expect(restored.leftPanelSearch).toBe('forest')
    expect(restored.leftPanelSections).toEqual({ songs: true, favorites: false, playlists: false, artists: true })
    expect(restored.rightQueueOpen).toBe(false)
    expect(restored.rightHistoryOpen).toBe(true)
    expect(restored.rightPanelScrollTop).toBe(184)

    expect(restored.playlists.find((playlist) => playlist.id === 'mix')?.songIds).toEqual(['a', 'b'])
    expect(restored.currentTrack?.id).toBe('a')
    expect(restored.upNext.map((item) => item.id)).toEqual(['b'])
    expect(restored.currentTime).toBe(37)
    expect(restored.favorites.has('b')).toBe(true)
    store.dispose()
  })

  it('registers three versioned workspace view-state providers', async () => {
    const songs = ['a'].map((id) => track(id, `Music/${id}.mp4`))
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      indexEntries: songs.map((song) => asset(song.file))
    })
    const dispose = register(mock.api)
    try {
      await vi.waitFor(() => expect(getStore()?.getSnapshot().tracks).toHaveLength(1))
      expect(mock.api.interop.extensions.providers(WORKSPACE_VIEW_STATE_V1).map(({ extension }) => [
        extension.id,
        extension.surface
      ])).toEqual([
        ['music.main', 'main_workspace'],
        ['music.left', 'left_sidebar'],
        ['music.right', 'right_sidebar']
      ])
    } finally {
      dispose()
    }
  })

  it('ignores navigation to unknown playlists and songs', async () => {
    const { store, mock } = makeNavStore()
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))

    store.showPlaylist('does-not-exist')
    store.revealSong('nope')
    expect(store.getSnapshot().pageView).toEqual({ mode: 'home' })
    expect(mock.api.workspace.openMainTab).not.toHaveBeenCalled()
    store.dispose()
  })

  it('resets the shown playlist to home when it disappears from the library', async () => {
    const { store } = makeNavStore()
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(1))
    store.showPlaylist('mix')
    expect(store.getSnapshot().pageView).toEqual({ mode: 'playlist', id: 'mix' })

    await store.deletePlaylist('mix')
    await vi.waitFor(() => expect(store.getSnapshot().playlists).toHaveLength(0))
    expect(store.getSnapshot().pageView).toEqual({ mode: 'home' })
    store.dispose()
  })
})

describe('Music panel navigation and file actions', () => {
  let restoreAudio: () => void

  beforeEach(() => {
    restoreAudio = installFakeAudio()
  })

  afterEach(() => {
    cleanup()
    restoreAudio()
  })

  async function renderPanel(): Promise<{
    mock: ReturnType<typeof createMockValleyApi>
    dispose: () => void
  }> {
    const song = { ...track('canopy', 'Music/canopy.mp3'), title: 'Canopy Song', artist: 'Forest Duo' }
    const mock = createMockValleyApi({
      realm: { path: '/realm', name: 'realm', displayName: 'Realm' },
      settings: { musicPath: 'Music' },
      tracks: [song],
      playlists: [{ id: 'forest', name: 'Forest Mix', songIds: [song.id] }],
      indexEntries: [asset(song.file)]
    })
    const dispose = register(mock.api)
    const calls = (mock.api.registerView as unknown as { mock: { calls: [string, React.ComponentType][] } }).mock.calls
    const PanelView = calls.find(([key]) => key === 'music.panel')?.[1]
    expect(PanelView).toBeDefined()
    render(React.createElement(PanelView!))
    await screen.findByText('Forest Mix')
    return { mock, dispose }
  }

  it('uses the shared search frame while filtering, clearing, and pressing Escape', async () => {
    const { dispose } = await renderPanel()
    try {
      const input = screen.getByPlaceholderText('Search songs & playlists')
      const frame = input.parentElement!
      expect(frame).toHaveClass('search-field')
      expect(input).toHaveClass('search-field-input')
      expect(frame.querySelector('.search-field-icon')).not.toBeNull()
      expect(within(frame).queryByRole('button')).toBeNull()
      fireEvent.focus(input)
      fireEvent.change(input, { target: { value: 'Canopy Song' } })
      expect(await screen.findByText('Canopy Song')).toBeTruthy()
      const clear = within(frame).getByRole('button', { name: 'Clear search' })
      expect(clear).toHaveClass('search-field-action')
      expect(input.parentElement).toBe(frame)
      fireEvent.click(clear)
      expect(input).toHaveValue('')
      expect(screen.getByText('Forest Mix')).toBeTruthy()
      fireEvent.change(input, { target: { value: 'Canopy Song' } })
      fireEvent.keyDown(input, { key: 'Escape' })
      expect(input).toHaveValue('')
      expect(within(frame).queryByRole('button')).toBeNull()
    } finally {
      dispose()
    }
  })

  it('opens the Music page from the header and row bodies, while covers only play', async () => {
    const { mock, dispose } = await renderPanel()
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Open page' }))
      expect(mock.api.workspace.openMainTab).toHaveBeenCalledTimes(1)

      fireEvent.change(screen.getByPlaceholderText('Search songs & playlists'), { target: { value: 'Canopy Song' } })
      const songRow = (await screen.findByText('Canopy Song')).closest('.music-row')
      expect(songRow).not.toBeNull()
      fireEvent.click(songRow!)
      expect(mock.api.workspace.openMainTab).toHaveBeenCalledTimes(2)
      fireEvent.click(within(songRow as HTMLElement).getByRole('button', { name: 'Play' }))
      expect(mock.api.workspace.openMainTab).toHaveBeenCalledTimes(2)

      fireEvent.change(screen.getByPlaceholderText('Search songs & playlists'), { target: { value: '' } })
      const playlistRow = screen.getByText('Forest Mix').closest('.music-row')
      expect(playlistRow).not.toBeNull()
      fireEvent.click(within(playlistRow as HTMLElement).getByRole('button', { name: 'Play playlist' }))
      expect(mock.api.workspace.openMainTab).toHaveBeenCalledTimes(2)
      const artistSection = document.querySelector('[data-music-section="artists"]') as HTMLElement
      expect(artistSection.nextElementSibling).toBeNull()
      expect(artistSection.previousElementSibling?.getAttribute('data-music-section')).toBe('playlists')
      expect(artistSection.querySelector('.music-row-play.artist')).not.toBeNull()
    } finally {
      dispose()
    }
  })

  it('opens the core file viewer and offers both OS and Valley location reveals', async () => {
    const { mock, dispose } = await renderPanel()
    try {
      fireEvent.change(screen.getByPlaceholderText('Search songs & playlists'), { target: { value: 'Canopy Song' } })
      const songRow = (await screen.findByText('Canopy Song')).closest('.music-row')
      fireEvent.contextMenu(songRow!)
      await waitFor(() => expect(mock.menus).toHaveLength(1))

      const select = (label: string): void => {
        const item = mock.menus[0].find((candidate) => 'label' in candidate && candidate.label === label)
        expect(item).toBeDefined()
        if (item && 'onSelect' in item) item.onSelect?.({ newTab: false })
      }

      select('Open file in Valley')
      select('Reveal in Finder')
      select('Show in Files')

      expect(mock.api.workspace.openFile).toHaveBeenCalledWith(
        'Music/canopy.mp3'
      )
      expect(mock.osFileActions).toContainEqual({ action: 'reveal', relPath: 'Music/canopy.mp3' })
      expect(mock.api.workspace.revealInFiles).toHaveBeenCalledWith('Music/canopy.mp3')
    } finally {
      dispose()
    }
  })

  it('creates a persistent playlist from the right-clicked song', async () => {
    const { mock, dispose } = await renderPanel()
    try {
      fireEvent.change(screen.getByPlaceholderText('Search songs & playlists'), { target: { value: 'Canopy Song' } })
      const songRow = (await screen.findByText('Canopy Song')).closest('.music-row')
      fireEvent.contextMenu(songRow!)
      await waitFor(() => expect(mock.menus).toHaveLength(1))

      const addMenu = mock.menus[0].find((item) => item.label === 'Add to playlist')
      const create = addMenu?.submenu?.find((item) => item.label === 'New playlist from this song')
      expect(create).toBeDefined()
      await act(async () => {
        await create?.onSelect?.({ newTab: false })
      })

      await waitFor(() => {
        expect(playlistsOf(mock)).toContainEqual({
          id: 'canopy-song',
          name: 'Canopy Song',
          songIds: ['canopy']
        })
      })
    } finally {
      dispose()
    }
  })

  it('offers the playlist actions on a right-clicked artist row', async () => {
    const { mock, dispose } = await renderPanel()
    try {
      const store = getStore()!
      const queue = vi.spyOn(store, 'addTracksToQueue').mockImplementation(() => {})
      const play = vi.spyOn(store, 'playQueue').mockImplementation(() => {})
      const shuffle = vi.spyOn(store, 'playShuffledQueue').mockImplementation(() => {})
      fireEvent.contextMenu(document.querySelector('[data-music-section="artists"] .music-row')!)
      await waitFor(() => expect(mock.menus).toHaveLength(1))
      const items = mock.menus[0]
      expect(items.map((item) => item.label)).toEqual(['Play', 'Shuffle', 'Play Next', 'Play Last'])
      for (const item of items) item.onSelect?.({ newTab: false })
      const ids = (tracks: Track[]): string[] => tracks.map((entry) => entry.id)
      expect(ids(play.mock.calls[0][0])).toEqual(['canopy'])
      expect(play.mock.calls[0][2]).toBeNull()
      expect(ids(shuffle.mock.calls[0][0])).toEqual(['canopy'])
      expect(queue.mock.calls.map(([tracks, where]) => [ids(tracks), where])).toEqual([[['canopy'], 'next'], [['canopy'], 'end']])
    } finally {
      vi.restoreAllMocks()
      dispose()
    }
  })
})

describe('artist helpers', () => {
  it('splits an artist string on delimiters, dedupes, and honors an explicit array', () => {
    expect(trackArtists({ artist: 'A, B & C' })).toEqual(['A', 'B', 'C'])
    expect(trackArtists({ artist: 'Solo feat. Guest' })).toEqual(['Solo', 'Guest'])
    expect(trackArtists({ artist: 'A x B' })).toEqual(['A', 'B'])
    expect(trackArtists({ artist: 'A, a, A' })).toEqual(['A']) // case-insensitive dedupe
    // collab letters inside a name must not be treated as separators
    expect(trackArtists({ artist: 'Charli XCX' })).toEqual(['Charli XCX'])
    expect(trackArtists({ artist: 'Maxwell' })).toEqual(['Maxwell'])
    // explicit list wins over splitting the string
    expect(trackArtists({ artist: 'ignored', artists: ['One', 'Two'] })).toEqual(['One', 'Two'])
    expect(trackArtists({ artist: '' })).toEqual([])
  })

  it('normalizes names to a stable match key', () => {
    expect(normalizeArtistName('  Chanterelle   Ensemble ')).toBe('chanterelle ensemble')
  })

  it('upserts one entity per unique name, idempotently', () => {
    const tracks = [
      { id: '1', title: 'x', artist: 'A & B', file: 'a' },
      { id: '2', title: 'y', artist: 'a', file: 'b' } // 'a' == 'A' after normalize
    ] as Track[]
    let n = 0
    const first = upsertArtists([], tracks, () => `id${n++}`)
    expect(first.added.map((a) => a.name)).toEqual(['A', 'B'])
    expect(first.next).toHaveLength(2)
    const again = upsertArtists(first.next, tracks, () => 'dupe')
    expect(again.added).toHaveLength(0)
    expect(again.next).toBe(first.next) // unchanged reference when nothing added
  })

  it('resolves by id, normalized name and alias', () => {
    const reg: Artist[] = [{ id: 'x', name: 'Chanterelle', aliases: ['MB'] }]
    expect(resolveArtist(reg, 'x')?.id).toBe('x')
    expect(resolveArtist(reg, 'chanterelle')?.id).toBe('x')
    expect(resolveArtist(reg, 'mb')?.id).toBe('x')
    expect(resolveArtist(reg, 'unknown')).toBeNull()
  })

  it('finds an artist’s songs by name or alias', () => {
    const tracks = [
      { id: '1', title: 'x', artist: 'Chanterelle & Moss', file: 'a' },
      { id: '2', title: 'y', artist: 'Other', file: 'b' }
    ] as Track[]
    expect(tracksForArtist(tracks, { name: 'Chanterelle' }).map((t) => t.id)).toEqual(['1'])
    expect(tracksForArtist(tracks, { name: 'Moss' }).map((t) => t.id)).toEqual(['1'])
    expect(tracksForArtist(tracks, { name: 'X', aliases: ['Other'] }).map((t) => t.id)).toEqual(['2'])
  })
})

describe('MusicStore artist pages', () => {
  let restoreAudio: () => void
  beforeEach(() => {
    restoreAudio = installFakeAudio()
  })
  afterEach(() => {
    restoreAudio()
  })

  it('registers an entity per artist name (splitting multi-artist songs) and lists their songs', async () => {
    const songs = [
      { id: 's1', title: 'Orbiter', artist: 'Chanterelle Ensemble & Moss Ensemble', file: 'Music/s1.mp4' },
      { id: 's2', title: 'Solo', artist: 'Chanterelle Ensemble', file: 'Music/s2.mp4' }
    ] as Track[]
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      indexEntries: songs.map((s) => asset(s.file))
    })
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() =>
        expect(store.getSnapshot().artists.map((a) => a.name).sort()).toEqual([
          'Chanterelle Ensemble',
          'Moss Ensemble'
        ])
      )
      expect(artistsOf(mock)).toHaveLength(2)
      expect(artistsOf(mock).map(artist => ({ ...artist })).sort((a, b) => a.name.localeCompare(b.name))).toEqual(
        ['Chanterelle Ensemble', 'Moss Ensemble'].map(name => ({ id: store.getSnapshot().artists.find(artist => artist.name === name)!.id, name, image: null, bio: null, aliases: [] })))
      const chanterelle = store.getSnapshot().artists.find((a) => a.name === 'Chanterelle Ensemble')!
      expect(store.artistSummary(chanterelle.id)?.tracks.map((t) => t.id).sort()).toEqual(['s1', 's2'])
    } finally {
      store.dispose()
    }
  })

  it('showArtist opens the tab, sets the artist view and persists nav state', async () => {
    const songs = [{ id: 's1', title: 'Orbiter', artist: 'Chanterelle', file: 'Music/s1.mp4' }] as Track[]
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      indexEntries: songs.map((s) => asset(s.file))
    })
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().artists).toHaveLength(1))
      const artist = store.getSnapshot().artists[0]
      const before = store.getSnapshot().pageViewNonce

      store.showArtist(artist.name)
      expect(store.getSnapshot().pageView).toEqual({ mode: 'artist', id: artist.id })
      expect(store.getSnapshot().pageViewNonce).toBe(before + 1)
      expect(mock.api.workspace.openMainTab).toHaveBeenCalled()
      await vi.waitFor(() =>
        expect(mock.api.settings.get().navigationState).toMatchObject({ mode: 'artist', id: artist.id })
      )

      store.showArtist('Nobody Here') // no song credits this — ignored
      expect(store.getSnapshot().pageView).toEqual({ mode: 'artist', id: artist.id })
    } finally {
      store.dispose()
    }
  })

  it('restores the persisted page view on load without opening a tab', async () => {
    const songs = ['a', 'b'].map((id) => track(id, `Music/${id}.mp4`))
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      playlists: [{ id: 'mix', name: 'Mix', songIds: ['a'] }],
      navigationState: { mode: 'playlist', id: 'mix', reveal: 'a', searchQuery: 'needle' },
      indexEntries: songs.map((s) => asset(s.file))
    })
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().pageView).toEqual({ mode: 'playlist', id: 'mix', reveal: 'a' }))
      expect(store.getSnapshot().pageSearch).toBe('needle')
      expect(mock.api.workspace.openMainTab).not.toHaveBeenCalled()
    } finally {
      store.dispose()
    }
  })

  it('a rename keeps songs resolving via alias and a merge folds one artist into another', async () => {
    const songs = [
      { id: 's1', title: 'One', artist: 'Chanterelle', file: 'Music/s1.mp4' },
      { id: 's2', title: 'Two', artist: 'MB', file: 'Music/s2.mp4' }
    ] as Track[]
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      indexEntries: songs.map((s) => asset(s.file))
    })
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().artists).toHaveLength(2))
      const chanterelle = store.getSnapshot().artists.find((a) => a.name === 'Chanterelle')!
      const mb = store.getSnapshot().artists.find((a) => a.name === 'MB')!

      await store.renameArtist(chanterelle.id, 'Chanterelle Ensemble')
      // s1 still credits the string "Chanterelle" — the alias keeps it resolving.
      expect(store.artistSummary(chanterelle.id)?.tracks.map((t) => t.id)).toEqual(['s1'])

      await store.mergeArtists(mb.id, chanterelle.id)
      expect(store.getSnapshot().artists.some((a) => a.id === mb.id)).toBe(false)
      expect(store.artistSummary(chanterelle.id)?.tracks.map((t) => t.id).sort()).toEqual(['s1', 's2'])
    } finally {
      store.dispose()
    }
  })

  it('keeps artist merges atomic on save failure and refuses stale undo', async () => {
    const songs = [{ ...track('a', 'Music/a.mp4'), artist: 'Forest' }, { ...track('b', 'Music/b.mp4'), artist: 'Meadow' }]
    const mock = createMockValleyApi({ tracks: songs, indexEntries: songs.map((song) => asset(song.file)) })
    const store = new MusicStore(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().artists).toHaveLength(2))
      const [source, target] = store.getSnapshot().artists
      const transaction = vi.spyOn(mock.api.data, 'transaction')
      transaction.mockRejectedValueOnce(new Error('Disk full'))
      await expect(store.mergeArtists(source.id, target.id)).rejects.toThrow('Disk full')
      expect(store.getSnapshot().artists).toHaveLength(2)
      expect(mock.datasets.get('music.artists')).toHaveLength(2)
      await store.mergeArtists(source.id, target.id)
      const action = mock.undoActions.at(-1)!
      await action.undo()
      expect(store.getSnapshot().artists).toHaveLength(2)
      await action.redo!()
      expect(store.getSnapshot().artists).toHaveLength(1)
      await store.updateArtistProperties(target.id, { bio: 'A newer edit' })
      await expect(action.undo()).rejects.toThrow('Artist details changed')
    } finally { store.dispose() }
  })

  it('opens artist, playlist and song-artist pages through the command bus', async () => {
    const songs = [
      { id: 's1', title: 'Orbiter', artist: 'Chanterelle Ensemble & Moss Ensemble', file: 'Music/s1.mp4' }
    ] as Track[]
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music' },
      tracks: songs,
      playlists: [{ id: 'mix', name: 'Mix', songIds: ['s1'] }],
      indexEntries: songs.map((s) => asset(s.file))
    })
    const store = createRuntimeStore(mock)
    const off = registerMusicCommands(mock.api)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().artists).toHaveLength(2))

      const pl = await mock.api.commands.execute('music:open-playlist', { name: 'mix' })
      expect(pl.ok).toBe(true)
      expect(store.getSnapshot().pageView).toEqual({ mode: 'playlist', id: 'mix' })

      const ar = await mock.api.commands.execute('music:open-artist', { name: 'Moss Ensemble' })
      expect(ar.ok).toBe(true)
      if (ar.ok) expect(ar.value).toMatchObject({ artist: 'Moss Ensemble', count: 1 })
      expect(store.getSnapshot().pageView.mode).toBe('artist')

      const sa = await mock.api.commands.execute('music:open-song-artist', { title: 'Orbiter' })
      expect(sa.ok).toBe(true)
      if (sa.ok) expect(sa.value).toMatchObject({ artist: 'Chanterelle Ensemble' })
      expect(store.getSnapshot().pageView.mode).toBe('artist')

      const miss = await mock.api.commands.execute('music:open-artist', { name: 'Nobody' })
      expect(miss.ok).toBe(false)
    } finally {
      off()
      disposeStore(mock.api, store)
    }
  })
})

describe('playback credits', () => {
  it('keeps explicit artist names and separates title feature credits without splitting band names', () => {
    expect(trackCredits({ artist: 'Earth, Wind & Fire', artists: ['Earth, Wind & Fire'], title: 'Song (feat. Guest & Second Guest)' })).toEqual({
      artists: ['Earth, Wind & Fire'], feat: ['Guest', 'Second Guest']
    })
    expect(trackCredits({ artist: 'Lead feat. Guest', artists: ['Lead', 'Guest'], title: 'Song (ft. guest)' })).toEqual({ artists: ['Lead'], feat: ['Guest'] })
  })
})


describe('Music song editing and presentation', () => {
  let restoreAudio: () => void
  beforeEach(() => { restoreAudio = installFakeAudio() })
  afterEach(() => { cleanup(); restoreAudio(); vi.restoreAllMocks() })

  async function setup() {
    const song = { ...track('canopy', 'Music/canopy.mp4'), artist: 'Forest Duo', duration: 120, favorite: true }
    const mock = createMockValleyApi({ tracks: [song], playlists: [{ id: 'forest', name: 'Forest Mix', songIds: [song.id] }], indexEntries: [asset(song.file), asset('Images/fern.png')] })
    const dispose = register(mock.api)
    const store = getStore()!
    await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
    await store.syncLibrary()
    return { song, mock, store, dispose }
  }

  it('saves metadata without losing queue, favorites or playlist membership, and rejects stale drafts', async () => {
    const { song, mock, store, dispose } = await setup()
    try {
      store.playTrack(song)
      await store.flushPersistence()
      const values = { title: 'Canopy Revised', artist: 'Fern Ensemble', album: 'Forest', details: { feat: 'Moss Choir', songwriter: 'Canopy', author: 'Fern', composer: 'Moss', genre: 'Ambient', year: '2026', lyrics: 'Leaves', cover: 'Images/fern.png' } }
      await store.updateTrack(song.id, values, song)
      expect(tracksOf(mock)[0]).toMatchObject({ ...values, favorite: true, file: song.file, details: { ...values.details, edited: true } })
      expect(store.getSnapshot().currentTrack?.title).toBe(values.title)
      expect(store.getSnapshot().isPlaying).toBe(true)
      expect(playlistsOf(mock)[0].songIds).toEqual([song.id])
      expect(store.getSnapshot().artists.map(artist => artist.name)).toContain('Moss Choir')
      expect(store.getCoverUrl(song.id)).toContain('fern.png')
      await store.refresh()
      expect(store.getSnapshot().tracks[0].title).toBe(values.title)
      await expect(store.updateTrack(song.id, { ...values, title: 'Stale' }, song)).rejects.toThrow()
      await expect(store.updateTrack(song.id, { ...values, title: ' ' })).rejects.toThrow()
      expect(tracksOf(mock)[0].title).toBe(values.title)
    } finally { await dispose() }
  })

  it('updates a song row on its own like, play and pause and leaves the other rows unchanged', async () => {
    const song = { ...track('canopy', 'Music/canopy.mp4'), title: 'Canopy', artist: 'Forest Duo', duration: 120 }
    const other = { ...track('moss', 'Music/moss.mp4'), title: 'Moss', artist: 'Moss Ensemble', duration: 90 }
    const mock = createMockValleyApi({ tracks: [song, other], indexEntries: [asset(song.file), asset(other.file)] })
    const dispose = register(mock.api)
    const store = getStore()!
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const view = render(React.createElement(Page, { navigation: { setController: vi.fn() } }))
      const row = (id: string) => view.container.querySelector<HTMLElement>(`.music-song-list .music-row[data-track-id="${id}"]`)!
      await vi.waitFor(() => expect(row('moss')).toBeTruthy())
      const mossTitle = row('moss').querySelector('.music-row-title')
      await act(async () => { await store.toggleFavorite('canopy') })
      await vi.waitFor(() => expect(row('canopy').querySelector('.music-row-fav')).toHaveClass('on'))
      expect(row('moss').querySelector('.music-row-fav')).not.toHaveClass('on')
      await act(async () => { store.playTrack(store.getSnapshot().tracks.find(item => item.id === 'canopy')!); await store.flushPersistence() })
      await vi.waitFor(() => expect(row('canopy')).toHaveClass('active'))
      expect(row('canopy').querySelector('.music-row-wave')).not.toHaveClass('paused')
      expect(row('canopy').querySelector('.music-row-play')).toHaveAttribute('aria-label', uiText('auto.781961bc81c2'))
      await act(async () => { store.pause(); await store.flushPersistence() })
      await vi.waitFor(() => expect(row('canopy').querySelector('.music-row-wave')).toHaveClass('paused'))
      expect(row('canopy').querySelector('.music-row-play')).toHaveAttribute('aria-label', uiText('auto.5d12bd53552c'))
      expect(row('moss')).not.toHaveClass('active')
      expect(row('moss').querySelector('.music-row-title')).toBe(mossTitle)
      expect(row('moss').querySelector('.music-row-play')).toHaveAttribute('aria-label', uiText('auto.5d12bd53552c'))
    } finally { cleanup(); await dispose() }
  })

  it('mounts Edit song within the originating view and cancels without changing the library', async () => {
    const { song, mock, store, dispose } = await setup()
    try {
      const openMenu = vi.spyOn(mock.api.ui, 'openMenu').mockResolvedValue(null)
      store.showPlaylist('forest')
      render(React.createElement(Page, { navigation: { setController: vi.fn() } }))
      fireEvent.contextMenu(screen.getByText(song.title, { selector: '.music-row-title' }))
      const items = openMenu.mock.calls.at(-1)![0]
      const edit = items.find(item => item.label === 'Edit song')!
      await act(async () => { await edit.onSelect?.({ newTab: false }) })
      expect(screen.getByLabelText('Songwriter')).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Cancelled edit' } })
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(screen.queryByLabelText('Songwriter')).toBeNull()
      expect(store.getSnapshot().tracks[0].title).toBe(song.title)
    } finally { await dispose() }
  })

  it('keeps the editor open on save failure and commits only on Save', async () => {
    const { song, store, dispose } = await setup()
    const close = vi.fn()
    try {
      render(React.createElement(SongEditor, { track: song, store, onClose: close }))
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Canopy Revised' } })
      fireEvent.change(screen.getByLabelText('Featured artists'), { target: { value: 'Moss Choir' } })
      expect(store.getSnapshot().tracks[0].title).toBe(song.title)
      const save = vi.spyOn(store, 'updateTrack').mockRejectedValueOnce(new Error('Write failed'))
      fireEvent.click(screen.getByText('Save', { selector: 'button' }))
      await screen.findByText('Write failed')
      expect(close).not.toHaveBeenCalled()
      save.mockRestore()
      fireEvent.click(screen.getByText('Save', { selector: 'button' }))
      await waitFor(() => expect(close).toHaveBeenCalledOnce())
      expect(store.getSnapshot().tracks[0]).toMatchObject({ title: 'Canopy Revised', details: { feat: 'Moss Choir' } })
    } finally { await dispose() }
  })

  it('exposes footer library details and opens the player from now playing', async () => {
    const { song, mock, store, dispose } = await setup()
    try {
      const view = render(React.createElement(NowPlaying))
      expect(view.container).toBeEmptyDOMElement()
      await act(async () => { store.playTrack(song); await store.flushPersistence() })
      const details = mock.api.interop.extensions.providers(WORKSPACE_DETAILS_V1)[0].extension
      expect(details.getSnapshot({ selectedItemIds: [] }).items).toMatchObject({ songs: { text: '1 song' }, playlists: { text: '1 playlist' }, duration: { text: '2:00' } })
      fireEvent.click(screen.getByLabelText('Open Music player'))
      expect(mock.api.workspace.revealOwnPanel).toHaveBeenCalledWith('right_sidebar')
    } finally { await dispose() }
  })

  it('centres the page icon and title in the header, truncating it before the navigation controls', () => {
    const dispose = injectStyles()
    try {
      const css = document.getElementById('notes-music-styles')!.textContent!
      expect(css).toContain('.music-page-title { position:absolute; left:50%; transform:translateX(-50%);')
      expect(css).toContain('max-width:max(0px, calc(100% - 2 * (var(--plugin-navigation-offset, 60px) + var(--space-button, 8px) + var(--shell-control-toolbar))))')
      expect(css).toMatch(/\.music-header-search:is\(:hover, :focus-within\) \{[^}]*border:none;[^}]*background:transparent;/)
      expect(css).toContain('.music-page-title-text { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }')
      expect(css).not.toContain('music-breadcrumb-separator')
    } finally { dispose() }
  })

  it('keeps the page title and search in one header row that expands search in place', async () => {
    const { song, store, dispose } = await setup()
    try {
      store.showPlaylist('forest')
      store.revealSong(song.id)
      render(React.createElement(Page, { navigation: { setController: vi.fn() } }))
      const navigation = screen.getByRole('navigation', { name: 'Music location' })
      expect(navigation.querySelector('.music-page-title-text')!.textContent).toBe('Forest Mix')
      expect(navigation.textContent).not.toContain('/')
      expect(navigation.nextElementSibling).toBeNull()
      fireEvent.click(within(navigation).getByRole('button', { name: 'Search songs by title, artist or filename…' }))
      const input = within(navigation).getByRole('textbox')
      expect(input).toHaveFocus()
      fireEvent.change(input, { target: { value: 'can' } })
      expect(store.getSnapshot().pageSearch).toBe('can')
      fireEvent.keyDown(input, { key: 'Escape' })
      expect(store.getSnapshot().pageSearch).toBe('')
      expect(navigation.querySelector('.music-page-title-text')!.textContent).toBe('Forest Mix')
    } finally { await dispose() }
  })

  it('titles the header after the open page rather than a path', async () => {
    const { song, store, dispose } = await setup()
    try {
      store.showPlaylist('forest')
      render(React.createElement(Page, { navigation: { setController: vi.fn() } }))
      const title = () => screen.getByRole('navigation', { name: 'Music location' }).querySelector('.music-page-title-text')!.textContent
      expect(title()).toBe('Forest Mix')
      await act(async () => { store.playTrack(song, { playlistId: 'forest' }); await store.flushPersistence() })
      expect(title()).toBe('Forest Mix')
      act(() => store.showHome())
      expect(title()).toBe('Music')
    } finally { await dispose() }
  })

  it('keeps recently played cards fixed through playback and metadata changes until refresh', async () => {
    const songs = [track('fern', 'Music/fern.mp4'), track('moss', 'Music/moss.mp4')]
    const mock = createMockValleyApi({
      tracks: songs, indexEntries: songs.map(song => asset(song.file)),
      history: [{ songId: 'fern', playedAt: '2026-01-01T00:00:00Z' }, { songId: 'moss', playedAt: '2026-01-02T00:00:00Z' }]
    })
    const dispose = register(mock.api)
    const store = getStore()!
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      render(React.createElement(Page, { navigation: { setController: vi.fn() } }))
      const cards = () => screen.getByRole('heading', { name: 'Recently played' }).closest('.music-page-section')!
      const titles = () => [...cards().querySelectorAll('.music-track-card-title')].map(item => item.textContent)
      expect(titles()).toEqual(['moss', 'fern'])
      fireEvent.click(within(cards() as HTMLElement).getByText('fern'))
      await act(async () => { await store.flushPersistence() })
      expect(store.getSnapshot().history.map(item => item.id)).toEqual(['fern', 'moss'])
      expect(titles()).toEqual(['moss', 'fern'])
      expect(screen.getByRole('navigation', { name: 'Music location' }).textContent).toBe('Music')
      await act(async () => { store.pause(); await store.flushPersistence() })
      expect(screen.getByRole('navigation', { name: 'Music location' }).textContent).toBe('Music')
      await act(async () => { await store.updateTrack('fern', { title: 'Fern revised', artist: 'Canopy', album: '', details: {} }) })
      expect(titles()).toEqual(['moss', 'Fern revised'])
      await act(async () => { await store.refresh() })
      expect(titles()).toEqual(['Fern revised', 'moss'])
    } finally { await dispose() }
  })

  it('switches MP4 presentation without replacing the host player or creating another media element', async () => {
    const { song, mock, store, dispose } = await setup()
    try {
      store.playTrack(song)
      await store.flushPersistence()
      store.seek(15)
      await store.flushPersistence()
      const view = render(React.createElement(Player))
      fireEvent.click(screen.getByRole('button', { name: 'Video' }))
      expect(view.container.querySelector('[data-media-session]')?.getAttribute('data-media-session')).toBe('music-session')
      expect(view.container.querySelector('video, audio')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Song' }))
      expect(view.container.querySelector('[data-media-session]')).toBeNull()
      expect(media.get(mock)!.player.load).toHaveBeenCalledTimes(1)
      expect(store.getSnapshot()).toMatchObject({ currentTrack: { id: song.id }, currentTime: 15, isPlaying: true })
    } finally { await dispose() }
  })

  it('hides Video for audio files and routes seek and pause to the same host session', async () => {
    const { song, mock, store, dispose } = await setup()
    try {
      store.playTrack(song)
      await store.flushPersistence()
      const view = render(React.createElement(Player))
      fireEvent.click(screen.getByRole('button', { name: 'Video' }))
      await act(async () => { store.seek(25); await store.flushPersistence() })
      expect(media.get(mock)!.player.seek).toHaveBeenCalledWith(25)
      await act(async () => { store.pause(); await store.flushPersistence() })
      expect(media.get(mock)!.player.pause).toHaveBeenCalledOnce()
      const audio = { ...song, id: 'audio', file: 'Music/forest.mp3' }
      await act(async () => {
        await mock.api.data.dataset('music.tracks').insert(audio)
        await vi.waitFor(() => expect(store.getSnapshot().tracks.map(track => track.id)).toContain('audio'))
      })
      await act(async () => { store.playTrack(audio); await store.flushPersistence() })
      expect(screen.queryByRole('button', { name: 'Video' })).toBeNull()
      expect(view.container.querySelector('video, audio')).toBeNull()
    } finally { await dispose() }
  })

  it('coalesces a fast scrubber drag into at most one in-flight seek and lands on the last position', async () => {
    const { song, mock, store, dispose } = await setup()
    try {
      store.playTrack(song)
      await store.flushPersistence()
      render(React.createElement(Player))
      const slider = document.querySelector<HTMLInputElement>('.player-scrub input[type="range"]')!
      const seek = vi.mocked(media.get(mock)!.player.seek)
      seek.mockClear()
      fireEvent.pointerDown(slider)
      for (const value of [10, 40, 80, 120, 160]) fireEvent.change(slider, { target: { value: String(value) } })
      expect(slider).toHaveValue('160')
      fireEvent.pointerUp(slider)
      await act(async () => { await store.flushPersistence() })
      await vi.waitFor(() => expect(seek).toHaveBeenLastCalledWith(160))
      expect(seek.mock.calls.length).toBeLessThanOrEqual(2)
    } finally { await dispose() }
  })

  it('keeps video presentation stable through playback updates and queue scrolling', async () => {
    const { song, mock, store, dispose } = await setup()
    const surface = vi.fn((props: { sessionId: string }) => React.createElement('div', { 'data-media-session': props.sessionId }))
    mock.api.ui.MediaSurface = surface
    try {
      store.playTrack(song)
      await store.flushPersistence()
      const view = render(React.createElement(Player))
      fireEvent.click(screen.getByRole('button', { name: 'Video' }))
      const video = view.container.querySelector('[data-media-session]')!
      const before = surface.mock.calls.length
      vi.useFakeTimers()
      act(() => { vi.advanceTimersByTime(350) })
      vi.useRealTimers()
      await act(async () => { store.seek(25); await store.flushPersistence() })
      expect((screen.getByRole('slider') as HTMLInputElement).valueAsNumber).toBeGreaterThanOrEqual(25)
      await act(async () => { store.pause(); await store.flushPersistence() })
      await act(async () => store.toggleFavorite(song.id))
      const lists = view.container.querySelector('.player-lists')!
      fireEvent.scroll(lists, { target: { scrollTop: 184 } })
      expect(store.captureRightWorkspaceView()).toMatchObject({ scrollTop: 184 })
      expect(lists.contains(video)).toBe(false)
      expect(lists.contains(screen.getByRole('slider'))).toBe(false)
      expect(store.getSnapshot().isPlaying).toBe(false)
      expect(surface).toHaveBeenCalledTimes(before)
      expect(view.container.querySelector('[data-media-session]')).toBe(video)
      expect(video.parentElement?.getAttribute('data-plugin-widget-layout')).toBe('fill')
    } finally { vi.useRealTimers(); await dispose() }
  })

  it('skips library component renders for playback clock updates', async () => {
    const { song, store, dispose } = await setup()
    let renders = 0
    const Library = () => { useMusic(false); renders++; return null }
    try {
      store.playTrack(song)
      await store.flushPersistence()
      render(React.createElement(Library))
      const before = renders
      await act(async () => { store.seek(10); await store.flushPersistence() })
      expect(renders).toBe(before)
      await act(async () => store.toggleFavorite(song.id))
      expect(renders).toBeGreaterThan(before)
    } finally { await dispose() }
  })
})

describe('Music pinned tabs (⌘-click opens a destination in a new tab)', () => {
  let restoreAudio: () => void
  beforeEach(() => { restoreAudio = installFakeAudio() })
  afterEach(() => { cleanup(); restoreAudio(); vi.restoreAllMocks() })

  async function setup() {
    const canopy = { ...track('canopy', 'Music/canopy.mp3'), title: 'Canopy Song', artist: 'Forest Duo' }
    const moss = { ...track('moss', 'Music/moss.mp3'), title: 'Moss Song', artist: 'Moss Ensemble' }
    const loose = { ...track('loose', 'Music/loose.mp3'), title: 'Loose Song', artist: '' }
    const mock = createMockValleyApi({
      realm: { path: '/realm', name: 'realm', displayName: 'Realm' },
      settings: { musicPath: 'Music' },
      tracks: [canopy, moss, loose],
      playlists: [{ id: 'forest', name: 'Forest Mix', songIds: [canopy.id] }],
      indexEntries: [canopy, moss, loose].map((song) => asset(song.file))
    })
    const dispose = register(mock.api)
    const store = getStore()!
    await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
    await vi.waitFor(() => expect(store.getSnapshot().artists.map((artist) => artist.name)).toContain('Moss Ensemble'))
    const mossArtist = store.getSnapshot().artists.find((artist) => artist.name === 'Moss Ensemble')!
    const openMainTab = mock.api.workspace.openMainTab as ReturnType<typeof vi.fn>
    return { mock, store, dispose, mossArtist, openMainTab }
  }

  it('encodes destinations as parseable instance ids that stay unique per tab', () => {
    const show = formatPageTarget({ kind: 'show', id: 'Podcasts/Forest: Talks' }, 'a1')
    expect(show).toBe('show:Podcasts%2FForest%3A%20Talks:a1')
    expect(parsePageTarget(show)).toEqual({ kind: 'show', id: 'Podcasts/Forest: Talks' })
    expect(parsePageTarget('playlist:forest')).toEqual({ kind: 'playlist', id: 'forest' })
    expect(parsePageTarget(formatPageTarget({ kind: 'home' }))).toEqual({ kind: 'home' })
    expect(formatPageTarget({ kind: 'song', id: 'x' })).not.toBe(formatPageTarget({ kind: 'song', id: 'x' }))
    for (const invalid of [undefined, '', 'music', 'playlist:', 'unknown:x', 'song:%E0:t', 'home:x:t', 'artist:a:b:c']) expect(parsePageTarget(invalid)).toBeNull()
  })

  it('resolves a destination view without navigating, matching revealSong and showArtist', async () => {
    const { store, dispose, mossArtist, openMainTab } = await setup()
    try {
      const nonce = store.getSnapshot().pageViewNonce
      expect(store.resolvePageView({ kind: 'song', id: 'canopy' })).toEqual({ mode: 'playlist', id: 'forest', reveal: 'canopy' })
      expect(store.resolvePageView({ kind: 'song', id: 'moss' })).toEqual({ mode: 'artist', id: mossArtist.id, reveal: 'moss' })
      expect(store.resolvePageView({ kind: 'song', id: 'loose' })).toEqual({ mode: 'song', id: 'loose' })
      expect(store.resolvePageView({ kind: 'artist', id: 'Moss Ensemble' })).toEqual({ mode: 'artist', id: mossArtist.id })
      expect(store.resolvePageView({ kind: 'playlist', id: 'forest' })).toEqual({ mode: 'playlist', id: 'forest' })
      expect(store.resolvePageView({ kind: 'home' })).toEqual({ mode: 'home' })
      for (const kind of ['song', 'artist', 'playlist'] as const) expect(store.resolvePageView({ kind, id: 'missing' })).toBeNull()
      expect(store.getSnapshot()).toMatchObject({ pageView: { mode: 'home' }, pageViewNonce: nonce })
      expect(openMainTab).not.toHaveBeenCalled()
      store.revealSong('moss')
      expect(store.getSnapshot().pageView).toEqual(store.resolveSongView('moss'))
    } finally { await dispose() }
  })

  it('switches the left sidebar to the focused tab library and routes sidebar navigation into that tab', async () => {
    const { mock, store, dispose, openMainTab } = await setup()
    try {
      const calls = (mock.api.registerView as unknown as { mock: { calls: [string, React.ComponentType][] } }).mock.calls
      render(React.createElement(calls.find(([key]) => key === 'music.panel')![1]))
      const openPage = document.querySelector('.plugin-open-page') as HTMLElement
      fireEvent.click(openPage, { metaKey: true })
      expect(openMainTab).toHaveBeenLastCalledWith({ instanceId: expect.stringMatching(/^home::/), title: expect.any(String), newTab: true })

      const podcastTab = formatPageTarget({ kind: 'podcasts' }, 'p1')
      const musicTab = formatPageTarget({ kind: 'home' }, 'm1')
      act(() => mock.emitState({ activePluginTab: { pluginId: 'music', instanceId: podcastTab } }))
      expect(store.getSnapshot()).toMatchObject({ libraryMode: 'music', panelLibraryMode: 'podcast' })
      expect(document.querySelector('.music-mode-toggle')!.getAttribute('aria-label')).toBe(uiText('music.mode.toMusic'))
      act(() => mock.emitState({ activePluginTab: null }))
      expect(store.getSnapshot().panelLibraryMode).toBe('podcast')

      act(() => mock.emitState({ activePluginTab: { pluginId: 'music', instanceId: musicTab } }))
      expect(store.getSnapshot().panelLibraryMode).toBe('music')
      openMainTab.mockClear()
      act(() => store.showPlaylist('forest'))
      expect(pinnedNavigator(store, musicTab)!.getState().pageView).toEqual({ mode: 'playlist', id: 'forest' })
      expect(store.getSnapshot().pageView).toEqual({ mode: 'home' })
      expect(openMainTab).not.toHaveBeenCalled()

      act(() => mock.emitState({ activePluginTab: { pluginId: 'music' } }))
      expect(store.getSnapshot().panelLibraryMode).toBe('music')
      act(() => store.showPlaylist('forest'))
      expect(store.getSnapshot().pageView).toEqual({ mode: 'playlist', id: 'forest' })
      expect(mock.api.workspace.setMainTabTitle).toHaveBeenLastCalledWith('Forest Mix')

      // The toggle switches the focused tab itself, so the sidebar and the page never disagree.
      act(() => mock.emitState({ activePluginTab: { pluginId: 'music', instanceId: podcastTab } }))
      fireEvent.click(document.querySelector('.music-mode-toggle')!)
      expect(pinnedNavigator(store, podcastTab)!.library).toBe('music')
      expect(store.getSnapshot()).toMatchObject({ libraryMode: 'music', panelLibraryMode: 'music' })
      // The switched library is remembered for reloads, and the tab is retitled even while hidden.
      await vi.waitFor(() => expect(mock.api.settings.get().tabLibraries).toEqual({ [podcastTab]: 'music' }))
      expect(mock.api.workspace.setMainTabTitle).toHaveBeenCalledWith('Music', podcastTab)
      fireEvent.click(document.querySelector('.music-mode-toggle')!)
      expect(pinnedNavigator(store, podcastTab)!.library).toBe('podcast')
      expect(store.getSnapshot()).toMatchObject({ libraryMode: 'music', panelLibraryMode: 'podcast' })
      await vi.waitFor(() => expect(mock.api.settings.get().tabLibraries).toEqual({}))
      expect(mock.api.workspace.setMainTabTitle).toHaveBeenLastCalledWith('Podcasts', podcastTab)
    } finally { await dispose() }
  })

  it('shows only the switched-on library, keeps both folders, and never leaves both off', async () => {
    const { mock, store, dispose } = await setup()
    try {
      const calls = (mock.api.registerView as unknown as { mock: { calls: [string, React.ComponentType][] } }).mock.calls
      render(React.createElement(calls.find(([key]) => key === 'music.panel')![1]))
      const podcastTab = formatPageTarget({ kind: 'podcasts' }, 'p1')
      const folders = { musicPath: mock.api.settings.get().musicPath, podcastPath: mock.api.settings.get().podcastPath }
      expect(store.getSnapshot().libraryLock).toBeNull()
      expect(document.querySelector('.music-mode-toggle')).not.toBeNull()

      await act(async () => { await mock.api.settings.set('showPodcasts', false) })
      expect(store.getSnapshot()).toMatchObject({ libraryLock: 'music', libraryMode: 'music', panelLibraryMode: 'music' })
      expect(document.querySelector('.music-mode-toggle')).toBeNull()
      act(() => mock.emitState({ activePluginTab: { pluginId: 'music', instanceId: podcastTab } }))
      expect(pinnedNavigator(store, podcastTab)!.library).toBe('music')
      expect(store.getSnapshot().panelLibraryMode).toBe('music')
      store.setLibraryMode('podcast')
      store.showLibrary('podcast')
      expect(store.getSnapshot().libraryMode).toBe('music')
      expect(mock.api.settings.get().libraryMode).not.toBe('podcast')

      await act(async () => { await mock.api.settings.set('showPodcasts', true); await mock.api.settings.set('showMusic', false) })
      expect(store.getSnapshot()).toMatchObject({ libraryLock: 'podcast', libraryMode: 'podcast', panelLibraryMode: 'podcast' })
      expect(document.querySelector('.music-mode-toggle')).toBeNull()

      // Switching off the last library switches the other one on: never both off.
      await act(async () => { await store.setLibraryShown('podcast', false) })
      expect(mock.api.settings.get()).toMatchObject({ showMusic: true, showPodcasts: false })
      expect(store.getSnapshot()).toMatchObject({ libraryLock: 'music', libraryMode: 'music' })
      await act(async () => { await store.setLibraryShown('music', false) })
      expect(mock.api.settings.get()).toMatchObject({ showMusic: false, showPodcasts: true })
      expect(store.getSnapshot()).toMatchObject({ libraryLock: 'podcast', libraryMode: 'podcast' })
      await act(async () => { await store.setLibraryShown('music', true) })
      expect(store.getSnapshot().libraryLock).toBeNull()

      // A both-off state saved before 3.1.11 shows both libraries.
      await act(async () => { await mock.api.settings.set('showMusic', false); await mock.api.settings.set('showPodcasts', false) })
      expect(store.getSnapshot().libraryLock).toBeNull()
      expect(document.querySelector('.music-mode-toggle')).not.toBeNull()
      expect(pinnedNavigator(store, podcastTab)!.library).toBe('podcast')
      expect({ musicPath: mock.api.settings.get().musicPath, podcastPath: mock.api.settings.get().podcastPath }).toEqual(folders)
    } finally { await dispose() }
  })

  it('opens ⌘-clicked and middle-clicked sidebar rows in new pinned tabs; a plain click is unchanged', async () => {
    const { mock, store, dispose, mossArtist, openMainTab } = await setup()
    try {
      const calls = (mock.api.registerView as unknown as { mock: { calls: [string, React.ComponentType][] } }).mock.calls
      render(React.createElement(calls.find(([key]) => key === 'music.panel')![1]))
      const playlistRow = (await screen.findByText('Forest Mix')).closest('.music-row') as HTMLElement
      fireEvent.click(playlistRow, { metaKey: true })
      expect(openMainTab).toHaveBeenLastCalledWith({ instanceId: expect.stringMatching(/^playlist:forest:/), title: 'Forest Mix', newTab: true })
      playlistRow.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }))
      expect(openMainTab).toHaveBeenCalledTimes(2)
      expect(openMainTab.mock.calls[1][0].instanceId).not.toBe(openMainTab.mock.calls[0][0].instanceId)
      fireEvent.click(screen.getByText('Moss Ensemble').closest('.music-row')!, { ctrlKey: true })
      expect(openMainTab).toHaveBeenLastCalledWith({ instanceId: expect.stringMatching(new RegExp(`^artist:${encodeURIComponent(mossArtist.id)}:`)), title: 'Moss Ensemble', newTab: true })
      fireEvent.change(screen.getByPlaceholderText('Search songs & playlists'), { target: { value: 'Canopy Song' } })
      const songRow = (await screen.findByText('Canopy Song')).closest('.music-row') as HTMLElement
      fireEvent.click(songRow, { metaKey: true })
      expect(openMainTab).toHaveBeenLastCalledWith({ instanceId: expect.stringMatching(/^song:canopy:/), title: 'Canopy Song', newTab: true })
      expect(store.getSnapshot().pageView).toEqual({ mode: 'home' })

      fireEvent.click(songRow)
      expect(openMainTab).toHaveBeenLastCalledWith()
      expect(store.getSnapshot().pageView).toEqual({ mode: 'playlist', id: 'forest', reveal: 'canopy' })
      const cover = within(songRow).getByRole('button', { name: 'Play' })
      fireEvent.click(cover, { metaKey: true })
      cover.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }))
      expect(openMainTab).toHaveBeenCalledTimes(5)
    } finally { await dispose() }
  })

  it('renders a pinned tab from its own view and navigates it without touching the main page', async () => {
    const { mock, store, dispose, mossArtist, openMainTab } = await setup()
    try {
      store.showPlaylist('forest')
      await vi.waitFor(() => expect(mock.api.settings.get().navigationState).toMatchObject({ mode: 'playlist', id: 'forest' }))
      const settingsSet = vi.spyOn(mock.api.settings, 'set')
      openMainTab.mockClear()
      const instanceId = formatPageTarget({ kind: 'artist', id: mossArtist.id }, 't1')
      const navigation = { setController: vi.fn() }
      render(React.createElement(Page, { instanceId, navigation }))
      expect(await screen.findByRole('heading', { name: 'Moss Ensemble' })).toBeInTheDocument()
      expect(mock.api.workspace.setMainTabTitle).toHaveBeenLastCalledWith('Moss Ensemble', instanceId)

      expect(screen.getByRole('navigation', { name: 'Music location' }).querySelector('.music-page-title-text')!.textContent).toBe('Moss Ensemble')

      fireEvent.click(screen.getAllByRole('button', { name: 'Library home' })[0])
      expect(await screen.findByText('Forest Mix', { selector: '.music-pl-card-name' })).toBeInTheDocument()
      fireEvent.click(screen.getByText('Forest Mix', { selector: '.music-pl-card-name' }))
      expect(await screen.findByRole('heading', { name: 'Forest Mix' })).toBeInTheDocument()
      const controller = navigation.setController.mock.calls.at(-1)![0]
      expect(controller).toMatchObject({ canGoBack: true, canGoForward: false })
      act(() => { controller.goBack() })
      expect(await screen.findByText('Forest Mix', { selector: '.music-pl-card-name' })).toBeInTheDocument()
      act(() => { navigation.setController.mock.calls.at(-1)![0].goBack() })
      expect(await screen.findByRole('heading', { name: 'Moss Ensemble' })).toBeInTheDocument()
      expect(pinnedNavigator(store, instanceId)!.getState()).toMatchObject({ pageView: { mode: 'artist', id: mossArtist.id }, canGoForward: true })

      expect(store.getSnapshot()).toMatchObject({ pageView: { mode: 'playlist', id: 'forest' }, pageSearch: '' })
      expect(openMainTab).not.toHaveBeenCalled()
      await new Promise((resolve) => setTimeout(resolve, 350))
      expect(settingsSet).not.toHaveBeenCalledWith('navigationState', expect.anything())
    } finally { await dispose() }
  })

  it('opens a pinned song tab in the context revealSong would choose', async () => {
    const { store, dispose } = await setup()
    try {
      render(React.createElement(Page, { instanceId: formatPageTarget({ kind: 'song', id: 'canopy' }), navigation: { setController: vi.fn() } }))
      expect(await screen.findByRole('heading', { name: 'Forest Mix' })).toBeInTheDocument()
      expect(store.getSnapshot().pageView).toEqual({ mode: 'home' })
    } finally { await dispose() }
  })

  it('reports and restores a pinned tab through its own surface state, never the main page', async () => {
    const { mock, store, dispose } = await setup()
    try {
      const surface = mock.api.interop.extensions.providers(PLUGIN_SURFACE_V1).find(({ extension }) => extension.surface === 'main_workspace')!.extension
      const instanceId = formatPageTarget({ kind: 'playlist', id: 'forest' }, 'r1')
      expect(surface.getSnapshot(instanceId)).toMatchObject({ title: 'Forest Mix', view: { v: 1, view: { mode: 'playlist', id: 'forest' }, searchQuery: '' }, item: { id: 'forest' } })
      expect(surface.getSnapshot()).toMatchObject({ view: { view: { mode: 'home' } } })
      const settingsSet = vi.spyOn(mock.api.settings, 'set')
      await surface.restore({ v: 1, view: { mode: 'song', id: 'moss' }, searchQuery: 'moss' }, instanceId, { background: true })
      expect(pinnedNavigator(store, instanceId)!.getState()).toMatchObject({ pageView: { mode: 'song', id: 'moss' }, pageSearch: 'moss', canGoBack: false })
      expect(store.getSnapshot()).toMatchObject({ pageView: { mode: 'home' }, pageSearch: '' })
      await expect(surface.restore({ v: 1, view: { mode: 'playlist', id: 'missing' }, searchQuery: '' }, instanceId)).rejects.toThrow('no longer exists')
      await new Promise((resolve) => setTimeout(resolve, 350))
      expect(settingsSet).not.toHaveBeenCalledWith('navigationState', expect.anything())
    } finally { await dispose() }
  })

  it('opens a song file in a new tab when its menu item is ⌘-selected', async () => {
    const { mock, dispose } = await setup()
    try {
      const openMenu = vi.spyOn(mock.api.ui, 'openMenu').mockResolvedValue(null)
      const calls = (mock.api.registerView as unknown as { mock: { calls: [string, React.ComponentType][] } }).mock.calls
      render(React.createElement(calls.find(([key]) => key === 'music.panel')![1]))
      fireEvent.change(screen.getByPlaceholderText('Search songs & playlists'), { target: { value: 'Canopy Song' } })
      fireEvent.contextMenu((await screen.findByText('Canopy Song')).closest('.music-row')!)
      const open = openMenu.mock.calls.at(-1)![0].find((item) => item.label === 'Open file in Valley')!
      ;(open.onSelect as (context?: { newTab?: boolean }) => void)({ newTab: true })
      expect(mock.api.workspace.openFile).toHaveBeenLastCalledWith('Music/canopy.mp3', undefined, { newTab: true })
      open.onSelect!({ newTab: false })
      expect(mock.api.workspace.openFile).toHaveBeenLastCalledWith('Music/canopy.mp3')
    } finally { await dispose() }
  })

  it('starts with a focused ⌘-clicked tab and follows its library from the first snapshot', async () => {
    const mock = createMockValleyApi({ realm: { path: '/realm', name: 'realm', displayName: 'Realm' }, settings: { musicPath: 'Music', tabLibraries: { 'home::s1': 'podcast' } }, tracks: [track('canopy', 'Music/canopy.mp3')], indexEntries: [asset('Music/canopy.mp3')] })
    mock.emitState({ activePluginTab: { pluginId: 'music', instanceId: 'home::s1' } })
    const dispose = register(mock.api)
    try {
      const store = getStore()!
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      expect(store.getSnapshot()).toMatchObject({ libraryMode: 'music', panelLibraryMode: 'podcast' })
      expect(mock.api.workspace.setMainTabTitle).toHaveBeenCalledWith('Podcasts', 'home::s1')
    } finally { await dispose() }
  })

  it('opens the page of what is playing from the open-page button, and does nothing on a Music tab', async () => {
    const { mock, store, dispose, openMainTab } = await setup()
    try {
      const calls = (mock.api.registerView as unknown as { mock: { calls: [string, React.ComponentType][] } }).mock.calls
      render(React.createElement(calls.find(([key]) => key === 'music.panel')![1]))
      const musicTab = formatPageTarget({ kind: 'home' }, 'o1'), podcastTab = formatPageTarget({ kind: 'podcasts' }, 'o2')
      mock.api.workspace.getOpenMainTabs = vi.fn(() => [podcastTab, musicTab])
      const openPage = () => fireEvent.click(document.querySelector('.plugin-open-page')!)
      act(() => mock.emitState({ activePluginTab: { pluginId: 'music', instanceId: musicTab } }))
      openMainTab.mockClear()
      openPage()
      expect(openMainTab).not.toHaveBeenCalled()
      act(() => mock.emitState({ activePluginTab: { pluginId: 'todo' } }))
      openPage()
      expect(openMainTab).toHaveBeenLastCalledWith({ instanceId: podcastTab })
      await act(async () => { store.playQueue(store.getSnapshot().tracks, 0) })
      await vi.waitFor(() => expect(store.getSnapshot().isPlaying).toBe(true))
      act(() => mock.emitState({ activePluginTab: { pluginId: 'todo' } }))
      openPage()
      expect(openMainTab).toHaveBeenLastCalledWith({ instanceId: musicTab })
    } finally { await dispose() }
  })

  it('keeps a ⌘-clicked tab mounted through a library reload, without a loading flash, so the page never jumps to the top', async () => {
    const { mock, store, dispose } = await setup()
    try {
      const Page = (mock.api.registerView as unknown as { mock: { calls: [string, React.ComponentType<Record<string, unknown>>][] } }).mock.calls.find(([key]) => key === 'music.page')![1]
      render(React.createElement(Page, { instanceId: formatPageTarget({ kind: 'home' }, 'k1'), navigation: { setController: vi.fn() } }))
      const page = await waitFor(() => { const el = document.querySelector('.music-page'); expect(el).not.toBeNull(); return el! })
      let sawLoading = false
      const off = store.subscribe(() => { if (store.getSnapshot().loading) sawLoading = true })
      await act(async () => { await store.refresh() })
      off()
      expect(sawLoading).toBe(false)
      expect(document.querySelector('.music-page')).toBe(page)
    } finally { await dispose() }
  })

  it('greys Next when there is no track to go to and keeps Previous for restarting the first song', async () => {
    const { mock, store, dispose } = await setup()
    try {
      const calls = (mock.api.registerView as unknown as { mock: { calls: [string, React.ComponentType][] } }).mock.calls
      render(React.createElement(calls.find(([key]) => key === 'music.player')![1]))
      const tracks = store.getSnapshot().tracks
      expect(store.getSnapshot()).toMatchObject({ canPlayPrevious: false, canPlayNext: false })
      await act(async () => { store.playQueue(tracks, 0) })
      await vi.waitFor(() => expect(store.getSnapshot().currentTrack?.id).toBe(tracks[0].id))
      expect(store.getSnapshot()).toMatchObject({ canPlayPrevious: true, canPlayNext: true })
      expect((screen.getByLabelText(uiText('auto.50f94286ba30')) as HTMLButtonElement).disabled).toBe(false)
      expect((screen.getByLabelText(uiText('auto.bc981983e7f5')) as HTMLButtonElement).disabled).toBe(false)
      await act(async () => { store.playQueue(tracks, tracks.length - 1) })
      await vi.waitFor(() => expect(store.getSnapshot().currentTrack?.id).toBe(tracks[tracks.length - 1].id))
      expect(store.getSnapshot()).toMatchObject({ canPlayPrevious: true, canPlayNext: false })
      await act(async () => { store.cycleRepeat() })
      await vi.waitFor(() => expect(store.getSnapshot().repeatMode).toBe('all'))
      expect(store.getSnapshot()).toMatchObject({ canPlayPrevious: true, canPlayNext: true })
    } finally { await dispose() }
  })

  it('animates only the tabs of the library that is playing, never Music and Podcast tabs together', async () => {
    const { mock, store, dispose } = await setup()
    try {
      const provided = mock.api.interop.extensions.providers(PLUGIN_SURFACE_V1)
      const main = provided.find(({ extension }) => extension.surface === 'main_workspace')!.extension
      const player = provided.find(({ extension }) => extension.surface === 'right_sidebar')!.extension
      const podcastTab = formatPageTarget({ kind: 'podcasts' }, 'a1')
      const real = store.getSnapshot()
      const playing = (file: string) => vi.spyOn(store, 'getSnapshot').mockReturnValue({ ...real, podcastPath: 'Podcasts', isPlaying: true, currentTrack: { ...real.tracks[0], file } })
      const moving = () => [main.getSnapshot()!.visual, main.getSnapshot(podcastTab)!.visual, player.getSnapshot()!.visual].map((visual) => (visual as { playing?: boolean }).playing)
      expect(moving()).toEqual([false, false, false])
      playing('Music/canopy.mp3')
      expect(moving()).toEqual([true, false, true])
      playing('Podcasts/Forest Talks/one.mp3')
      expect(moving()).toEqual([false, true, true])
    } finally { await dispose() }
  })
})

describe('music code block', () => {
  afterEach(cleanup)

  it('updates in place when a song is liked or played: no loading state, the same card element', async () => {
    const a = { ...track('a', 'Music/a.mp3'), title: 'Alder', artist: 'Forest Duo', duration: 100 }
    const b = { ...track('b', 'Music/b.mp3'), title: 'Birch', artist: 'Forest Duo', duration: 200 }
    const mock = createMockValleyApi({ settings: { musicPath: 'Music' }, tracks: [a, b], playlists: [{ id: 'forest', name: 'Forest Mix', songIds: [a.id, b.id] }], indexEntries: [asset(a.file), asset(b.file)] })
    const store = createRuntimeStore(mock)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const { container } = render(React.createElement(MusicFence, { code: 'playlist: Forest Mix' }))
      const card = await vi.waitFor(() => { const el = container.querySelector('.music-fence-card'); expect(el).not.toBeNull(); return el! })
      expect(container.querySelector('.music-fence-sub')?.textContent).toMatch(/^Playlist · /)
      expect(container.querySelectorAll('.music-fence-row')).toHaveLength(2)
      expect(container.querySelector('.music-fence-art .music-fence-ph')).not.toBeNull()
      const texts: string[] = []
      const observer = new MutationObserver(() => texts.push(container.textContent ?? ''))
      observer.observe(container, { subtree: true, childList: true, characterData: true })
      await act(async () => { await store.toggleFavorite('a') })
      await vi.waitFor(() => expect(store.getSnapshot().favorites.has('a')).toBe(true))
      await act(async () => { fireEvent.click(container.querySelectorAll('.music-fence-row')[1]) })
      await vi.waitFor(() => expect(store.getSnapshot().currentTrack?.id).toBe('b'))
      await act(async () => { await store.flushPersistence() })
      observer.disconnect()
      expect(texts.some(text => text.includes(uiText('auto.78df555a3a52')))).toBe(false)
      expect(container.querySelector('.music-fence-card')).toBe(card)
      const current = container.querySelectorAll('.music-fence-row')[1]
      expect(current).toHaveClass('current')
      expect(current.querySelector('.music-fence-eq')).not.toBeNull()
      expect(card).toHaveClass('active')
    } finally { await disposeStore(mock.api, store) }
  })

  it('shows a time slider on the playing card that seeks the player', async () => {
    const a = { ...track('a', 'Music/a.mp3'), title: 'Alder', artist: 'Forest Duo', duration: 200 }
    const mock = createMockValleyApi({ settings: { musicPath: 'Music' }, tracks: [a], playlists: [{ id: 'forest', name: 'Forest Mix', songIds: [a.id] }], indexEntries: [asset(a.file)] })
    const store = createRuntimeStore(mock)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      const song = render(React.createElement(MusicFence, { code: 'song: Alder' }))
      const artist = render(React.createElement(MusicFence, { code: 'artist: Forest Duo' }))
      await vi.waitFor(() => expect(song.container.querySelector('.music-fence-card')).not.toBeNull())
      expect(song.container.querySelectorAll('.music-fence-scrub.idle')).toHaveLength(1)
      expect(artist.container.querySelectorAll('.music-fence-scrub.idle')).toHaveLength(1)
      expect(song.container.querySelector<HTMLInputElement>('.music-fence-scrub.idle input')).toBeDisabled()
      await act(async () => { fireEvent.click(song.container.querySelector('.music-fence-play')!) })
      await vi.waitFor(() => expect(store.getSnapshot().currentTrack?.id).toBe('a'))
      await act(async () => { await store.flushPersistence() })
      expect(artist.container.querySelectorAll('.music-fence-scrub:not(.idle)')).toHaveLength(1)
      expect(song.container.querySelectorAll('.music-fence-scrub')).toHaveLength(1)
      const scrub = song.container.querySelector('.music-fence-scrub:not(.idle)')!
      expect(scrub.querySelectorAll('.tm')[1]?.textContent).toBe(formatTime(store.getSnapshot().duration || 200))
      const slider = scrub.querySelector<HTMLInputElement>('input[type="range"]')!
      const seek = vi.mocked(media.get(mock)!.player.seek)
      seek.mockClear()
      fireEvent.pointerDown(slider)
      fireEvent.change(slider, { target: { value: '90' } })
      fireEvent.pointerUp(slider)
      expect(scrub.querySelectorAll('.tm')[0]?.textContent).toBe(formatTime(90))
      await act(async () => { await store.flushPersistence() })
      await vi.waitFor(() => expect(seek).toHaveBeenLastCalledWith(90))
    } finally { await disposeStore(mock.api, store) }
  })

  it('embeds a podcast with its episodes and a single episode', async () => {
    const one: Track = { id: 'e1', title: 'Why Night', artist: 'Host', album: 'Night Shift', file: 'Podcasts/Night Shift/01 Why Night.mp3', duration: 1800 }
    const two: Track = { id: 'e2', title: 'Coffee', artist: 'Host', album: 'Night Shift', file: 'Podcasts/Night Shift/02 Coffee.mp3', duration: 1200 }
    const mock = createMockValleyApi({
      settings: { musicPath: 'Music', podcastPath: 'Podcasts', podcastProgress: { e1: { position: 600, duration: 1800, updatedAt: '2026-11-01T00:00:00.000Z' } } },
      tracks: [one, two],
      indexEntries: [asset(one.file), asset(two.file)]
    })
    const store = createRuntimeStore(mock)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().shows).toHaveLength(1))
      const show = render(React.createElement(MusicFence, { code: 'podcast: Night Shift\nlimit: 1' }))
      await vi.waitFor(() => expect(show.container.querySelector('.music-fence-title')?.textContent).toBe('Night Shift'))
      expect(show.container.querySelectorAll('.music-fence-row')).toHaveLength(1)
      expect(show.container.querySelector('.music-fence-more')?.textContent).toBe(uiText('music.fence.more', { count: 1 }))
      show.unmount()
      const episode = render(React.createElement(MusicFence, { code: 'episode: Why Night' }))
      await vi.waitFor(() => expect(episode.container.querySelector('.music-fence-sub')?.textContent).toMatch(/^Episode · /))
      expect(episode.container.querySelector('.music-fence-sub')?.textContent).toContain('Night Shift')
      expect([...episode.container.querySelectorAll('.music-fence-scrub.idle .tm')].map(el => el.textContent)).toEqual([formatTime(600), formatTime(1800)])
      await act(async () => { fireEvent.click(episode.container.querySelector('.music-fence-play')!) })
      await vi.waitFor(() => expect(store.getSnapshot().currentTrack?.id).toBe('e1'))
      await act(async () => { await store.flushPersistence() })
      episode.unmount()
      const missing = render(React.createElement(MusicFence, { code: 'podcast: Nowhere' }))
      await vi.waitFor(() => expect(missing.container.textContent).toBe(uiText('music.fence.showNotFound', { name: 'Nowhere' })))
    } finally { await disposeStore(mock.api, store) }
  })
})
