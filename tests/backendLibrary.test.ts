import { describe, expect, it, vi } from 'vitest'
import type { MockApiOptions } from '@valley/plugin-testkit'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { BACKEND_COMMANDS, command, inputOf, INPUTS, mockHost, startBackend } from './host'
import { connectPlayback } from './playbackFixture'

const track = (id: string) => ({ id, file: `Music/${id}.mp3`, title: id, artist: 'Forest' })
const asset = (relPath: string) => ({ relPath, title: relPath, kind: 'asset' as const, mtimeMs: 0 })

function fixture(options: Partial<MockApiOptions> = {}) {
  const mock = mockHost({
    settings: { musicPath: 'Music' },
    datasets: { 'nausicaa.music/tracks': ['fern', 'moss', 'canopy'].map(track) },
    indexEntries: ['fern', 'moss', 'canopy'].map(id => asset(`Music/${id}.mp3`)),
    ...options
  })
  const playback = connectPlayback(mock.api)
  const metadata = vi.fn(async (_path: string) => ({ title: 'Embedded title', artist: 'Embedded artist', album: 'Embedded album' }))
  const backend = startBackend(mock.api, { media: { readMetadata: metadata }, playback: { createLocalPlayer: async () => playback.player } })
  return { ...mock, ...backend, player: playback.player, metadata }
}

describe('backend Music library owner', () => {
  it('removes episode rows of the previous podcast folder when it changes and keeps every other row', async () => {
    const f = fixture({
      settings: { musicPath: 'Music', podcastPath: 'Podcasts' },
      datasets: { 'nausicaa.music/tracks': [track('fern'), { id: 'ep1', file: 'Podcasts/Show/ep1.mp3', title: 'ep1', artist: '' }, { id: 'nested', file: 'Music/Podcasts/n.mp3', title: 'nested', artist: '' }] },
      indexEntries: ['Music/fern.mp3', 'Podcasts/Show/ep1.mp3', 'Music/Podcasts/n.mp3'].map(asset)
    })
    try {
      const first = await f.invoke('library.list', { kind: 'tracks' })
      await f.invoke('library.rescan', { expectedRevision: first.revision })
      expect(f.datasets.get('nausicaa.music/tracks')?.map(row => row.id).sort()).toEqual(['ep1', 'fern', 'nested'])
      await f.api.settings.set('podcastPath', '')
      const second = await f.invoke('library.list', { kind: 'tracks' })
      await f.invoke('library.rescan', { expectedRevision: second.revision })
      expect(f.datasets.get('nausicaa.music/tracks')?.map(row => row.id).sort()).toEqual(['fern', 'nested'])
    } finally { await f.dispose() }
  })

  it('shares artist metadata, rename and merge contracts without losing names, artwork or song membership', async () => {
    const f = fixture({ datasets: {
      'nausicaa.music/tracks': [{ ...track('fern'), artist: 'Source' }],
      'nausicaa.music/artists': [{ id: 'source', name: 'Source', image: 'source.png', bio: 'Original biography' }, { id: 'target', name: 'Target', image: 'target.png' }],
      'nausicaa.music/artist_aliases': [{ artistId: 'source', alias: 'Original name' }, { artistId: 'target', alias: 'Existing alias' }]
    }, indexEntries: [asset('Music/fern.mp3')] })
    try {
      const source = await f.invoke('artist.read', { id: 'source' })
      const edited = await f.invoke('artist.update', { id: 'source', expectedRevision: source.revision, expectedAliasesRevision: source.aliasesRevision, patch: { bio: ' Updated biography ' } })
      const renamed = await f.invoke('artist.rename', { id: 'source', expectedRevision: edited.revision, expectedAliasesRevision: edited.aliasesRevision, name: 'Renamed source' })
      expect(renamed.value).toMatchObject({ name: 'Renamed source', image: 'source.png', bio: 'Updated biography', aliases: ['Original name', 'Source'] })
      await expect(f.invoke('artist.update', { id: 'source', expectedRevision: source.revision, expectedAliasesRevision: source.aliasesRevision, patch: { image: null } })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
      const target = await f.invoke('artist.read', { id: 'target' })
      const merged = await f.invoke('artist.merge', { sourceId: 'source', targetId: 'target', expectedSourceRevision: renamed.revision, expectedTargetRevision: target.revision, expectedAliasesRevision: target.aliasesRevision })
      expect(merged.value).toEqual({ id: 'target', name: 'Target', image: 'target.png', bio: 'Updated biography', aliases: ['Existing alias', 'Renamed source', 'Original name', 'Source'] })
      expect((await f.invoke('artist.read', { id: 'source' })).value).toBeNull()
      expect((await f.invoke('track.read', { id: 'fern' })).value.artist).toBe('Source')
      const noOp = await f.invoke('artist.update', { id: 'target', expectedRevision: merged.revision, expectedAliasesRevision: merged.aliasesRevision, patch: { bio: 'Updated biography' } })
      expect(noOp).toEqual({ value: merged.value, revision: merged.revision, aliasesRevision: merged.aliasesRevision })
      const initial = await f.invoke('library.list', { kind: 'tracks' })
      await f.invoke('library.rescan', { expectedRevision: initial.revision })
      expect(f.datasets.get('nausicaa.music/artists')).toHaveLength(1)
    } finally { await f.dispose() }
  })

  it('makes concurrent artist merges atomic and rejects stale alias revisions', async () => {
    const f = fixture({ datasets: {
      'nausicaa.music/artists': [{ id: 'source', name: 'Source' }, { id: 'target', name: 'Target' }],
      'nausicaa.music/artist_aliases': [{ artistId: 'source', alias: 'Original' }]
    } })
    try {
      const source = await f.invoke('artist.read', { id: 'source' }), target = await f.invoke('artist.read', { id: 'target' })
      const input = { sourceId: 'source', targetId: 'target', expectedSourceRevision: source.revision, expectedTargetRevision: target.revision, expectedAliasesRevision: target.aliasesRevision }
      const results = await Promise.allSettled(Array.from({ length: 10 }, () => f.invoke('artist.merge', input)))
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(9)
      const next = await f.invoke('artist.read', { id: 'target' })
      await expect(f.invoke('artist.rename', { id: 'target', name: 'Stale name', expectedRevision: next.revision, expectedAliasesRevision: target.aliasesRevision })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
      expect(next.value.aliases).toEqual(['Source', 'Original'])
      expect(f.datasets.get('nausicaa.music/artists')).toHaveLength(1)
    } finally { await f.dispose() }
  })

  it('keeps artist mutations bound to the admitted cancellation fence', async () => {
    const f = fixture({ datasets: { 'nausicaa.music/artists': [{ id: 'source', name: 'Source' }, { id: 'target', name: 'Target' }] } })
    const controller = new AbortController()
    let release!: () => void, entered!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    const transaction = vi.fn(async (...args: Parameters<PluginBackendApi['data']['transaction']>) => {
      entered(); await new Promise<void>(resolve => { release = resolve })
      controller.signal.throwIfAborted()
      return f.api.data.transaction(...args)
    })
    const owner = { ...f.api, data: { ...f.api.data, transaction } }
    try {
      const source = await f.invoke('artist.read', { id: 'source' }), target = await f.invoke('artist.read', { id: 'target' })
      const result = f.invoke('artist.merge', { sourceId: 'source', targetId: 'target', expectedSourceRevision: source.revision, expectedTargetRevision: target.revision, expectedAliasesRevision: target.aliasesRevision }, owner, controller.signal)
      const rejected = expect(result).rejects.toThrow('cancelled')
      await waiting
      controller.abort(new Error('cancelled')); release()
      await rejected
      expect(transaction).toHaveBeenCalledOnce()
      expect(f.datasets.get('nausicaa.music/artists')).toEqual([{ id: 'source', name: 'Source' }, { id: 'target', name: 'Target' }])
    } finally { release?.(); await f.dispose() }
  })

  it('validates every registered library result and preserves unrelated song metadata', async () => {
    const f = fixture({ datasets: { 'nausicaa.music/tracks': [{ ...track('fern'), details: { lyrics: 'Keep this verse', genre: 'Folk' } }, track('moss')] } })
    try {
      const page = await f.invoke('library.list', { kind: 'tracks', limit: 1 })
      expect(page.rows).toHaveLength(1)
      const song = await f.invoke('track.read', { id: 'fern' })
      const edited = await f.invoke('track.update', { id: 'fern', expectedRevision: song.revision, patch: { title: 'Fern canopy', details: { genre: 'Ambient' } } })
      expect(edited.value).toMatchObject({ title: 'Fern canopy', details: { lyrics: 'Keep this verse', genre: 'Ambient', edited: true } })
      await expect(f.invoke('track.update', { id: 'fern', expectedRevision: song.revision, patch: { title: 'Stale editor' } })).rejects.toMatchObject({ code: 'REVISION_CONFLICT', status: 409 })
      const missing = await f.invoke('playlist.read', { id: 'walk' })
      const created = await f.invoke('playlist.create', { id: 'walk', name: 'Walk', songIds: ['fern', 'moss'], expectedRevision: missing.revision, expectedMembersRevision: missing.membersRevision })
      const changed = await f.invoke('playlist.update', { id: 'walk', expectedRevision: created.revision, expectedMembersRevision: created.membersRevision, patch: { name: 'Forest walk', songIds: ['moss', 'fern'] } })
      expect(changed.value.songIds).toEqual(['moss', 'fern'])
      await f.invoke('playlist.delete', { id: 'walk', expectedRevision: changed.revision, expectedMembersRevision: changed.membersRevision })
      const beforeDelete = await f.invoke('track.read', { id: 'fern' })
      await f.invoke('track.delete', { id: 'fern', expectedRevision: beforeDelete.revision })
      const beforeScan = await f.invoke('library.list', { kind: 'tracks' })
      const scanned = await f.invoke('library.rescan', { expectedRevision: beforeScan.revision })
      expect(scanned.added).toBe(2)
      expect(f.metadata).toHaveBeenCalledWith('Music/fern.mp3')
      expect(f.metadata).toHaveBeenCalledWith('Music/canopy.mp3')
    } finally { await f.dispose() }
  })

  it('allows one of ten concurrent edits from the same observed revision', async () => {
    const f = fixture()
    try {
      const observed = await f.invoke('track.read', { id: 'fern' })
      const results = await Promise.allSettled(Array.from({ length: 10 }, (_, index) => f.invoke('track.update', { id: 'fern', expectedRevision: observed.revision, patch: { title: `Editor ${index}` } })))
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(9)
      expect((await f.invoke('track.read', { id: 'fern' })).value.title).toBe('Editor 0')
    } finally { await f.dispose() }
  })

  it('keeps membership atomic on invalid references and handles positions left by track deletion', async () => {
    const f = fixture({ datasets: {
      'nausicaa.music/tracks': ['fern', 'moss', 'canopy'].map(track),
      'nausicaa.music/playlists': [{ id: 'walk', name: 'Walk' }],
      'nausicaa.music/playlist_tracks': ['fern', 'moss', 'canopy'].map((trackId, position) => ({ playlistId: 'walk', trackId, position }))
    } })
    try {
      const initial = await f.invoke('playlist.read', { id: 'walk' })
      await expect(f.invoke('playlist.update', { id: 'walk', expectedRevision: initial.revision, expectedMembersRevision: initial.membersRevision, patch: { name: 'Must not commit', songIds: ['not-in-library'] } })).rejects.toThrow()
      expect(await f.invoke('playlist.read', { id: 'walk' })).toEqual(initial)
      const song = await f.invoke('track.read', { id: 'moss' })
      await f.invoke('track.delete', { id: 'moss', expectedRevision: song.revision })
      const afterDelete = await f.invoke('playlist.read', { id: 'walk' })
      expect(afterDelete.value.songIds).toEqual(['fern', 'canopy'])
      const reordered = await f.invoke('playlist.update', { id: 'walk', expectedRevision: afterDelete.revision, expectedMembersRevision: afterDelete.membersRevision, patch: { songIds: ['canopy', 'fern'] } })
      expect((await f.invoke('playlist.read', { id: 'walk' })).value.songIds).toEqual(['canopy', 'fern'])
      const noOp = await f.invoke('playlist.update', { id: 'walk', expectedRevision: reordered.revision, expectedMembersRevision: reordered.membersRevision, patch: { songIds: ['canopy', 'fern'] } })
      expect(noOp.revision).toBe(reordered.revision)
      expect(noOp.membersRevision).toBe(reordered.membersRevision)
    } finally { await f.dispose() }
  })

  it('reports unknown tracks, playlists and artists and invalid input as not applied before any write', async () => {
    const f = fixture({ datasets: { 'nausicaa.music/tracks': ['fern', 'moss'].map(track), 'nausicaa.music/playlists': [{ id: 'walk', name: 'Walk' }] } })
    try {
      const refused = (code: string) => ({ code, outcome: 'not-applied', retryable: false })
      const saved = () => structuredClone([...f.datasets.entries()].filter(([, rows]) => rows.length))
      const before = saved()
      await expect(f.run('track.update', { id: 'missing', expectedRevision: 0, patch: { title: 'Gone' } })).rejects.toMatchObject(refused('NOT_FOUND'))
      await expect(f.run('track.update', { id: '../Music/fern.mp3', expectedRevision: 7, patch: { title: 'Gone' } })).rejects.toMatchObject(refused('NOT_FOUND'))
      await expect(f.run('track.delete', { id: 'missing', expectedRevision: 0 })).rejects.toMatchObject(refused('NOT_FOUND'))
      await expect(f.run('playlist.delete', { id: 'missing', expectedRevision: 3, expectedMembersRevision: 3 })).rejects.toMatchObject(refused('NOT_FOUND'))
      await expect(f.run('playlist.update', { id: 'missing', expectedRevision: 0, expectedMembersRevision: 0, patch: { name: 'Gone' } })).rejects.toMatchObject(refused('NOT_FOUND'))
      await expect(f.run('artist.update', { id: 'missing', expectedRevision: 0, expectedAliasesRevision: 0, patch: { bio: 'Gone' } })).rejects.toMatchObject(refused('NOT_FOUND'))
      await expect(f.run('track.update', { id: 'fern', expectedRevision: 0, patch: { title: ' ' } })).rejects.toMatchObject(refused('INVALID_INPUT'))
      await expect(f.run('track.update', { id: 'fern', expectedRevision: -1, patch: {} })).rejects.toMatchObject(refused('INVALID_INPUT'))
      const walk = await f.invoke('playlist.read', { id: 'walk' })
      await expect(f.run('playlist.create', { id: 'walk', name: 'Again', expectedRevision: walk.revision, expectedMembersRevision: walk.membersRevision })).rejects.toMatchObject(refused('ALREADY_EXISTS'))
      await expect(f.run('playback.start', { ids: ['missing'], index: 0 })).rejects.toMatchObject(refused('NOT_FOUND'))
      await expect(f.run('playback.start', { ids: ['../../etc/passwd'], index: 0 })).rejects.toMatchObject(refused('NOT_FOUND'))
      await expect(f.run('playback.add', { ids: ['fern', 'missing'], where: 'end' })).rejects.toMatchObject(refused('NOT_FOUND'))
      await expect(f.run('playback.seek', { value: -1 })).rejects.toMatchObject(refused('INVALID_INPUT'))
      expect(saved()).toEqual(before)
      expect((await f.run('playback.snapshot', {}) as { queue: unknown[] }).queue).toEqual([])
    } finally { await f.dispose() }
  })

  it('restores a deleted track with its original identity and refuses an occupied id or file as not applied', async () => {
    const full = { id: 'moss', file: 'Music/moss.mp3', title: 'Moss', artist: 'Forest', artists: null, album: null, duration: 12.5, favorite: true, addedAt: '2024-02-03T04:05:06.000Z', details: { genre: 'Ambient äöü', edited: true } }
    const f = fixture({ datasets: { 'nausicaa.music/tracks': [track('fern'), full], 'nausicaa.music/playlists': [{ id: 'walk', name: 'Walk' }], 'nausicaa.music/playlist_tracks': [{ playlistId: 'walk', trackId: 'fern', position: 0 }, { playlistId: 'walk', trackId: 'moss', position: 1 }] } })
    try {
      const before = await f.invoke('track.read', { id: 'moss' })
      await f.invoke('track.delete', { id: 'moss', expectedRevision: before.revision })
      const gone = await f.invoke('track.read', { id: 'moss' })
      expect(gone.value).toBeNull()
      await f.invoke('track.restore', { value: { ...full, id: 'other', addedAt: null }, expectedRevision: (await f.invoke('track.read', { id: 'other' })).revision })
      await expect(f.invoke('track.restore', { value: full, expectedRevision: gone.revision })).rejects.toMatchObject({ code: 'TRACK_FILE_IN_USE', outcome: 'not-applied' })
      const other = await f.invoke('track.read', { id: 'other' })
      await f.invoke('track.delete', { id: 'other', expectedRevision: other.revision })
      await expect(f.invoke('track.restore', { value: full, expectedRevision: gone.revision + 100 })).rejects.toMatchObject({ code: 'REVISION_CONFLICT', outcome: 'not-applied' })
      const current = await f.invoke('track.read', { id: 'moss' })
      const restored = await f.invoke('track.restore', { value: full, expectedRevision: current.revision })
      expect(restored.value).toEqual(full)
      expect(await f.invoke('track.read', { id: 'moss' })).toEqual({ value: full, revision: restored.revision })
      expect(f.datasets.get('nausicaa.music/tracks')?.find(row => row.id === 'moss')).toEqual(full)
      await expect(f.invoke('track.restore', { value: { ...full, file: 'Music/elsewhere.mp3' }, expectedRevision: restored.revision })).rejects.toMatchObject({ code: 'TRACK_EXISTS', outcome: 'not-applied' })
      const walk = await f.invoke('playlist.read', { id: 'walk' })
      expect(walk.value.songIds).toEqual(['fern'])
      await f.invoke('playlist.update', { id: 'walk', expectedRevision: walk.revision, expectedMembersRevision: walk.membersRevision, patch: { songIds: ['fern', 'moss'] } })
      expect(f.datasets.get('nausicaa.music/playlist_tracks')).toEqual([{ playlistId: 'walk', trackId: 'fern', position: 0 }, { playlistId: 'walk', trackId: 'moss', position: 1 }])
      for (const value of [{ ...full, addedAt: undefined }, { ...full, duration: -1 }, { ...full, file: '../outside.mp3' }]) await expect(f.run('track.restore', { value, expectedRevision: restored.revision })).rejects.toThrow()
    } finally { await f.dispose() }
  })

  it('undoes an artist merge exactly and refuses as not applied when the source exists or the target changed', async () => {
    const f = fixture({ datasets: {
      'nausicaa.music/artists': [{ id: 'source', name: 'Source', image: 'source.png', bio: 'Source biography' }, { id: 'target', name: 'Target', image: 'target.png', bio: null }],
      'nausicaa.music/artist_aliases': [{ artistId: 'source', alias: 'Original name' }, { artistId: 'target', alias: 'Existing alias' }]
    }, indexEntries: [] })
    const sorted = (rows?: Array<Record<string, unknown>>) => [...(rows ?? [])].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    try {
      const artists = sorted(f.datasets.get('nausicaa.music/artists')), aliases = sorted(f.datasets.get('nausicaa.music/artist_aliases'))
      const source = await f.invoke('artist.read', { id: 'source' }), target = await f.invoke('artist.read', { id: 'target' })
      const merged = await f.invoke('artist.merge', { sourceId: 'source', targetId: 'target', expectedSourceRevision: source.revision, expectedTargetRevision: target.revision, expectedAliasesRevision: target.aliasesRevision })
      const gone = await f.invoke('artist.read', { id: 'source' })
      const input = { source: source.value, target: target.value, expectedSourceRevision: gone.revision, expectedTargetRevision: merged.revision, expectedAliasesRevision: merged.aliasesRevision }
      await expect(f.invoke('artist.unmerge', { ...input, target: { ...target.value, bio: 'Edited later' } })).rejects.toMatchObject({ code: 'ARTIST_MERGE_CHANGED', outcome: 'not-applied' })
      await expect(f.invoke('artist.unmerge', { ...input, expectedAliasesRevision: input.expectedAliasesRevision + 1 })).rejects.toMatchObject({ code: 'REVISION_CONFLICT', outcome: 'not-applied' })
      const restored = await f.invoke('artist.unmerge', input)
      expect(restored).toMatchObject({ source: source.value, target: target.value })
      expect((await f.invoke('artist.read', { id: 'source' })).value).toEqual(source.value)
      expect((await f.invoke('artist.read', { id: 'target' })).value).toEqual(target.value)
      expect(sorted(f.datasets.get('nausicaa.music/artists'))).toEqual(artists)
      expect(sorted(f.datasets.get('nausicaa.music/artist_aliases'))).toEqual(aliases)
      const again = await f.invoke('artist.read', { id: 'source' }), current = await f.invoke('artist.read', { id: 'target' })
      await expect(f.invoke('artist.unmerge', { ...input, expectedSourceRevision: again.revision, expectedTargetRevision: current.revision, expectedAliasesRevision: current.aliasesRevision })).rejects.toMatchObject({ code: 'ARTIST_EXISTS', outcome: 'not-applied' })
      await expect(f.run('artist.unmerge', { ...input, target: source.value })).rejects.toThrow()
    } finally { await f.dispose() }
  })

  it('reads embedded metadata while preserving edits, moved media, playlists and history on rescan', async () => {
    const manual = { ...track('fern'), title: 'My title', details: { lyrics: 'My lyrics', edited: true } }
    const f = fixture({ datasets: {
      'nausicaa.music/tracks': [manual, { ...track('moss'), file: 'Music/moved.mp3' }, track('lost')],
      'nausicaa.music/playlists': [{ id: 'walk', name: 'Walk' }],
      'nausicaa.music/playlist_tracks': [{ playlistId: 'walk', trackId: 'fern', position: 0 }],
      'nausicaa.music/play_events': [{ id: 'played', songId: 'fern', playedAt: '2026-09-29T10:00:00.000Z' }]
    }, indexEntries: ['Music/fern.mp3', 'Music/Archive/moved.mp3', 'Archive/lost.mp3', 'Music/new.mp3'].map(asset) })
    try {
      const initial = await f.invoke('library.list', { kind: 'tracks' })
      const result = await f.invoke('library.rescan', { expectedRevision: initial.revision })
      expect(result).toMatchObject({ added: 1, healed: 1, updated: 1, missing: ['lost'] })
      expect((await f.invoke('track.read', { id: 'fern' })).value).toEqual(manual)
      expect((await f.invoke('track.read', { id: 'moss' })).value.file).toBe('Music/Archive/moved.mp3')
      expect(f.metadata.mock.calls).toEqual([['Music/new.mp3']])
      expect(f.datasets.get('nausicaa.music/tracks')).toEqual(expect.arrayContaining([expect.objectContaining({ file: 'Music/new.mp3', title: 'Embedded title', artist: 'Embedded artist', album: 'Embedded album' })]))
      expect((await f.invoke('playlist.read', { id: 'walk' })).value.songIds).toEqual(['fern'])
      expect(f.datasets.get('nausicaa.music/play_events')).toEqual([{ id: 'played', songId: 'fern', playedAt: '2026-09-29T10:00:00.000Z' }])
    } finally { await f.dispose() }
  })

  it('adds a file whose tags cannot be read under its file name and still adds the rest', async () => {
    const f = fixture({ datasets: { 'nausicaa.music/tracks': [] }, indexEntries: ['Music/slow_talk--host.mkv', 'Music/new.mp3'].map(asset) })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    f.metadata.mockImplementation(async (path: string) => {
      if (path.endsWith('.mkv')) throw new Error('Plugin UI request timed out')
      return { title: 'Embedded title', artist: 'Embedded artist', album: 'Embedded album' }
    })
    try {
      const initial = await f.invoke('library.list', { kind: 'tracks' })
      expect(await f.invoke('library.rescan', { expectedRevision: initial.revision })).toMatchObject({ added: 2 })
      expect(f.datasets.get('nausicaa.music/tracks')).toEqual(expect.arrayContaining([
        expect.objectContaining({ file: 'Music/slow_talk--host.mkv', title: 'Slow Talk' }),
        expect.objectContaining({ file: 'Music/new.mp3', title: 'Embedded title' })
      ]))
      expect(warn).toHaveBeenCalledOnce()
    } finally { warn.mockRestore(); await f.dispose() }
  })

  it('reads a tag-less track once and leaves rows that did not change alone', async () => {
    const song = { ...track('Fern'), title: 'Fern', artist: '', addedAt: '2026-01-01T00:00:00.000Z' }
    const f = fixture({ datasets: { 'nausicaa.music/tracks': [song] }, indexEntries: [asset('Music/Fern.mp3')] })
    f.metadata.mockImplementation(async () => ({ title: null, artist: null, album: null }) as unknown as Awaited<ReturnType<typeof f.metadata>>)
    try {
      const first = await f.invoke('library.list', { kind: 'tracks' })
      expect(await f.invoke('library.rescan', { expectedRevision: first.revision })).toMatchObject({ updated: 0, revision: first.revision })
      expect(await f.invoke('library.rescan', { expectedRevision: first.revision })).toMatchObject({ updated: 0, revision: first.revision })
      expect(f.metadata).toHaveBeenCalledOnce()
    } finally { await f.dispose() }
  })

  it('uses the admitted owner and cancels before committing metadata gathered asynchronously', async () => {
    const f = fixture(), other = fixture({ datasets: { 'nausicaa.music/tracks': [track('other')] }, indexEntries: [asset('Music/other.mp3'), asset('Music/new.mp3')] })
    const controller = new AbortController()
    let release!: () => void
    const entered = new Promise<void>(resolve => {
      other.metadata.mockImplementationOnce(async () => { resolve(); await new Promise<void>(done => { release = done }); return { title: 'Late', artist: 'Late', album: 'Late' } })
    })
    try {
      const observed = await f.invoke('library.list', { kind: 'tracks' }, other.api)
      expect(observed.rows.map((value: { id: string }) => value.id)).toEqual(['other'])
      const result = f.invoke('library.rescan', { expectedRevision: observed.revision }, other.api, controller.signal)
      const rejected = expect(result).rejects.toThrow('cancelled')
      await entered
      controller.abort(new Error('cancelled'))
      release()
      await rejected
      expect(other.datasets.get('nausicaa.music/tracks')).toEqual([track('other')])
      expect(f.datasets.get('nausicaa.music/tracks')).toEqual(['fern', 'moss', 'canopy'].map(track))
      expect(f.metadata).not.toHaveBeenCalled()
    } finally { release?.(); await f.dispose(); await other.dispose() }
  })
})

describe('what an approval of a backend command is tied to', () => {
  const changing = BACKEND_COMMANDS.filter(({ sideEffect }) => sideEffect !== 'read')
  const library = () => fixture({ datasets: {
    'nausicaa.music/tracks': ['fern', 'moss', 'canopy'].map(track),
    'nausicaa.music/playlists': [{ id: 'walk', name: 'Walk' }, { id: 'rest', name: 'Rest' }],
    'nausicaa.music/playlist_tracks': [{ playlistId: 'walk', trackId: 'fern', position: 0 }],
    'nausicaa.music/artists': ['source', 'target', 'other'].map(id => ({ id, name: id })),
    'nausicaa.music/artist_aliases': [{ artistId: 'source', alias: 'Original' }]
  } })

  it('answers every changing command with what it would act on, and changes nothing', async () => {
    expect(changing).toHaveLength(29)
    const f = library()
    try {
      await f.run('playback.start', { ids: ['fern', 'moss'], index: 0 })
      const before = structuredClone([...f.datasets]), playing = await f.run('playback.snapshot', {})
      for (const { id } of changing) {
        expect(inputOf(id)(INPUTS[id] ?? {}), `${id}: ${JSON.stringify(inputOf(id).errors)}`).toBe(true)
        const said = await f.revision(id, INPUTS[id] ?? {})
        expect(said, id).not.toBeNull()
        expect(JSON.stringify(said).length, id).toBeLessThanOrEqual(8192)
        expect(await f.revision(id, INPUTS[id] ?? {}), id).toEqual(said)
      }
      expect([...f.datasets]).toEqual(before)
      expect(await f.run('playback.snapshot', {})).toMatchObject({ current: (playing as { current: object }).current, playing: true })
    } finally { await f.dispose() }
  })

  it('names exactly the revisions a library command asks for, so an approved run is the one that was shown', async () => {
    const f = library()
    try {
      for (const { id } of changing) {
        const required = (command(id) as { revisionRequirements?: { argument: string }[] }).revisionRequirements ?? []
        if (required.length < 2) continue
        const said = await f.revision(id, INPUTS[id])
        expect(Object.keys(said as object).sort(), id).toEqual(required.map(({ argument }) => argument).sort())
      }
      const shown = await f.revision('playlist.update', { id: 'walk' }) as object
      await f.invoke('playlist.update', { id: 'walk', ...shown, patch: { name: 'Long walk' } })
      await expect(f.run('playlist.update', { id: 'walk', ...shown, patch: { name: 'Late' } })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
      await f.invoke('track.delete', { id: 'moss', expectedRevision: await f.revision('track.delete', { id: 'moss' }) })
      await f.invoke('artist.merge', { sourceId: 'source', targetId: 'target', ...await f.revision('artist.merge', { sourceId: 'source', targetId: 'target' }) as object })
      await f.invoke('library.rescan', { expectedRevision: await f.revision('library.rescan', {}) })
    } finally { await f.dispose() }
  })

  it('changes with the song and the queue a playback command acts on, and not with the clock', async () => {
    const f = library()
    try {
      await f.run('playback.start', { ids: ['fern', 'moss'], index: 0 })
      const of = async () => Object.fromEntries(await Promise.all(['next', 'clear', 'seek', 'pause', 'volume'].map(async type => [type, await f.revision(`playback.${type}`, { value: 1 })] as const)))
      const first = await of()
      await f.run('playback.seek', { value: 42 })
      expect(await of()).toEqual(first)
      await f.run('playback.add', { ids: ['canopy'], where: 'end' })
      const longer = await of()
      expect(longer).toMatchObject({ seek: first.seek, pause: first.pause, volume: first.volume })
      expect(longer.next).not.toEqual(first.next)
      expect(longer.clear).not.toEqual(first.clear)
      await f.run('playback.pause', {})
      await f.run('playback.volume', { value: 0.3 })
      const quiet = await of()
      expect(quiet.pause).not.toEqual(longer.pause)
      expect(quiet.volume).toEqual({ volume: 0.3 })
      await f.run('playback.next', {})
      expect((await of()).seek).not.toEqual(first.seek)
    } finally { await f.dispose() }
  })
})
