import { PLUGIN_SURFACE_V1, placeGone, type MetadataPanelSegmentContext, type PluginHeader, type PluginInspectionSubject, type PluginPlace, type PluginProperty, type PluginSegmentViewProps, type PluginSurfaceProvider, type ValleyPluginApi } from '@valley/plugin-sdk'
import { formatTime, resolveCoverPath } from './data'
import { isEpisode, resumePosition, type LibraryMode } from './podcasts'
import { normalizeArtistName, trackArtists, tracksForArtist } from './artists'
import type { Track } from './types'
import { musicCount, uiText } from './localization'
import { HEADER_ICONS, Music, RefreshCw, Settings, tabVisual } from './icons'
import { React, api } from './runtime'
import { pageStateOf, readPageState, type MusicLinkState, type MusicSnapshot, type MusicStore, type PageView, type PodcastView } from './store'
import { sameButClock, useMusic, useMusicCover, useMusicStore } from './hooks'
import { MUSIC_PLUGIN_ID, navStateTitle, pinnedNavigator, subscribePinnedTabs, tabNavigator, type PageNavState } from './pageNavigator'
import { command, live } from './commands'

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object')
  return value as Record<string, unknown>
}

function selectedView(snapshot: MusicSnapshot, subject?: PluginInspectionSubject): PageView {
  if (subject?.surface === 'right_sidebar') return { mode: 'home' }
  const target = subject?.item?.state ?? subject?.view
  const state = target?.link && typeof target.link === 'object' ? target.link as Record<string, unknown> : target
  const view = state?.view as PageView | undefined
  return view ?? snapshot.pageView
}

function requireEntity(snapshot: MusicSnapshot, view: PageView) {
  if (view.mode === 'home') return null
  const entity = view.mode === 'song' ? snapshot.tracks.find((item) => item.id === view.id)
    : view.mode === 'playlist' ? snapshot.playlists.find((item) => item.id === view.id)
      : snapshot.artists.find((item) => item.id === view.id)
  if (!entity) throw new Error(`The selected ${view.mode} no longer exists`)
  if (view.mode === 'song' && snapshot.missing.has(view.id)) throw new Error('The selected music file no longer exists')
  return entity
}

function trackSummary(snapshot: MusicSnapshot, tracks: Track[], breakdown = true): PluginProperty[] {
  const knownDuration = (track: Track): number => Number.isFinite(track.duration) && (track.duration ?? 0) > 0 ? track.duration! : 0
  const duration = tracks.reduce((sum, track) => sum + knownDuration(track), 0)
  const unknown = tracks.filter(track => !knownDuration(track)).length
  const artistByName = new Map(snapshot.artists.flatMap(artist => [artist.name, ...(artist.aliases ?? [])].map(name => [normalizeArtistName(name), artist] as const)))
  const totals = new Map<string, { name: string; count: number; duration: number }>()
  for (const track of tracks) {
    const credited = new Set<string>()
    for (const name of trackArtists(track)) {
      const artist = artistByName.get(normalizeArtistName(name))
      const id = artist?.id ?? normalizeArtistName(name)
      if (credited.has(id)) continue
      credited.add(id)
      const total = totals.get(id) ?? { name: artist?.name ?? name, count: 0, duration: 0 }
      total.count++
      total.duration += knownDuration(track)
      totals.set(id, total)
    }
  }
  return [
    { id: 'duration', label: 'Total time', labelKey: 'music.info.totalTime', value: formatTime(duration), readOnly: true },
    ...(unknown ? [{ id: 'unknownDuration', label: 'Tracks without duration', labelKey: 'music.info.unknownDuration', value: unknown, readOnly: true }] : []),
    { id: 'artists', label: 'Artists', labelKey: 'music.footer.artists', value: totals.size, readOnly: true },
    ...(breakdown ? [...totals.entries()].sort((a, b) => b[1].duration - a[1].duration || a[1].name.localeCompare(b[1].name)).map(([id, total]) => ({
      id: `artist:${id}`, label: total.name,
      value: `${musicCount(total.count, 'song')} · ${uiText('music.info.minutes', { minutes: Math.round(total.duration / 6) / 10 })}`,
      readOnly: true
    })) : [])
  ]
}

const readOnly = (id: string, labelKey: string, label: string, value: string | number): PluginProperty => ({ id, label, labelKey, value, readOnly: true })

/** Whether the inspected page is the podcast library rather than music: a pinned tab's own library, else the main tab's. */
function isPodcastSubject(snapshot: MusicSnapshot, subject: PluginInspectionSubject | undefined, store: MusicStore): boolean {
  if (subject?.surface === 'right_sidebar') return false
  return (pinnedNavigator(store, subject?.instanceId)?.library ?? snapshot.libraryMode) === 'podcast'
}

/** The loaded episode, grouped under "Now playing" (`episode:` ids). */
function episodeProperties(snapshot: MusicSnapshot, episode: MusicSnapshot['tracks'][number]): PluginProperty[] {
  const details = episode.details ?? {}
  const progress = snapshot.episodeProgress[episode.id]
  const duration = progress?.duration || episode.duration || 0
  const position = snapshot.currentTrack?.id === episode.id ? snapshot.currentTime : progress?.position ?? 0
  const field = (id: string, labelKey: string, label: string, value: string | number) => readOnly(`episode:${id}`, labelKey, label, value)
  return [
    field('title', 'music.edit.episodeName', 'Episode title', episode.title),
    field('host', 'music.edit.host', 'Host', episode.artist),
    ...(details.guests ? [field('guests', 'music.edit.guests', 'Guests', details.guests)] : []),
    ...(details.season ? [field('season', 'music.edit.season', 'Season', details.season)] : []),
    ...(details.episode ? [field('number', 'music.edit.episodeNumber', 'Episode number', details.episode)] : []),
    ...(details.published ? [field('published', 'music.edit.published', 'Published', details.published)] : []),
    field('duration', 'music.info.totalTime', 'Total time', duration ? formatTime(duration) : ''),
    ...(duration > 0 && position > 0 ? [field('left', 'music.properties.timeLeft', 'Time left', formatTime(Math.max(0, duration - position)))] : []),
    field('speed', 'music.podcast.speed', 'Playback speed', `${snapshot.podcastRate}×`),
    field('moments', 'music.podcast.moments', 'Key moments', (snapshot.episodeMoments[episode.id] ?? []).length),
    field('file', 'music.surface.file', 'File', episode.file)
  ]
}

function podcastProperties(snapshot: MusicSnapshot, view: PodcastView): PluginProperty[] {
  const show = view.mode === 'show' ? snapshot.shows.find(item => item.id === view.id) : undefined
  const episodes = show ? show.episodes : snapshot.episodes
  const durations = episodes.map(episode => snapshot.episodeProgress[episode.id]?.duration || episode.duration || (snapshot.currentTrack?.id === episode.id ? snapshot.duration : 0))
  const total = durations.reduce((sum, value) => sum + value, 0)
  const unknown = durations.filter(value => !value).length
  const started = episodes.filter(episode => (snapshot.episodeProgress[episode.id]?.position ?? 0) >= 5).length
  const current = snapshot.currentTrack && episodes.some(episode => episode.id === snapshot.currentTrack!.id) ? snapshot.currentTrack : null
  const summary = show
    ? [
        readOnly('name', 'music.edit.show', 'Show', show.name),
        readOnly('hosts', 'music.edit.host', 'Host', [...new Set(show.episodes.map(episode => episode.artist).filter(Boolean))].join(', ')),
        readOnly('episodes', 'music.podcast.episodes', 'Episodes', show.episodes.length),
        readOnly('cover', 'music.surface.cover', 'Cover', show.coverPath ?? ''),
        readOnly('folder', 'music.properties.folder', 'Folder', show.folder)
      ]
    : [
        readOnly('folder', 'music.settings.podcastFolder', 'Podcast folder', snapshot.podcastPath),
        readOnly('shows', 'music.podcast.shows', 'Shows', snapshot.shows.length),
        readOnly('episodes', 'music.podcast.episodes', 'Episodes', snapshot.episodes.length)
      ]
  return [
    ...summary,
    ...(total > 0 ? [readOnly('duration', 'music.info.totalTime', 'Total time', formatTime(total))] : []),
    ...(unknown && total > 0 ? [readOnly('unknownDuration', 'music.info.unknownDuration', 'Tracks without duration', unknown)] : []),
    readOnly('started', 'music.properties.started', 'Started', started),
    ...(current ? episodeProperties(snapshot, current) : [])
  ]
}

function properties(snapshot: MusicSnapshot, subject: PluginInspectionSubject | undefined, store: MusicStore): PluginProperty[] {
  if (isPodcastSubject(snapshot, subject, store)) return podcastProperties(snapshot, pinnedNavigator(store, subject?.instanceId)?.getState().podcastView ?? snapshot.podcastView)
  if (subject?.surface === 'right_sidebar') return [
    { id: 'track', label: 'Current track', labelKey: 'music.properties.track', value: snapshot.currentTrack?.title ?? '', readOnly: true },
    { id: 'artist', label: 'Artist', labelKey: 'music.properties.artist', value: snapshot.currentTrack?.artist ?? '', readOnly: true },
    { id: 'playing', label: 'Playing', labelKey: 'music.properties.playing', value: snapshot.isPlaying, readOnly: true }
  ]
  const view = selectedView(snapshot, subject)
  const entity = requireEntity(snapshot, view)
  if (!entity) return [
    { id: 'library', label: 'Library folder', labelKey: 'plugin.music.meta.library', value: snapshot.musicPath, readOnly: true },
    { id: 'tracks', label: 'Tracks', labelKey: 'music.surface.tracks', value: snapshot.tracks.length, readOnly: true },
    { id: 'playlists', label: 'Playlists', labelKey: 'music.surface.playlists', value: snapshot.playlists.length, readOnly: true },
    ...trackSummary(snapshot, snapshot.tracks)
  ]
  if (view.mode === 'song' && 'file' in entity) return [
    { id: 'title', label: 'Title', labelKey: 'music.surface.title', value: entity.title, readOnly: true },
    { id: 'artist', label: 'Artist', labelKey: 'music.surface.artist', value: entity.artist, readOnly: true },
    { id: 'album', label: 'Album', labelKey: 'music.surface.album', value: entity.album ?? '', readOnly: true },
    ...(['feat', 'songwriter', 'author', 'composer', 'genre', 'year'] as const).map(id => ({ id, label: uiText(`music.edit.${id}`), labelKey: `music.edit.${id}`, value: entity.details?.[id] ?? '', readOnly: true })),
    { id: 'duration', label: 'Total time', labelKey: 'music.info.totalTime', value: entity.duration ? formatTime(entity.duration) : '', readOnly: true },
    { id: 'cover', label: 'Cover', labelKey: 'music.surface.cover', value: entity.details?.cover ?? '', readOnly: true },
    { id: 'file', label: 'File', labelKey: 'music.surface.file', value: entity.file, readOnly: true },
    { id: 'favorite', label: 'Favorite', labelKey: 'music.surface.favorite', value: snapshot.favorites.has(entity.id), type: 'boolean' }
  ]
  if (view.mode === 'playlist' && 'songIds' in entity) return [
    { id: 'name', label: 'Name', labelKey: 'music.surface.name', value: entity.name, type: 'text' },
    { id: 'count', label: 'Tracks', labelKey: 'music.surface.count', value: entity.songIds.length, readOnly: true },
    { id: 'cover', label: 'Cover', labelKey: 'music.surface.cover', value: entity.cover ?? '', type: 'text' },
    ...trackSummary(snapshot, snapshot.playlistTracks[entity.id] ?? [])
  ]
  if (view.mode === 'artist') {
    const artist = snapshot.artists.find((item) => item.id === view.id)!
    return [
      { id: 'name', label: 'Name', labelKey: 'music.surface.name', value: artist.name, type: 'text' },
      { id: 'image', label: 'Image', labelKey: 'music.surface.image', value: artist.image ?? '', type: 'text' },
      { id: 'bio', label: 'Biography', labelKey: 'music.surface.bio', value: artist.bio ?? '', type: 'text' },
      { id: 'count', label: 'Tracks', labelKey: 'music.surface.count', value: tracksForArtist(snapshot.tracks, artist).length, readOnly: true },
      ...trackSummary(snapshot, tracksForArtist(snapshot.tracks, artist), false)
    ]
  }
  return []
}

async function updateProperties(store: MusicStore, subject: PluginInspectionSubject, values: Record<string, unknown>): Promise<void> {
  const snapshot = store.getSnapshot(), view = selectedView(snapshot, subject)
  if (isPodcastSubject(snapshot, subject, store)) throw new Error('Podcast properties are read-only; edit an episode instead')
  requireEntity(snapshot, view)
  if (view.mode === 'home') throw new Error('Select a track, playlist, or artist first')
  const allowed = view.mode === 'song' ? ['favorite'] : view.mode === 'playlist' ? ['name', 'cover'] : ['name', 'image', 'bio']
  for (const [field, value] of Object.entries(values)) {
    if (!allowed.includes(field)) throw new Error(`Property is read-only or unknown: ${field}`)
    if (field === 'favorite' ? typeof value !== 'boolean' : typeof value !== 'string') throw new Error(`Invalid ${field}`)
    if (field === 'name' && !String(value).trim()) throw new Error('Name cannot be empty')
  }
  if (view.mode === 'song' && 'favorite' in values && snapshot.favorites.has(view.id) !== values.favorite) await store.toggleFavorite(view.id)
  if (view.mode === 'playlist') await store.updatePlaylistProperties(view.id, values)
  if (view.mode === 'artist') await store.updateArtistProperties(view.id, values)
}

export const { run: propertiesUpdateCommand, revision: propertiesUpdateRevision, preview: propertiesUpdatePreview } = command({
  parse: (input) => ({ subject: record(input.subject) as unknown as PluginInspectionSubject, values: record(input.values) }),
  preview: (input) => input,
  revision: ({ subject }) => { const store = live(); return properties(store.getSnapshot(), subject, store) },
  run: async ({ subject, values }) => {
    const store = live()
    const before = properties(store.getSnapshot(), subject, store)
    const previous = Object.fromEntries(before.filter((field) => field.id in values).map((field) => [field.id, field.value]))
    await updateProperties(store, subject, values)
    const after = properties(store.getSnapshot(), subject, store)
    const artist = selectedView(store.getSnapshot(), subject).mode === 'artist'
    return { value: after, revert: artist ? null : {
      label: uiText('music.properties.update'), run: async () => {
        const now = properties(store.getSnapshot(), subject, store)
        if (JSON.stringify(now) !== JSON.stringify(after)) throw new Error('Music properties changed after this operation')
        await updateProperties(store, subject, previous)
      }
    } }
  }
})

const libraryName = (library: LibraryMode): string => uiText(library === 'podcast' ? 'music.podcast.tabTitle' : 'plugin.music.name')

/** What a Music tab shows: a pinned tab its own page, every other one the main page. */
function shownPage(store: MusicStore, instanceId: string | undefined): { library: LibraryMode; state: PageNavState; link: MusicLinkState } {
  const snapshot = store.getSnapshot(), nav = tabNavigator(store, instanceId), state = nav.getState()
  const library = nav.library ?? snapshot.libraryMode, podcast = state.podcastView
  // A show whose folder is gone leaves the podcast home on screen.
  const shown: PodcastView = podcast.mode === 'show' && !snapshot.shows.some(show => show.id === podcast.id) ? { mode: 'home' } : podcast
  return { library, state, link: pageStateOf(library, state.pageView, shown) }
}

/** The playlist, artist, song or show a page is about. */
function pageItem(snapshot: MusicSnapshot, { view, podcast }: MusicLinkState): { id: string; title: string } | null {
  if (podcast) {
    const show = podcast.mode === 'show' ? snapshot.shows.find(item => item.id === podcast.id) : undefined
    return show ? { id: show.id, title: show.name } : null
  }
  try {
    const entity = snapshot.loading ? null : requireEntity(snapshot, view)
    return entity && { id: entity.id, title: 'title' in entity ? entity.title : entity.name }
  } catch { return null }
}

const pageTitle = (snapshot: MusicSnapshot, link: MusicLinkState): string => pageItem(snapshot, link)?.title
  ?? (link.podcast?.mode === 'shows' ? uiText('music.podcast.shows') : libraryName(link.library))

/** A step of Back and Forward: the library and its page. The search and the song a page scrolled to are none. */
function pagePlace(snapshot: MusicSnapshot, link: MusicLinkState): PluginPlace {
  const page = link.podcast ?? link.view
  return { key: `${link.library}:${page.mode}:${'id' in page ? page.id : ''}`, state: link, title: pageTitle(snapshot, link) }
}

function pageHeader(snapshot: MusicSnapshot, link: MusicLinkState, search: string): PluginHeader {
  const podcast = link.library === 'podcast', known = pageItem(snapshot, link) !== null
  return {
    title: pageTitle(snapshot, link),
    icon: podcast ? HEADER_ICONS.podcast : known && link.view.mode !== 'home' ? HEADER_ICONS[link.view.mode] : HEADER_ICONS.library,
    leading: { id: 'home', label: uiText(podcast ? 'music.podcast.home' : 'auto.315fed0ac88a'), icon: HEADER_ICONS.home },
    search: { placeholder: uiText(podcast ? 'music.podcast.searchPage' : 'auto.8d563eb9d8b9'), value: search }
  }
}

type MusicSlot = 'main_workspace' | 'left_sidebar' | 'right_sidebar' | 'footer'
const LOAD_WAIT_MS = 15_000
/** Valley gives a page two seconds to show a place. */
const PLACE_WAIT_MS = 1_500

export function registerMusicSurfaces(api: ValleyPluginApi, store: MusicStore): () => void {
  const loaded = async (timeoutMs: number): Promise<void> => {
    if (!store.getSnapshot().loading) return
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { off(); reject(new Error('Music is still loading; try again')) }, timeoutMs)
      const off = store.subscribe(() => { if (!store.getSnapshot().loading) { clearTimeout(timeout); off(); resolve() } })
    })
  }
  const actions = () => [
    { id: 'refresh', label: uiText('music.refreshLibrary'), icon: <RefreshCw />, onSelect: () => store.refresh() },
    { id: 'settings', label: uiText('auto.c7f73bb54d92'), icon: <Settings />, onSelect: () => api.workspace.openOwnSettings() }
  ]
  // The tab shows its library's icon, animated only while that library plays: a song moves the Music tabs, an episode the Podcast tabs, never both.
  const libraryVisual = (library: LibraryMode) => {
    const snapshot = store.getSnapshot(), track = snapshot.currentTrack
    const playing = Boolean(snapshot.isPlaying && track) && (isEpisode(track!, snapshot.podcastPath) ? 'podcast' : 'music') === library
    return tabVisual(library, playing)
  }
  /** The page a bookmark, a link or a restart kept, or a refusal that says why it cannot be shown. */
  const savedPage = (state: unknown) => {
    const page = readPageState(state)
    if (!page) throw new Error('This Music bookmark is invalid')
    if (!store.hasPage(page)) throw new Error('The selected Music page no longer exists')
    return page
  }
  const main: PluginSurfaceProvider = {
    id: 'music.main_workspace', surface: 'main_workspace',
    subscribe: (listener) => { const offStore = store.subscribe(listener), offPinned = subscribePinnedTabs(store, listener); return () => { offStore(); offPinned() } },
    getSnapshot: (instanceId) => {
      const snapshot = store.getSnapshot(), { library, state, link } = shownPage(store, instanceId), item = pageItem(snapshot, link)
      return {
        title: snapshot.loading ? libraryName(library) : navStateTitle(snapshot, library, state), view: link,
        visual: libraryVisual(library),
        ...(item ? { item: { ...item, state: link } } : {}),
        ...(snapshot.loading ? {} : { place: pagePlace(snapshot, link) }),
        header: pageHeader(snapshot, link, state.pageSearch),
        actions: actions()
      }
    },
    showPlace: async (state, instanceId) => {
      const page = readPageState(state)
      try { await loaded(PLACE_WAIT_MS) } catch { throw placeGone() }
      if (!page || !store.hasPage(page)) throw placeGone()
      ;(pinnedNavigator(store, instanceId) ?? store).showPage(page)
    },
    restore: async (state, instanceId, options) => {
      // Opening Music without naming a page shows the one it stands on.
      if (state.v === undefined && state.view === undefined) return
      await loaded(LOAD_WAIT_MS)
      const page = savedPage(state), pinned = pinnedNavigator(store, instanceId)
      if (pinned || options?.background) (pinned ?? store).showPage(page)
      else store.applyLinkState(state)
    },
    onHeader: (event, instanceId) => {
      const nav = tabNavigator(store, instanceId)
      if (event.part === 'search') nav.setPageSearch(event.value ?? '')
      if (event.part !== 'action' || event.id !== 'home') return
      nav.setPageSearch('')
      if (shownPage(store, instanceId).library === 'podcast') nav.showPodcastHome()
      else nav.showHome()
    }
  }
  const side = (surface: Exclude<MusicSlot, 'main_workspace'>): PluginSurfaceProvider => ({
    id: `music.${surface}`, surface, subscribe: store.subscribe,
    getSnapshot: () => {
      const snapshot = store.getSnapshot(), track = snapshot.currentTrack
      const item = surface === 'left_sidebar' && snapshot.libraryMode !== 'podcast' ? pageItem(snapshot, store.buildLinkState()) : null
      const view = surfaceState(store, surface)
      return {
        title: surfaceTitle(snapshot, surface), view,
        // The player tab shows what is loaded: an episode is a podcast, anything else music.
        ...(surface === 'right_sidebar' ? { visual: libraryVisual(track ? (isEpisode(track, snapshot.podcastPath) ? 'podcast' : 'music') : snapshot.libraryMode) } : {}),
        ...(item ? { item: { ...item, state: view } } : {}),
        actions: actions()
      }
    },
    restore: async (state, _instanceId, options) => {
      await loaded(LOAD_WAIT_MS)
      if (surface === 'left_sidebar') {
        if (state.link && !options?.background) { savedPage(state.link); store.applyLinkState(record(state.link)) }
        if (state.sections) store.restoreLeftWorkspaceView(state)
      }
      if (surface === 'right_sidebar' && state.queueOpen !== undefined) store.restoreRightWorkspaceView(state)
    }
  })
  const offs = [main, side('left_sidebar'), side('right_sidebar'), side('footer')].map(provider => api.interop.extensions.provide(PLUGIN_SURFACE_V1, provider))
  return () => { offs.forEach((off) => off()) }
}

const surfaceTitle = (snapshot: MusicSnapshot, surface: MusicSlot): string => libraryName(surface === 'left_sidebar' ? snapshot.panelLibraryMode : snapshot.libraryMode)

/** What a bookmark of a sidebar keeps. */
function surfaceState(store: MusicStore, surface: Exclude<MusicSlot, 'main_workspace'>): Record<string, unknown> {
  if (surface === 'left_sidebar') return { ...record(store.captureLeftWorkspaceView()), link: store.buildLinkState() }
  return surface === 'right_sidebar' ? { ...record(store.captureRightWorkspaceView()) } : {}
}

let durationTracks: MusicSnapshot['tracks'] | undefined
let libraryDuration = ''

function footerItems(snapshot: MusicSnapshot): Record<string, { text: string }> {
  if (durationTracks !== snapshot.tracks) {
    durationTracks = snapshot.tracks
    libraryDuration = formatTime(snapshot.tracks.reduce((total, track) => total + (track.duration ?? 0), 0))
  }
  return {
    songs: { text: musicCount(snapshot.tracks.length, 'song') },
    playlists: { text: musicCount(snapshot.playlists.length, 'playlist') },
    artists: { text: musicCount(snapshot.artists.length, 'artist') },
    favorites: { text: `${uiText('music.footer.favorites')}: ${snapshot.favorites.size}` },
    queue: { text: `${uiText('music.footer.queue')}: ${snapshot.upNext.length}` },
    duration: { text: libraryDuration },
    nowPlaying: { text: snapshot.currentTrack ? [snapshot.currentTrack.title, snapshot.currentTrack.artist].filter(Boolean).join(' · ') : '' },
    position: { text: snapshot.currentTrack ? `${formatTime(snapshot.currentTime)} / ${formatTime(snapshot.duration || snapshot.currentTrack.duration || 0)}` : '' },
    library: { text: libraryName(snapshot.libraryMode) },
    shows: { text: snapshot.podcastPath ? String(snapshot.shows.length) : '' },
    episodes: { text: snapshot.podcastPath ? uiText(`music.count.episode.${snapshot.episodes.length === 1 ? 'one' : 'other'}`, { count: snapshot.episodes.length }) : '' },
    inProgress: { text: snapshot.podcastPath ? String(snapshot.episodes.filter(episode => resumePosition(snapshot.episodeProgress[episode.id]) > 0).length) : '' },
    speed: { text: snapshot.currentTrack && isEpisode(snapshot.currentTrack, snapshot.podcastPath) ? `${snapshot.podcastRate}×` : '' }
  }
}

/** The page a tab shows, as the Properties panel inspects it. */
const tabSubject = (store: MusicStore, pluginId: string, instanceId: string | undefined): PluginInspectionSubject =>
  ({ pluginId, surface: 'main_workspace', ...(instanceId ? { instanceId } : {}), view: { ...shownPage(store, instanceId).link } })

/** Valley takes at most this many published facts; the panel itself shows every artist. */
const PUBLISHED_FACTS = 256
const BOOKMARKED = { main_workspace: 'page', left_sidebar: 'panel', right_sidebar: 'player', footer: 'nowPlaying' } as const

/** What Valley reads of a mounted surface without running Music (`ui.published`): its bookmark, and a page's footer details and facts. */
function publishSurface(store: MusicStore, slot: MusicSlot, surfaceId: string, instanceId?: string): () => void {
  const sent = new Map<string, string>()
  const set = (key: string, value: unknown): void => {
    const text = JSON.stringify(value)
    if (sent.get(key) === text) return
    sent.set(key, text)
    const failed = (): void => { if (sent.get(key) === text) sent.delete(key) }
    void api.published.set(key, value, surfaceId).then(result => { if (!result.ok) failed() }, failed)
  }
  let described: { snapshot: MusicSnapshot; page: string } | undefined
  const publish = (): void => {
    const snapshot = store.getSnapshot()
    if (slot !== 'main_workspace') { set(BOOKMARKED[slot], { title: surfaceTitle(snapshot, slot), ...surfaceState(store, slot) }); return }
    const { link } = shownPage(store, instanceId), item = pageItem(snapshot, link)
    set(BOOKMARKED[slot], { title: pageTitle(snapshot, link), ...(item ? { itemId: item.id } : {}), ...link })
    set('footer', { items: footerItems(snapshot) })
    const page = JSON.stringify(link)
    if (described && described.page === page && sameButClock(described.snapshot, snapshot)) return
    described = { snapshot, page }
    let facts: PluginProperty[] = []
    try { facts = properties(snapshot, tabSubject(store, MUSIC_PLUGIN_ID, instanceId), store) } catch { /* The page's item is gone. */ }
    set('properties', facts.slice(0, PUBLISHED_FACTS))
  }
  publish()
  const offs = [store.subscribe(publish), ...(slot === 'main_workspace' ? [subscribePinnedTabs(store, publish)] : [])]
  return () => { offs.forEach((off) => off()) }
}

export function usePublished(slot: MusicSlot, surfaceId: string, instanceId?: string): void {
  const store = useMusicStore()
  React.useEffect(() => store ? publishSurface(store, slot, surfaceId, instanceId) : undefined, [store, slot, surfaceId, instanceId])
}

/** The Properties segment of a Music page (`ui.propertiesSegments`). */
export function PropertiesView({ subject: context }: PluginSegmentViewProps) {
  const { store, snap } = useMusic(false)
  const [, pinnedChanged] = React.useReducer((count: number) => count + 1, 0)
  React.useEffect(() => store ? subscribePinnedTabs(store, pinnedChanged) : undefined, [store])
  return store ? <Properties store={store} snap={snap} context={context} /> : null
}

function Properties({ store, snap, context }: { store: MusicStore; snap: MusicSnapshot; context: MetadataPanelSegmentContext }) {
  // A plain tab arrives as `tab` without a subject: describe that tab (a pinned tab's own view), never the main page.
  const subject = context.subject ?? (context.tab ? tabSubject(store, context.tab.pluginId, context.tab.instanceId) : undefined)
  const view = selectedView(snap, subject)
  let fields: PluginProperty[]
  try { fields = properties(snap, subject, store) } catch { return <p role="status">{api.ui.t('bookmarks.openFailed')}</p> }
  const displayValue = (field: PluginProperty): string => {
    if (typeof field.value === 'boolean') return api.ui.t(field.value ? 'common.yes' : 'common.no')
    if (field.id === 'cover' && isPodcastSubject(snap, subject, store)) return String(field.value || '—')
    if (field.id === 'cover' || field.id === 'image') {
      const path = field.id === 'cover' && view.mode === 'playlist' ? snap.playlistCovers[view.id] : resolveCoverPath(store.getIndexEntries(), String(field.value ?? ''))
      return path || String(field.value || '—')
    }
    return String(field.value ?? '') || '—'
  }
  const rows = (items: PluginProperty[]) => <dl className="props-info-table">{items.map(field => <div className="props-info-row" key={field.id}>
    <dt className="props-info-key">{field.labelKey ? uiText(field.labelKey) : field.label}</dt>
    <dd className="props-info-value">{displayValue(field)}</dd>
  </div>)}</dl>
  const artists = fields.filter(field => field.id.startsWith('artist:'))
  const episode = fields.filter(field => field.id.startsWith('episode:'))
  return <div className="music-properties-frame" data-plugin-widget-layout="fill"><api.ui.ScrollPanel fill><div className="right-panel-body props-info music-info">
    {rows(fields.filter(field => !field.id.startsWith('artist:') && !field.id.startsWith('episode:')))}
    {episode.length > 0 && <section aria-label={uiText('music.properties.nowPlaying')}>
      <h3 className="music-info-heading">{uiText('music.properties.nowPlaying')}</h3>
      {rows(episode)}
    </section>}
    {artists.length > 0 && <section aria-label={uiText('music.info.artistBreakdown')}>
      <h3 className="music-info-heading">{uiText('music.info.artistBreakdown')}</h3>
      {rows(artists)}
    </section>}
  </div></api.ui.ScrollPanel></div>
}

export function NowPlaying() {
  const { store, snap } = useMusic(false)
  const { url, ref } = useMusicCover(store, snap.currentTrack?.id, { eager: true })
  if (!snap.currentTrack) return null
  return <button ref={ref} className="music-now-playing" title={uiText('music.footer.openPlayer')} aria-label={uiText('music.footer.openPlayer')} onClick={() => api.workspace.revealOwnPanel('right_sidebar')}>
    {url ? <img src={url} alt="" /> : <Music />}
    <span>{`${snap.currentTrack.title}${snap.currentTrack.artist ? ` · ${snap.currentTrack.artist}` : ''}`}</span>
  </button>
}
