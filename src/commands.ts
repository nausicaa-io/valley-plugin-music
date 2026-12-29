/**
 * The handlers of Music's view commands. `ui.commands` in config.json declares each command with its words, its schemas
 * and its effect, and names these exports: the run, the revision an approval is tied to, the preview, and the text the
 * command line prints. The handlers read the live store and call its public methods. Playback and queue commands execute;
 * library and playlist commands write, and answer how to take the change back.
 */
import { normalizeRelPath } from '@valley/plugin-sdk/paths'
import { getStore, type MusicStore, type MusicSnapshot } from './store'
import { playbackPosition } from './playback'
import { libraryCredits, resolveArtist, trackArtists, tracksForArtist } from './artists'
import { api } from './runtime'
import { shortRevision } from './revision'
import type { Artist, Playlist, RepeatMode, Track } from './types'

type Input = Record<string, unknown>
/** What a write answers beside its value. */
export interface Undoable<T> { value: T; revert: { label: string; run: () => Promise<void> } | null }
type Answered<O> = Awaited<O> extends { value: infer V; revert: unknown } ? V : Awaited<O>

export interface CommandHandlers<I, O> {
  parse?: (input: Input) => I
  revision?: (input: I) => unknown
  preview?: (input: I) => unknown
  run: (input: I) => O
  text?: (value: Answered<O>) => string
}

const missing = (): never => { throw new Error('This Music command has no such handler') }

/** The four exports of one command; each parses its input, so all of them see the same one. */
export function command<I, O>({ parse = () => undefined as I, revision, preview, run, text }: CommandHandlers<I, O>) {
  const read = (input: unknown): I => parse(input && typeof input === 'object' ? input as Input : {})
  return {
    run: (input?: unknown): O => run(read(input)),
    revision: (input?: unknown): unknown => revision ? shortRevision(revision(read(input))) : missing(),
    preview: (input?: unknown): unknown => preview ? preview(read(input)) : missing(),
    text: (value: unknown): string => text ? text(value as Answered<O>) : missing()
  }
}

export const refused = (code: string, message: string): Error => Object.assign(new Error(message), { code, outcome: 'not-applied' as const, retryable: false })

export function live(): MusicStore {
  const store = getStore()
  if (!store) throw refused('NOT_READY', 'Music store is not ready.')
  return store
}

const asStr = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v))
const asInt = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? Math.trunc(v) : NaN
  return Number.isFinite(n) ? n : undefined
}

const SONG_LIMIT = 80
const ARTIST_LIMIT = 120
const PLAYLIST_LIMIT = 80

function fmtTime(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function describe(track: Track): string {
  return track.artist ? `${track.title} — ${track.artist}` : track.title
}

interface ArtistSummary {
  artist: string
  count: number
}

interface MusicSearchResult {
  query: string
  tracks: Track[]
  artists: ArtistSummary[]
  playlists: Playlist[]
}

/** Substring match on title/artist, ranked title-prefix → title-substring → artist. */
function rankTracks(tracks: Track[], query: string): Track[] {
  if (!query) return tracks.map((t) => ({ t, key: describe(t) })).sort((a, b) => a.key.localeCompare(b.key)).map((x) => x.t)
  const q = query.toLowerCase()
  return tracks
    .map((t) => {
      const titleIdx = t.title.toLowerCase().indexOf(q)
      const artistIdx = (t.artist ?? '').toLowerCase().indexOf(q)
      if (titleIdx === -1 && artistIdx === -1) return null
      const score = titleIdx === 0 ? 0 : titleIdx > 0 ? 1 : 2
      return { t, score, pos: titleIdx === -1 ? 9999 : titleIdx }
    })
    .filter((x): x is { t: Track; score: number; pos: number } => x !== null)
    .sort((a, b) => a.score - b.score || a.pos - b.pos || a.t.title.localeCompare(b.t.title))
    .map((x) => x.t)
}

function rankPlaylists(playlists: Playlist[], query: string): Playlist[] {
  if (!query) return [...playlists].sort((a, b) => a.name.localeCompare(b.name))
  const q = query.toLowerCase()
  return playlists
    .map((p) => {
      const pos = p.name.toLowerCase().indexOf(q)
      return pos === -1 ? null : { p, pos }
    })
    .filter((x): x is { p: Playlist; pos: number } => x !== null)
    .sort((a, b) => a.pos - b.pos || a.p.name.localeCompare(b.p.name))
    .map((x) => x.p)
}

function artistsFor(tracks: Track[], query = ''): ArtistSummary[] {
  const q = query.toLowerCase()
  const counts = new Map<string, number>()
  for (const names of libraryCredits(tracks).names) {
    for (const artist of names) {
      if (q && !artist.toLowerCase().includes(q)) continue
      counts.set(artist, (counts.get(artist) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .map(([artist, count]) => ({ artist, count }))
    .sort((a, b) => a.artist.localeCompare(b.artist))
}

function searchLibrary(snap: MusicSnapshot, query: string): MusicSearchResult {
  return {
    query,
    tracks: rankTracks(snap.tracks, query).slice(0, SONG_LIMIT),
    artists: artistsFor(snap.tracks, query).slice(0, ARTIST_LIMIT),
    playlists: rankPlaylists(snap.playlists, query).slice(0, PLAYLIST_LIMIT)
  }
}

function formatTracks(tracks: Track[]): string {
  if (tracks.length === 0) return 'No songs found.'
  return [`${tracks.length} song${tracks.length === 1 ? '' : 's'}:`, ...tracks.map((t) => `  ${describe(t)}  [${t.id}]`)].join('\n')
}

function formatArtists(artists: ArtistSummary[]): string {
  if (artists.length === 0) return 'No artists found.'
  return artists.map((a) => `  ${a.artist} (${a.count} song${a.count === 1 ? '' : 's'})`).join('\n')
}

function formatPlaylists(playlists: Playlist[]): string {
  if (playlists.length === 0) return 'No playlists.'
  const snap = live().getSnapshot()
  return playlists
    .map((p) => {
      const count = snap.playlistTracks[p.id]?.length ?? p.songIds.length
      return `  ${p.name} (${count} track${count === 1 ? '' : 's'})  [${p.id}]`
    })
    .join('\n')
}

function formatSearch(result: MusicSearchResult): string {
  const lines = [`Search${result.query ? ` "${result.query}"` : ''}:`]
  lines.push(`Songs: ${result.tracks.length}`)
  for (const track of result.tracks.slice(0, 10)) lines.push(`  ${describe(track)}  [${track.id}]`)
  lines.push(`Artists: ${result.artists.length}`)
  for (const artist of result.artists.slice(0, 10)) {
    lines.push(`  ${artist.artist} (${artist.count} song${artist.count === 1 ? '' : 's'})`)
  }
  lines.push(`Playlists: ${result.playlists.length}`)
  for (const playlist of result.playlists.slice(0, 10)) lines.push(`  ${playlist.name}  [${playlist.id}]`)
  return lines.join('\n')
}

function playlistName(snap: MusicSnapshot, id: string | null): string | null {
  if (!id) return null
  return snap.playlists.find((p) => p.id === id)?.name ?? null
}

type PlaylistAction = 'play' | 'shuffle' | 'next' | 'last'

interface PlaylistActionResult {
  action: PlaylistAction
  playlist: Playlist
  count: number
  started?: Track
}

/** A name the command cannot do without. */
const named = (usage: string) => (input: Input): { name: string } => {
  const name = asStr(input.name).trim()
  if (!name) throw refused('INVALID_INPUT', usage)
  return { name }
}

const titled = (usage: string) => (input: Input): { title: string; exact: boolean } => {
  const title = asStr(input.title ?? input.query).trim()
  if (!title) throw refused('INVALID_INPUT', usage)
  return { title, exact: input.exact === true }
}

const searched = (input: Input): { search: string } => ({ search: asStr(input.search).trim() })

function findPlaylist(snap: MusicSnapshot, name: string): Playlist {
  const byId = snap.playlists.find((item) => item.id === name)
  if (byId) return byId
  const q = name.toLowerCase()
  const matches = snap.playlists
    .filter((p) => p.name.toLowerCase().includes(q))
    .sort((a, b) => a.name.toLowerCase().indexOf(q) - b.name.toLowerCase().indexOf(q))
  if (matches.length === 0) throw refused('NOT_FOUND', `No playlist matching "${name}".`)
  const exact = matches.filter((item) => item.name.toLowerCase() === q)
  if (exact.length === 1) return exact[0]
  if (matches.length > 1) throw refused('AMBIGUOUS_TARGET', `Ambiguous playlist; use one of these IDs: ${matches.map((item) => item.id).join(', ')}`)
  return matches[0]
}

function findTrack(snap: MusicSnapshot, query: string, exact = false): Track {
  const byId = snap.tracks.find((item) => item.id === query)
  if (byId) return byId
  const byPath = snap.tracks.filter((item) => item.file === query)
  if (byPath.length === 1) return byPath[0]
  if (byPath.length > 1) throw refused('AMBIGUOUS_TARGET', `Ambiguous track path; use one of these IDs: ${byPath.map((item) => item.id).join(', ')}`)
  const matches = exact
    ? snap.tracks.filter((t) => t.title.toLowerCase() === query.toLowerCase())
    : rankTracks(snap.tracks, query)
  if (matches.length === 0) throw refused('NOT_FOUND', `No track matching "${query}".`)
  const exactMatches = matches.filter((item) => item.title.toLowerCase() === query.toLowerCase())
  if (exactMatches.length === 1) return exactMatches[0]
  if (matches.length > 1) throw refused('AMBIGUOUS_TARGET', `Ambiguous track; use one of these IDs: ${matches.map((item) => item.id).join(', ')}`)
  return matches[0]
}

const namedTrack = (title: string, exact: boolean): Track => findTrack(live().getSnapshot(), title, exact)
const namedPlaylist = (name: string): Playlist => findPlaylist(live().getSnapshot(), name)

function trackIdentity(track: Track | null): { id: string; file: string } | null {
  return track ? { id: track.id, file: track.file } : null
}

function queueSelection(snap: MusicSnapshot, title: string, index?: number): { track: Track; position: number } {
  const entries = snap.upNext.map((track, position) => ({ track, position: position + 1 }))
  if (!entries.length) throw refused('NOT_FOUND', 'Queue is empty.')
  if (index !== undefined) {
    const selected = entries[index - 1]
    if (!Number.isInteger(index) || !selected) throw refused('NOT_FOUND', `No queued track at position ${index}. Use music queue to see available positions.`)
    return selected
  }
  const byId = entries.filter(({ track }) => track.id === title)
  const direct = byId.length ? byId : entries.filter(({ track }) => track.file === title)
  const exact = entries.filter(({ track }) => track.title.toLowerCase() === title.toLowerCase())
  const matches = direct.length ? direct : exact.length ? exact : entries.filter(({ track }) => rankTracks([track], title).length > 0)
  if (!matches.length) throw refused('NOT_FOUND', `"${title}" is not in the queue. Use music queue to see track IDs and positions.`)
  if (matches.length > 1) throw refused('AMBIGUOUS_TARGET', `Ambiguous queued track; use --index with one of these positions: ${matches.map(({ track, position }) => `${position} [${track.id}]`).join(', ')}`)
  return matches[0]
}

function playbackIdentity(): { track: { id: string; file: string } | null; playing: boolean } {
  const snap = live().getSnapshot()
  return { track: trackIdentity(snap.currentTrack), playing: snap.isPlaying }
}

const queueIdentity = (): string[] => live().getSnapshot().upNext.map((track) => track.id)

function playlistIdentity(name: string): { id: string; songIds: string[]; tracks: ({ id: string; file: string } | null)[] } {
  const snap = live().getSnapshot(), playlist = findPlaylist(snap, name)
  return { id: playlist.id, songIds: playlist.songIds, tracks: (snap.playlistTracks[playlist.id] ?? []).map(trackIdentity) }
}

function playlistSongs(name: string): { id: string; songIds: string[] } {
  const playlist = namedPlaylist(name)
  return { id: playlist.id, songIds: [...playlist.songIds] }
}

function playlistActionPreview(name: string, action: PlaylistAction): { action: PlaylistAction; playlist: Playlist; count: number } {
  const snap = live().getSnapshot(), target = playablePlaylist(snap, findPlaylist(snap, name))
  return { action, playlist: target.playlist, count: target.tracks.length }
}

function deletedTrackTarget(id: string): { track: Track; playlists: Playlist[] } {
  const snap = live().getSnapshot(), track = snap.tracks.find((item) => item.id === id)
  if (!track) throw refused('NOT_FOUND', 'Track no longer exists. Use music songs to select an available track ID.')
  return { track, playlists: snap.playlists.filter((playlist) => playlist.songIds.includes(id)) }
}

function artistTarget(id: string): Artist {
  const artist = live().getSnapshot().artists.find((item) => item.id === id)
  if (!artist) throw refused('NOT_FOUND', 'Artist no longer exists. Use music library-query with kind artists to select an available artist ID.')
  return artist
}

function mediaTrack(path: string): Track {
  const matches = live().getSnapshot().tracks.filter((track) => normalizeRelPath(track.file) === path)
  if (!matches.length) throw refused('NOT_FOUND', `No song in the library for "${path}".`)
  if (matches.length > 1) throw refused('AMBIGUOUS_TARGET', `Ambiguous media path; use music play with one of these track IDs: ${matches.map((track) => track.id).join(', ')}`)
  return matches[0]
}

function favoriteTarget(title: string, exact: boolean): { track: Track; favorite: boolean } {
  const snap = live().getSnapshot(), track = title ? findTrack(snap, title, exact) : snap.currentTrack
  if (!track) throw refused('NOT_FOUND', 'No track to favorite (nothing playing and no title given).')
  return { track, favorite: snap.favorites.has(track.id) }
}

function playablePlaylist(snap: MusicSnapshot, playlist: Playlist): { playlist: Playlist; tracks: Track[] } {
  const tracks = snap.playlistTracks[playlist.id] ?? []
  if (tracks.length === 0) throw refused('NOT_FOUND', `Playlist "${playlist.name}" has no playable tracks.`)
  return { playlist, tracks }
}

function selectedPlaylist(store: MusicStore): { playlist: Playlist; tracks: Track[] } {
  const target = store.getFocusedPlaylist()
  if (!target) throw refused('NOT_FOUND', 'No selected playlist. Open or right-click a playlist first.')
  if (target.tracks.length === 0) {
    throw refused('NOT_FOUND', `Playlist "${target.playlist.name}" has no playable tracks.`)
  }
  return target
}

async function runPlaylistAction(
  store: MusicStore,
  target: { playlist: Playlist; tracks: Track[] },
  action: PlaylistAction,
  index = 0
): Promise<PlaylistActionResult> {
  const { playlist, tracks } = target
  if (action === 'play') {
    const at = Math.min(Math.max(index, 0), tracks.length - 1)
    store.playQueue(tracks, at, playlist.id)
    await executed(store, undefined)
    return { action, playlist, count: tracks.length, started: store.getSnapshot().currentTrack ?? tracks[at] }
  }
  if (action === 'shuffle') {
    store.playShuffledQueue(tracks, playlist.id, index)
    await executed(store, undefined)
    return { action, playlist, count: tracks.length, started: store.getSnapshot().currentTrack ?? tracks[0] }
  }
  store.setFocusedPlaylist(playlist.id)
  store.addTracksToQueue(tracks, action === 'next' ? 'next' : 'end')
  await executed(store, undefined)
  return { action, playlist, count: tracks.length }
}

function formatPlaylistAction(v: PlaylistActionResult): string {
  if (v.action === 'play') {
    return `Playing playlist "${v.playlist.name}" (${v.count} tracks) from ${describe(v.started!)}`
  }
  if (v.action === 'shuffle') {
    return `Shuffling playlist "${v.playlist.name}" (${v.count} tracks) from ${describe(v.started!)}`
  }
  return `Queued playlist "${v.playlist.name}" ${v.action === 'next' ? 'next' : 'last'} (${v.count} tracks).`
}

async function executed<T>(store: MusicStore, value: T | (() => T)): Promise<T> {
  if (!(await store.flushPersistence())) throw store.playbackFailureError()
  return typeof value === 'function' ? (value as () => T)() : value
}

// ---- Playing songs and playlists ------------------------------------------

export const { run: playCommand, revision: playRevision, preview: playPreview, text: playText } = command({
  parse: titled('Usage: music play "<title>" [--exact]'),
  revision: ({ title, exact }) => trackIdentity(namedTrack(title, exact)),
  preview: ({ title, exact }) => ({ action: 'play', track: namedTrack(title, exact) }),
  run: async ({ title, exact }) => {
    const store = live()
    const snap = store.getSnapshot()
    const selected = findTrack(snap, title, exact)
    const matches = exact
      ? snap.tracks.filter((t) => t.title.toLowerCase() === title.toLowerCase())
      : rankTracks(snap.tracks, title)
    store.playTrack(selected)
    return executed(store, { played: true, track: selected, alternatives: matches.filter((track) => track.id !== selected.id) })
  },
  text: (v) => {
    const n = v.alternatives.length
    return `Now playing: ${describe(v.track)}${n ? ` (+${n} other match${n === 1 ? '' : 'es'})` : ''}`
  }
})

export const { run: playlistCommand, revision: playlistRevision, preview: playlistPreview, text: playlistText } = command({
  parse: (input) => ({ ...named('Usage: music playlist "<name>" [--shuffle] [--index N]')(input), shuffle: input.shuffle === true, index: asInt(input.index) ?? 0 }),
  revision: ({ name }) => playlistIdentity(name),
  preview: ({ name, shuffle, index }) => ({ ...playlistActionPreview(name, shuffle ? 'shuffle' : 'play'), index }),
  run: async ({ name, shuffle, index }) => {
    const store = live(), snap = store.getSnapshot()
    return runPlaylistAction(store, playablePlaylist(snap, findPlaylist(snap, name)), shuffle ? 'shuffle' : 'play', index)
  },
  text: formatPlaylistAction
})

const namedPlaylistCommand = (action: PlaylistAction) => command({
  parse: named(`Usage: music playlist-${action} "<name>"`),
  revision: ({ name }) => playlistIdentity(name),
  preview: ({ name }) => playlistActionPreview(name, action),
  run: async ({ name }) => {
    const store = live(), snap = store.getSnapshot()
    return runPlaylistAction(store, playablePlaylist(snap, findPlaylist(snap, name)), action)
  },
  text: formatPlaylistAction
})
export const { run: playlistShuffleCommand, revision: playlistShuffleRevision, preview: playlistShufflePreview, text: playlistShuffleText } = namedPlaylistCommand('shuffle')
export const { run: playlistNextCommand, revision: playlistNextRevision, preview: playlistNextPreview, text: playlistNextText } = namedPlaylistCommand('next')
export const { run: playlistLastCommand, revision: playlistLastRevision, preview: playlistLastPreview, text: playlistLastText } = namedPlaylistCommand('last')

const selectedPlaylistCommand = (action: PlaylistAction) => command({
  revision: () => playlistIdentity(selectedPlaylist(live()).playlist.id),
  preview: () => playlistActionPreview(selectedPlaylist(live()).playlist.id, action),
  run: async () => {
    const store = live()
    return runPlaylistAction(store, selectedPlaylist(store), action)
  },
  text: formatPlaylistAction
})
export const { run: selectedPlaylistPlayCommand, revision: selectedPlaylistPlayRevision, preview: selectedPlaylistPlayPreview, text: selectedPlaylistPlayText } = selectedPlaylistCommand('play')
export const { run: selectedPlaylistShuffleCommand, revision: selectedPlaylistShuffleRevision, preview: selectedPlaylistShufflePreview, text: selectedPlaylistShuffleText } = selectedPlaylistCommand('shuffle')
export const { run: selectedPlaylistNextCommand, revision: selectedPlaylistNextRevision, preview: selectedPlaylistNextPreview, text: selectedPlaylistNextText } = selectedPlaylistCommand('next')
export const { run: selectedPlaylistLastCommand, revision: selectedPlaylistLastRevision, preview: selectedPlaylistLastPreview, text: selectedPlaylistLastText } = selectedPlaylistCommand('last')

// ---- Editing playlists ----------------------------------------------------

export const { run: createPlaylistCommand, revision: createPlaylistRevision, preview: createPlaylistPreview, text: createPlaylistText } = command({
  parse: named('Usage: music create-playlist "<name>"'),
  revision: ({ name }) => live().getSnapshot().playlists.filter((playlist) => playlist.name.toLowerCase() === name.toLowerCase()).map((playlist) => playlist.id).sort(),
  preview: ({ name }) => ({ action: 'create-playlist', name }),
  run: async ({ name }): Promise<Undoable<{ playlist: Playlist }>> => {
    const store = live()
    const id = await store.createPlaylist(name)
    if (!id) throw refused('INVALID_INPUT', 'Playlist name is required.')
    const playlist = store.getSnapshot().playlists.find((p) => p.id === id)
    if (!playlist) throw new Error('Playlist was not created.')
    return { value: { playlist }, revert: { label: `Delete playlist "${playlist.name}"`, run: async () => { await store.deletePlaylistDirect(id) } } }
  },
  text: (v) => `Created playlist "${v.playlist.name}" [${v.playlist.id}]`
})

export const { run: renamePlaylistCommand, revision: renamePlaylistRevision, preview: renamePlaylistPreview, text: renamePlaylistText } = command({
  parse: (input) => {
    const name = asStr(input.name).trim(), newName = asStr(input.newName).trim()
    if (!name || !newName) throw refused('INVALID_INPUT', 'Usage: music rename-playlist "<name>" --to "<new name>"')
    return { name, newName }
  },
  revision: ({ name }) => { const playlist = namedPlaylist(name); return { id: playlist.id, name: playlist.name } },
  preview: ({ name, newName }) => ({ playlist: namedPlaylist(name), newName }),
  run: async ({ name, newName }): Promise<Undoable<{ playlist: Playlist; previousName: string }>> => {
    const store = live()
    const playlist = findPlaylist(store.getSnapshot(), name)
    const previousName = playlist.name
    await store.renamePlaylist(playlist.id, newName)
    const renamed = store.getSnapshot().playlists.find((p) => p.id === playlist.id) ?? playlist
    return {
      value: { playlist: renamed, previousName },
      revert: { label: `Rename playlist "${renamed.name}" back to "${previousName}"`, run: async () => { await store.renamePlaylist(playlist.id, previousName) } }
    }
  },
  text: (v) => `Renamed playlist "${v.previousName}" to "${v.playlist.name}".`
})

export const { run: deletePlaylistCommand, revision: deletePlaylistRevision, preview: deletePlaylistPreview, text: deletePlaylistText } = command({
  parse: named('Usage: music delete-playlist "<name>"'),
  revision: ({ name }) => namedPlaylist(name),
  preview: ({ name }) => ({ action: 'delete-playlist', playlist: namedPlaylist(name) }),
  run: async ({ name }): Promise<Undoable<{ playlist: Playlist }>> => {
    const store = live()
    const playlist = findPlaylist(store.getSnapshot(), name)
    const ok = await store.deletePlaylistDirect(playlist.id)
    if (!ok) throw new Error(`Could not delete playlist "${playlist.name}".`)
    return { value: { playlist }, revert: { label: `Restore playlist "${playlist.name}"`, run: async () => { await store.restorePlaylist(playlist) } } }
  },
  text: (v) => `Deleted playlist "${v.playlist.name}".`
})

const restoreSongs = (store: MusicStore, playlist: Playlist) => {
  const songIds = [...playlist.songIds]
  return { label: `Restore playlist "${playlist.name}" songs`, run: async () => { await store.reorderPlaylist(playlist.id, songIds) } }
}

export const { run: clearPlaylistCommand, revision: clearPlaylistRevision, preview: clearPlaylistPreview, text: clearPlaylistText } = command({
  parse: named('Usage: music clear-playlist "<name>"'),
  revision: ({ name }) => playlistSongs(name),
  preview: ({ name }) => ({ action: 'clear-playlist', ...playlistSongs(name) }),
  run: async ({ name }): Promise<Undoable<{ playlist: Playlist; removed: number }>> => {
    const store = live()
    const playlist = findPlaylist(store.getSnapshot(), name)
    const revert = restoreSongs(store, playlist), removed = playlist.songIds.length
    await store.reorderPlaylist(playlist.id, [])
    return { value: { playlist: { ...playlist, songIds: [] }, removed }, revert }
  },
  text: (v) => `Cleared ${v.removed} song${v.removed === 1 ? '' : 's'} from "${v.playlist.name}".`
})

const playlistSongCommand = (action: 'add-to-playlist' | 'remove-from-playlist', change: (store: MusicStore, playlist: Playlist, track: Track) => Promise<void>, text: (v: { playlist: Playlist; track: Track }) => string) => command({
  parse: (input) => {
    const playlist = asStr(input.playlist).trim(), query = asStr(input.query).trim()
    if (!playlist || !query) throw refused('INVALID_INPUT', `Usage: music ${action} "<playlist>" --song "<title>"`)
    return { playlist, query, exact: input.exact === true }
  },
  revision: ({ playlist, query, exact }) => ({ playlist: playlistSongs(playlist), track: trackIdentity(namedTrack(query, exact)) }),
  preview: ({ playlist, query, exact }) => ({ action, playlist: playlistSongs(playlist), track: namedTrack(query, exact) }),
  run: async ({ playlist: name, query, exact }): Promise<Undoable<{ playlist: Playlist; track: Track }>> => {
    const store = live(), snap = store.getSnapshot()
    const playlist = findPlaylist(snap, name), track = findTrack(snap, query, exact)
    const revert = restoreSongs(store, playlist)
    await change(store, playlist, track)
    return { value: { playlist, track }, revert }
  },
  text
})
export const { run: addToPlaylistCommand, revision: addToPlaylistRevision, preview: addToPlaylistPreview, text: addToPlaylistText } = playlistSongCommand('add-to-playlist', async (store, playlist, track) => {
  if (playlist.songIds.includes(track.id)) throw refused('ALREADY_EXISTS', `"${describe(track)}" is already in "${playlist.name}".`)
  await store.addToPlaylist(playlist.id, track.id)
}, (v) => `Added ${describe(v.track)} to "${v.playlist.name}".`)
export const { run: removeFromPlaylistCommand, revision: removeFromPlaylistRevision, preview: removeFromPlaylistPreview, text: removeFromPlaylistText } = playlistSongCommand('remove-from-playlist', async (store, playlist, track) => {
  if (!playlist.songIds.includes(track.id)) throw refused('NOT_FOUND', `"${describe(track)}" is not in "${playlist.name}".`)
  await store.removeFromPlaylist(playlist.id, track.id)
}, (v) => `Removed ${describe(v.track)} from "${v.playlist.name}".`)

export const { run: playlistReorderCommand, revision: playlistReorderRevision, preview: playlistReorderPreview } = command({
  parse: ({ id, songIds }) => {
    if (typeof id !== 'string' || !Array.isArray(songIds) || !songIds.every((value) => typeof value === 'string')) throw refused('INVALID_INPUT', 'A playlist ID and ordered song IDs are required')
    return { id, songIds: songIds as string[] }
  },
  revision: ({ id }) => playlistSongs(id),
  preview: (input) => input,
  run: async ({ id, songIds }): Promise<Undoable<{ id: string; songIds: string[] }>> => {
    const store = live(), playlist = store.getSnapshot().playlists.find((item) => item.id === id)
    if (!playlist) throw refused('NOT_FOUND', 'Playlist no longer exists')
    if (songIds.length !== playlist.songIds.length || new Set(songIds).size !== songIds.length || songIds.some((songId) => !playlist.songIds.includes(songId))) throw refused('INVALID_INPUT', 'Provide each existing playlist song exactly once')
    const before = [...playlist.songIds]
    await store.reorderPlaylist(id, songIds)
    return { value: { id, songIds }, revert: { label: 'Reorder playlist', run: async () => {
      const current = store.getSnapshot().playlists.find((item) => item.id === id)
      if (!current || JSON.stringify(current.songIds) !== JSON.stringify(songIds)) throw refused('REVISION_CONFLICT', 'Playlist changed after reordering')
      await store.reorderPlaylist(id, before)
    } } }
  }
})

export const { run: setCoverCommand, revision: setCoverRevision, preview: setCoverPreview, text: setCoverText } = command({
  parse: (input) => ({ ...named('Usage: music set-cover "<playlist>" --image "<file>"')(input), cover: asStr(input.cover).trim() }),
  revision: ({ name }) => { const playlist = namedPlaylist(name); return { id: playlist.id, cover: playlist.cover ?? null } },
  preview: ({ name, cover }) => ({ playlist: namedPlaylist(name), cover: cover || null }),
  run: async ({ name, cover }): Promise<Undoable<{ playlist: Playlist; cover: string | null }>> => {
    const store = live()
    const playlist = findPlaylist(store.getSnapshot(), name)
    const previous = playlist.cover ?? null
    await store.setPlaylistCover(playlist.id, cover || null)
    return { value: { playlist, cover: cover || null }, revert: { label: `Restore "${playlist.name}" cover`, run: async () => { await store.setPlaylistCover(playlist.id, previous) } } }
  },
  text: (v) => (v.cover ? `Set cover for "${v.playlist.name}" to ${v.cover}.` : `Cleared cover for "${v.playlist.name}".`)
})

// ---- The queue ------------------------------------------------------------

const queueTrackCommand = (id: 'play-next' | 'play-last', where: 'next' | 'end', text: (v: { track: Track }) => string) => command({
  parse: titled(`Usage: music ${id} "<title>"`),
  revision: ({ title, exact }) => trackIdentity(namedTrack(title, exact)),
  preview: ({ title, exact }) => ({ action: where === 'next' ? 'queue-next' : 'queue-last', track: namedTrack(title, exact) }),
  run: async ({ title, exact }) => {
    const store = live()
    const track = findTrack(store.getSnapshot(), title, exact)
    store.addToQueue(track, where)
    return executed(store, { track })
  },
  text
})
export const { run: playNextCommand, revision: playNextRevision, preview: playNextPreview, text: playNextText } = queueTrackCommand('play-next', 'next', (v) => `Up next: ${describe(v.track)}`)
export const { run: playLastCommand, revision: playLastRevision, preview: playLastPreview, text: playLastText } = queueTrackCommand('play-last', 'end', (v) => `Added to queue: ${describe(v.track)}`)

export const { run: removeFromQueueCommand, revision: removeFromQueueRevision, preview: removeFromQueuePreview, text: removeFromQueueText } = command({
  parse: (input) => {
    const title = asStr(input.title ?? input.query).trim()
    const rawIndex = input.index ?? input.position
    const index = rawIndex === undefined ? undefined : Number(rawIndex)
    if (index !== undefined && (!Number.isInteger(index) || index < 1)) throw refused('INVALID_INPUT', 'Queue positions start at 1. Use music queue to see available positions.')
    if (!title && index === undefined) throw refused('INVALID_INPUT', 'Usage: music remove-from-queue "<title>" | --index N')
    return { title, index }
  },
  revision: ({ title, index }) => { const selected = queueSelection(live().getSnapshot(), title, index); return { track: trackIdentity(selected.track), ...(index === undefined ? {} : { position: selected.position }) } },
  preview: ({ title, index }) => ({ action: 'remove-from-queue', ...queueSelection(live().getSnapshot(), title, index) }),
  run: async ({ title, index }) => {
    const store = live()
    const selected = queueSelection(store.getSnapshot(), title, index)
    store.removeFromQueue(selected.position - 1)
    return executed(store, selected)
  },
  text: (v) => `Removed from queue: ${describe(v.track)}`
})

export const { run: clearQueueCommand, revision: clearQueueRevision, preview: clearQueuePreview, text: clearQueueText } = command({
  revision: queueIdentity,
  preview: () => ({ action: 'clear-queue', songIds: queueIdentity() }),
  run: async () => {
    const store = live()
    const removed = store.getSnapshot().upNext.length
    store.clearQueue()
    return executed(store, { removed })
  },
  text: (v) => `Cleared ${v.removed} track${v.removed === 1 ? '' : 's'} from the queue.`
})

export const { run: queueReorderCommand, revision: queueReorderRevision, preview: queueReorderPreview } = command({
  parse: (input) => {
    const from = Number(input.from), to = Number(input.to)
    if (!Number.isInteger(from) || from < 0 || !Number.isInteger(to) || to < 0) throw refused('INVALID_INPUT', 'Queue indices must be nonnegative integers')
    return { from, to }
  },
  revision: queueIdentity,
  preview: ({ from, to }) => {
    const queue = queueIdentity()
    if (from >= queue.length || to >= queue.length) throw refused('NOT_FOUND', 'Queue item no longer exists')
    return { from, to, songIds: queue }
  },
  run: async ({ from, to }) => {
    const store = live(), queued = store.getSnapshot().upNext.length
    if (from >= queued || to >= queued) throw refused('NOT_FOUND', 'Queue item no longer exists')
    store.reorderQueue(from, to)
    return executed(store, () => store.getSnapshot().upNext)
  }
})

// ---- The player -----------------------------------------------------------

type Resumed = { playing: boolean; track: Track | null; resumed: boolean }
export const { run: resumeCommand, revision: resumeRevision, preview: resumePreview, text: resumeText } = command({
  revision: playbackIdentity,
  preview: () => ({ action: 'resume', ...playbackIdentity() }),
  run: async (): Promise<Resumed> => {
    const store = live()
    const snap = store.getSnapshot()
    if (!snap.currentTrack) return executed<Resumed>(store, { playing: false, track: null, resumed: false })
    if (snap.isPlaying) return executed<Resumed>(store, { playing: true, track: snap.currentTrack, resumed: false })
    const exhausted = snap.duration > 0 && snap.currentTime >= snap.duration && !snap.upNext.length && snap.repeatMode === 'off'
    store.resumeLast()
    return executed<Resumed>(store, () => {
      const current = store.getSnapshot()
      if (!current.isPlaying && exhausted && current.currentTrack?.id === snap.currentTrack?.id) return { playing: false, track: current.currentTrack, resumed: false }
      const finished = current.duration > 0 && current.currentTime >= current.duration
      if (!current.isPlaying && !finished) throw Object.assign(new Error('Playback outcome is unknown: the player did not confirm playing. Check the player before trying again.'), { outcome: 'unknown', outcomeUnknown: true, retryable: false })
      return { playing: current.isPlaying, track: current.currentTrack, resumed: true }
    })
  },
  text: (v) => !v.track ? 'Nothing to resume.' : v.resumed ? `${v.playing ? 'Resumed' : 'Played to end'}: ${describe(v.track)}` : v.playing ? 'Already playing.' : `Nothing left to play after ${describe(v.track)}.`
})

export const { run: pauseCommand, revision: pauseRevision, preview: pausePreview, text: pauseText } = command({
  revision: playbackIdentity,
  preview: () => ({ action: 'pause', ...playbackIdentity() }),
  run: async () => {
    const store = live()
    const already = !store.getSnapshot().isPlaying
    store.pause()
    return executed(store, () => ({ playing: store.getSnapshot().isPlaying, already }))
  },
  text: (v) => (v.already ? 'Already paused.' : 'Paused.')
})

export const { run: toggleCommand, revision: toggleRevision, preview: togglePreview, text: toggleText } = command({
  revision: playbackIdentity,
  preview: () => ({ action: 'toggle-playback', ...playbackIdentity() }),
  run: async () => {
    const store = live()
    store.togglePlay()
    await executed(store, undefined)
    return { playing: store.getSnapshot().isPlaying }
  },
  text: (v) => (v.playing ? 'Playing.' : 'Paused.')
})

export const { run: stopCommand, revision: stopRevision, preview: stopPreview, text: stopText } = command({
  revision: () => ({ playback: playbackIdentity(), queue: queueIdentity() }),
  preview: () => ({ action: 'stop-keep-queue', track: playbackIdentity().track, songIds: queueIdentity() }),
  run: async () => {
    const store = live()
    store.stop()
    return executed(store, null)
  },
  text: () => 'Stopped.'
})

const stepRevision = () => ({ track: playbackIdentity().track, queue: queueIdentity(), repeat: live().getSnapshot().repeatMode })

export const { run: skipCommand, revision: skipRevision, preview: skipPreview, text: skipText } = command({
  revision: stepRevision,
  preview: () => ({ action: 'next-track', track: playbackIdentity().track, songIds: queueIdentity(), repeat: live().getSnapshot().repeatMode }),
  run: async () => {
    const store = live()
    const snap = store.getSnapshot()
    const last = !snap.upNext.length && snap.repeatMode === 'off'
    store.next()
    return executed(store, () => ({ track: last ? null : store.getSnapshot().currentTrack }))
  },
  text: (v) => (v.track ? `→ ${describe(v.track)}` : 'End of queue.')
})

export const { run: backCommand, revision: backRevision, preview: backPreview, text: backText } = command({
  revision: stepRevision,
  preview: () => ({ action: 'previous-track-or-restart', track: playbackIdentity().track, repeat: live().getSnapshot().repeatMode }),
  run: async () => {
    const store = live()
    store.prev()
    return executed(store, () => ({ track: store.getSnapshot().currentTrack }))
  },
  text: (v) => (v.track ? `← ${describe(v.track)}` : 'Start of queue.')
})

export const { run: shuffleCommand, revision: shuffleRevision, preview: shufflePreview, text: shuffleText } = command({
  parse: (input) => {
    const mode = asStr(input.mode || 'toggle').toLowerCase()
    if (mode !== 'on' && mode !== 'off' && mode !== 'toggle') throw refused('INVALID_INPUT', 'Usage: music shuffle on|off|toggle')
    return { mode: mode as 'on' | 'off' | 'toggle' }
  },
  revision: () => ({ shuffle: live().getSnapshot().shuffle, queue: queueIdentity() }),
  preview: ({ mode }) => ({ previous: live().getSnapshot().shuffle, shuffle: mode === 'toggle' ? !live().getSnapshot().shuffle : mode === 'on' }),
  run: async ({ mode }) => {
    const store = live()
    const on = store.getSnapshot().shuffle
    if ((mode === 'on' && !on) || (mode === 'off' && on) || mode === 'toggle') store.toggleShuffle()
    return executed(store, () => ({ shuffle: store.getSnapshot().shuffle }))
  },
  text: (v) => `Shuffle ${v.shuffle ? 'on' : 'off'}`
})

export const { run: repeatCommand, revision: repeatRevision, preview: repeatPreview } = command({
  parse: ({ mode }): { mode: RepeatMode } => {
    if (mode !== 'off' && mode !== 'all' && mode !== 'one') throw refused('INVALID_INPUT', 'mode must be off, all, or one')
    return { mode }
  },
  revision: () => live().getSnapshot().repeatMode,
  preview: ({ mode }) => ({ previous: live().getSnapshot().repeatMode, mode }),
  run: async ({ mode }) => {
    const store = live()
    for (let attempt = 0; store.getSnapshot().repeatMode !== mode && attempt < 3; attempt++) {
      store.cycleRepeat()
      await executed(store, undefined)
    }
    if (store.getSnapshot().repeatMode !== mode) throw new Error('Repeat mode changed during this command. Check the player before trying again.')
    return { mode }
  }
})

export const { run: volumeCommand, revision: volumeRevision, preview: volumePreview, text: volumeText } = command({
  parse: (input) => {
    const level = asInt(input.level)
    if (level === undefined || level < 0 || level > 100) throw refused('INVALID_INPUT', 'Usage: music volume <0-100>')
    return { level }
  },
  revision: () => live().getSnapshot().volume,
  preview: ({ level }) => ({ previous: live().getSnapshot().volume * 100, volume: level }),
  run: async ({ level }) => {
    const store = live()
    store.setVolume(level / 100)
    return executed(store, { volume: level })
  },
  text: (v) => `Volume ${v.volume}%`
})

export const { run: seekCommand, revision: seekRevision, preview: seekPreview, text: seekText } = command({
  parse: (input) => {
    const seconds = asInt(input.seconds)
    if (seconds === undefined || seconds < 0) throw refused('INVALID_INPUT', 'Usage: music seek <seconds>')
    return { seconds }
  },
  revision: playbackIdentity,
  preview: ({ seconds }) => ({ action: 'seek', seconds, ...playbackIdentity() }),
  run: async ({ seconds }) => {
    const store = live()
    store.seek(seconds)
    await executed(store, undefined)
    return { position: store.getSnapshot().currentTime }
  },
  text: (v) => `Seeked to ${fmtTime(v.position)}`
})

export const { run: nowCommand, text: nowText } = command({
  run: () => {
    const snap = live().getSnapshot()
    return {
      track: snap.currentTrack,
      position: playbackPosition({ position: snap.currentTime, duration: snap.duration, rate: snap.playbackRate, playing: snap.isPlaying, buffering: snap.buffering, sampleAgeMs: snap.playbackSampleAge }, snap.playbackSampledAt),
      duration: snap.duration,
      playing: snap.isPlaying,
      playlist: playlistName(snap, snap.currentPlaylistId),
      shuffle: snap.shuffle
    }
  },
  text: (v) => {
    if (!v.track) return 'Nothing playing.'
    return [
      `${v.playing ? '▶' : '⏸'} ${describe(v.track)}`,
      `   ${fmtTime(v.position)}/${fmtTime(v.duration)}${v.playlist ? ` · playlist: ${v.playlist}` : ''}${v.shuffle ? ' · shuffle' : ''}`
    ].join('\n')
  }
})

export const { run: queueCommand, text: queueText } = command({
  run: (): Track[] => live().getSnapshot().upNext,
  text: (tracks) => tracks.length === 0 ? 'Queue is empty.' : ['Up next:', ...tracks.slice(0, 10).map((t, i) => `  ${i + 1}. ${describe(t)}`)].join('\n')
})

// ---- The library ----------------------------------------------------------

export const { run: searchCommand, text: searchText } = command({
  parse: (input) => {
    const query = asStr(input.query).trim()
    if (!query) throw refused('INVALID_INPUT', 'Usage: music search "<query>"')
    return { query }
  },
  run: ({ query }) => searchLibrary(live().getSnapshot(), query),
  text: formatSearch
})

const listTracks = () => command({
  parse: searched,
  run: ({ search }): Track[] => rankTracks(live().getSnapshot().tracks, search).slice(0, SONG_LIMIT),
  text: formatTracks
})
export const { run: songsCommand, text: songsText } = listTracks()
export const { run: libraryCommand, text: libraryText } = listTracks()

export const { run: artistsCommand, text: artistsText } = command({
  parse: searched,
  run: ({ search }): ArtistSummary[] => artistsFor(live().getSnapshot().tracks, search).slice(0, ARTIST_LIMIT),
  text: formatArtists
})

export const { run: playlistsCommand, text: playlistsText } = command({
  parse: searched,
  run: ({ search }): Playlist[] => rankPlaylists(live().getSnapshot().playlists, search).slice(0, PLAYLIST_LIMIT),
  text: formatPlaylists
})

export const { run: historyCommand } = command({
  parse: (input) => {
    const limit = Number(input.limit ?? 100)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 || (input.songId !== undefined && typeof input.songId !== 'string') || (input.cursor !== undefined && typeof input.cursor !== 'string')) throw refused('INVALID_INPUT', 'Invalid play history query')
    return { songId: input.songId as string | undefined, limit, cursor: input.cursor as string | undefined }
  },
  run: ({ songId, limit, cursor }) => api.data.dataset('play_events').query({ ...(songId ? { where: { songId } } : {}), orderBy: [{ field: 'playedAt', direction: 'desc' }], limit, cursor })
})

export const { run: libraryQueryCommand } = command({
  parse: (input) => {
    const kind = String(input.kind ?? 'tracks'), limit = Number(input.limit ?? 100), offset = Number(input.offset ?? 0)
    if (!['tracks', 'artists', 'playlists', 'history'].includes(kind) || !Number.isInteger(limit) || limit < 1 || limit > 500 || !Number.isInteger(offset) || offset < 0) throw refused('INVALID_INPUT', 'Invalid library query')
    return { kind, id: asStr(input.id), search: asStr(input.search).toLowerCase(), limit, offset }
  },
  run: ({ kind, id, search, limit, offset }) => {
    const snapshot = live().getSnapshot()
    const source = kind === 'artists' ? snapshot.artists : kind === 'playlists' ? snapshot.playlists : kind === 'history' ? snapshot.history : snapshot.tracks
    const rows = source.filter((item) => (!id || item.id === id) && (!search || JSON.stringify(item).toLowerCase().includes(search)))
    if (id && !rows.length) throw refused('NOT_FOUND', `Music item not found: ${id}`)
    return { total: rows.length, rows: structuredClone(rows.slice(offset, offset + limit)), nextOffset: offset + limit < rows.length ? offset + limit : null }
  }
})

export const { run: refreshCommand, revision: refreshRevision, preview: refreshPreview, text: refreshText } = command({
  revision: () => live().getSnapshot().musicPath,
  preview: () => ({ action: 'refresh-library', path: live().getSnapshot().musicPath }),
  run: async (): Promise<Undoable<{ added: number; missing: number }>> => {
    const before = live().getSnapshot().tracks.length
    await live().syncLibrary()
    const snap = live().getSnapshot()
    return { value: { added: Math.max(0, snap.tracks.length - before), missing: snap.missing.size }, revert: null }
  },
  text: (v) => `Library refreshed: ${v.added} added, ${v.missing} missing.`
})

export const { run: favoriteCommand, revision: favoriteRevision, preview: favoritePreview, text: favoriteText } = command({
  parse: (input) => ({
    title: asStr(input.title).trim(),
    on: input.off === true ? false : typeof input.on === 'boolean' ? input.on : null,
    exact: input.exact === true
  }),
  revision: ({ title, exact }) => { const target = favoriteTarget(title, exact); return { track: trackIdentity(target.track), favorite: target.favorite } },
  preview: ({ title, on, exact }) => { const target = favoriteTarget(title, exact); return { track: target.track, previous: target.favorite, favorite: on ?? !target.favorite } },
  run: async ({ title, on, exact }): Promise<Undoable<{ track: Track; favorite: boolean }>> => {
    const store = live()
    const { track, favorite: current } = favoriteTarget(title, exact)
    const want = on ?? !current
    if (want !== current) await store.toggleFavorite(track.id)
    return {
      value: { track, favorite: want },
      revert: want === current ? null : { label: `${want ? 'Unfavorite' : 'Favorite'} ${describe(track)}`, run: async () => { await store.toggleFavorite(track.id) } }
    }
  },
  text: (v) => `${v.favorite ? '♥ Favorited' : '♡ Unfavorited'} ${describe(v.track)}`
})

export const { run: trackDeleteCommand, revision: trackDeleteRevision, preview: trackDeletePreview } = command({
  parse: ({ id }) => {
    if (typeof id !== 'string' || !id) throw refused('INVALID_INPUT', 'Track ID is required')
    return { id }
  },
  revision: ({ id }) => deletedTrackTarget(id),
  preview: ({ id }) => ({ ...deletedTrackTarget(id), action: 'remove-from-library' }),
  run: async ({ id }): Promise<Undoable<{ id: string }>> => {
    const store = live()
    if (!store.getSnapshot().tracks.some((item) => item.id === id)) throw refused('NOT_FOUND', 'Track no longer exists')
    await store.deleteSong(id)
    return { value: { id }, revert: null }
  }
})

export const { run: artistUpdateCommand, revision: artistUpdateRevision, preview: artistUpdatePreview } = command({
  parse: (input) => {
    if (typeof input.id !== 'string' || !input.id || (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim())) || (input.image !== undefined && input.image !== null && typeof input.image !== 'string') || (input.bio !== undefined && typeof input.bio !== 'string')) throw refused('INVALID_INPUT', 'Invalid artist fields')
    return input as { id: string; name?: string; image?: string | null; bio?: string }
  },
  revision: ({ id }) => artistTarget(id),
  preview: (input) => ({ previous: artistTarget(input.id), ...input }),
  run: async ({ id, name, image, bio }): Promise<Undoable<Artist | undefined>> => {
    const store = live()
    if (!store.getSnapshot().artists.some((item) => item.id === id)) throw refused('NOT_FOUND', 'Artist no longer exists')
    await store.updateArtistProperties(id, { ...(name === undefined ? {} : { name }), ...(image === undefined ? {} : { image: image ?? '' }), ...(bio === undefined ? {} : { bio }) })
    return { value: store.getSnapshot().artists.find((item) => item.id === id), revert: null }
  }
})

export const { run: artistMergeCommand, revision: artistMergeRevision, preview: artistMergePreview } = command({
  parse: ({ sourceId, targetId }) => {
    if (typeof sourceId !== 'string' || typeof targetId !== 'string' || sourceId === targetId) throw refused('INVALID_INPUT', 'Two distinct artist IDs are required')
    return { sourceId, targetId }
  },
  revision: ({ sourceId, targetId }) => ({ source: artistTarget(sourceId), target: artistTarget(targetId) }),
  preview: ({ sourceId, targetId }) => ({ action: 'merge-artists', source: artistTarget(sourceId), target: artistTarget(targetId) }),
  run: async ({ sourceId, targetId }): Promise<Undoable<Artist | undefined>> => {
    const store = live()
    if (![sourceId, targetId].every((id) => store.getSnapshot().artists.some((item) => item.id === id))) throw refused('NOT_FOUND', 'Artist no longer exists')
    await store.mergeArtists(sourceId, targetId)
    return { value: store.getSnapshot().artists.find((item) => item.id === targetId), revert: null }
  }
})

// ---- Opening pages: nothing plays, except for `open-media` ----------------

export const { run: openPageCommand, revision: openPageRevision, text: openPageText } = command({
  parse: (input) => ({ newTab: input.newTab === true }),
  revision: () => ({ page: 'music' }),
  run: ({ newTab }) => {
    api.workspace.openMainTab(newTab ? { newTab: true } : undefined)
    return null
  },
  text: () => 'Opened music page.'
})

export const { run: openMediaCommand, revision: openMediaRevision, preview: openMediaPreview, text: openMediaText } = command({
  parse: (input) => {
    const path = normalizeRelPath(asStr(input.path))
    if (!path) throw refused('INVALID_INPUT', 'Usage: music open-media "<realm path>"')
    return { path }
  },
  revision: ({ path }) => trackIdentity(mediaTrack(path)),
  preview: ({ path }) => ({ action: 'play', track: mediaTrack(path) }),
  run: async ({ path }) => {
    const store = live()
    const track = mediaTrack(path)
    store.revealSong(track.id)
    store.playTrack(track)
    api.workspace.openMainTab()
    return executed(store, { track })
  },
  text: (v) => `Now playing: ${describe(v.track)}`
})

export const { run: openPlaylistCommand, revision: openPlaylistRevision, text: openPlaylistText } = command({
  parse: named('Usage: music open-playlist "<name>"'),
  revision: ({ name }) => ({ playlist: namedPlaylist(name).id }),
  run: ({ name }) => {
    const playlist = namedPlaylist(name)
    live().showPlaylist(playlist.id)
    return { playlist }
  },
  text: (v) => `Opened playlist "${v.playlist.name}".`
})

function artistPage(name: string): { target: string; artist: string; count: number } {
  const snap = live().getSnapshot()
  const entity = resolveArtist(snap.artists, name)
  const matches = tracksForArtist(snap.tracks, entity ?? { name })
  if (matches.length === 0) throw refused('NOT_FOUND', `No songs by "${name}".`)
  return { target: entity ? entity.id : name, artist: entity?.name ?? name, count: matches.length }
}

export const { run: openArtistCommand, revision: openArtistRevision, text: openArtistText } = command({
  parse: named('Usage: music open-artist "<name>"'),
  revision: ({ name }) => ({ artist: artistPage(name).target }),
  run: ({ name }) => {
    const { target, artist, count } = artistPage(name)
    live().showArtist(target)
    return { artist, count }
  },
  text: (v) => `Opened artist "${v.artist}" (${v.count} song${v.count === 1 ? '' : 's'}).`
})

function songArtists(title: string, exact: boolean): { track: Track; names: string[] } {
  const track = namedTrack(title, exact), names = trackArtists(track)
  if (names.length === 0) throw refused('NOT_FOUND', `"${describe(track)}" has no artist.`)
  return { track, names }
}

export const { run: openSongArtistCommand, revision: openSongArtistRevision, text: openSongArtistText } = command({
  parse: titled('Usage: music open-song-artist "<title>"'),
  revision: ({ title, exact }) => { const { track, names } = songArtists(title, exact); return { track: trackIdentity(track), artist: names[0] } },
  run: ({ title, exact }) => {
    const { track, names } = songArtists(title, exact)
    live().showArtist(names[0])
    return { song: track, artist: names[0], otherArtists: names.slice(1) }
  },
  text: (v) => v.otherArtists.length
    ? `Opened ${v.artist} (+${v.otherArtists.length} more credited on "${v.song.title}").`
    : `Opened ${v.artist} — artist of "${v.song.title}".`
})
