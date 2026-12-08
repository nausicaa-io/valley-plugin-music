import { React, api } from './runtime'
import type { FC, ReactNode } from 'react'
import { assetUrlForRelPath } from '@valley/plugin-sdk/fileTypes'
import { useMusic, useMusicCover, useMusicSelector, useMusicStore } from './hooks'
import { ArtistLinks } from './ArtistLinks'
import { tracksForArtist } from './artists'
import { coverCropStyle, resolveCoverPath, searchTracks } from './data'
import { useArtistMenu, usePlaylistMenu, useSongMenu } from './SongMenu'
import type { Artist, Playlist, Track } from './types'
import type { MusicSnapshot } from './store'
import { musicCount, uiText } from './localization'
import {
  ChevronDown,
  ChevronRight,
  Heart,
  ImageOff,
  ListMusic,
  Music,
  Pause,
  Play,
  Search,
  User,
  X,
  AlertTriangle,
  Podcast
} from './icons'
import { PodcastPanelBody } from './PodcastViews'
import { isNewTabClick, navigateOrOpenTab, onMiddleClick, openPageTargetInNewTab } from './pageNavigator'

/** The cover slot when a cover has no image, or its image fails to load: a centred image-off glyph. */
export const CoverPlaceholder: FC<{ className?: string }> = ({ className = '' }) => (
  <span className={`music-cover-placeholder ${className}`} aria-hidden>
    <ImageOff />
  </span>
)

/** An image that renders `fallback` instead of the browser's broken-image box when its file is missing. */
export const CoverImg: FC<React.ImgHTMLAttributes<HTMLImageElement> & { fallback: ReactNode }> = ({ fallback, src, ...img }) => {
  const [failed, setFailed] = React.useState<string | null>(null)
  if (!src || failed === src) return <>{fallback}</>
  return <img {...img} src={src} onError={() => setFailed(src)} />
}

export const Cover: FC<{ trackId?: string; size?: number }> = ({ trackId, size = 32 }) => {
  const store = useMusicStore()
  const { url, ref } = useMusicCover(store, trackId)
  return (
    <span ref={ref} className={`music-cover ${url ? '' : 'music-cover-empty'}`} style={{ display: 'grid', width: size, height: size }}>
      {url ? <img className="music-cover" style={{ width: size, height: size }} src={url} alt="" loading="lazy" /> : <Music />}
    </span>
  )
}

/**
 * A song row. The cover is always the play button — click it to play instantly.
 * When `onOpen` is set (the left panel) clicking the rest of the row navigates
 * the content page to this song; without it (the content page) the row only
 * plays. `data-track-id` lets the page scroll to / flash this row.
 */
type SongRowProps = {
  track: Track
  onPlay: () => void
  onOpen?: (event: React.MouseEvent) => void
  onMenu?: (e: React.MouseEvent, track: Track) => void
}

const ROW_ACTIVE = 1, ROW_PLAYING = 2, ROW_MISSING = 4, ROW_FAVORITE = 8

/** Long lists render one row per song: each row keeps its latest handlers and re-renders only when its own song or state changes. */
export const SongRow: FC<SongRowProps> = (props) => {
  const latest = React.useRef(props)
  React.useLayoutEffect(() => { latest.current = props })
  const handlers = React.useMemo(() => ({
    play: () => latest.current.onPlay(),
    open: (event: React.MouseEvent) => latest.current.onOpen?.(event),
    menu: (event: React.MouseEvent, track: Track) => latest.current.onMenu?.(event, track)
  }), [])
  const View = songRowView()
  return <View track={props.track} handlers={handlers} canOpen={Boolean(props.onOpen)} canMenu={Boolean(props.onMenu)} language={api.ui.language()} />
}

type SongRowViewProps = {
  track: Track
  handlers: { play: () => void; open: (event: React.MouseEvent) => void; menu: (event: React.MouseEvent, track: Track) => void }
  canOpen: boolean
  canMenu: boolean
  language: string
}

let memoSongRowView: FC<SongRowViewProps> | null = null
const songRowView = (): FC<SongRowViewProps> => (memoSongRowView ??= React.memo(SongRowView))

const SongRowView: FC<SongRowViewProps> = ({ track, handlers, canOpen, canMenu }) => {
  const store = useMusicStore()
  const select = React.useCallback((snap: MusicSnapshot) => {
    const active = snap.currentTrack?.id === track.id
    return (active ? ROW_ACTIVE : 0) | (active && snap.isPlaying ? ROW_PLAYING : 0) | (snap.missing.has(track.id) ? ROW_MISSING : 0) | (snap.favorites.has(track.id) ? ROW_FAVORITE : 0)
  }, [track.id])
  const state = useMusicSelector(select)
  const active = Boolean(state & ROW_ACTIVE), playing = Boolean(state & ROW_PLAYING)
  const onOpen = canOpen ? handlers.open : undefined
  const onPlay = handlers.play
  const actionLabel = playing ? uiText('auto.781961bc81c2') : uiText('auto.5d12bd53552c')
  const onAction = active ? () => store?.togglePlay() : onPlay
  return (
    <div
      className={`music-row ${active ? 'active' : ''} ${onOpen ? 'nav' : ''}`}
      data-track-id={track.id}
      onClick={onOpen}
      onAuxClick={onOpen ? onMiddleClick(onOpen) : undefined}
      onDoubleClick={onOpen ? undefined : onPlay}
      onContextMenu={canMenu ? (e) => handlers.menu(e, track) : undefined}
      role="button"
      tabIndex={0}
    >
      <button
        className="music-row-play"
        title={actionLabel}
        aria-label={actionLabel}
        onClick={(e) => {
          e.stopPropagation()
          onAction()
        }}
      >
        <Cover trackId={track.id} />
        {active && (
          <span className={`music-row-wave ${playing ? '' : 'paused'}`}>
            <span className="music-row-wave-bar" />
            <span className="music-row-wave-bar" />
            <span className="music-row-wave-bar" />
          </span>
        )}
        <span className="music-row-playicon">{playing ? <Pause /> : <Play />}</span>
      </button>
      <div className="music-row-meta">
        <span className="music-row-title">{track.title}</span>
        <span className="music-row-artist">
          <ArtistLinks track={track} fallback={track.file.split('/').pop()} />
        </span>
      </div>
      {state & ROW_MISSING ? (
        <span className="music-row-missing" title={uiText('auto.2e9bf2bca95b')}>
          <AlertTriangle />
        </span>
      ) : null}
      <button
        className={`music-row-fav ${state & ROW_FAVORITE ? 'on' : ''}`}
        title={uiText('auto.9704b6631f6a')}
        aria-label={uiText('auto.9704b6631f6a')}
        onClick={(e) => {
          e.stopPropagation()
          void store?.toggleFavorite(track.id)
        }}
      >
        <Heart />
      </button>
    </div>
  )
}

/** A playlist row in the left panel: click the cover to play it instantly,
 *  click the rest of the row to open it in the content page. */
const PlaylistRow: FC<{
  name: string
  count: number
  active: boolean
  coverPath: string | null
  coverStyle?: React.CSSProperties
  onOpen: (event: React.MouseEvent) => void
  onPlay: () => void
  onMenu: (e: React.MouseEvent) => void
}> = ({ name, count, active, coverPath, coverStyle, onOpen, onPlay, onMenu }) => {
  const { store, snap } = useMusic(false)
  const actionLabel = active && snap.isPlaying ? uiText('auto.781961bc81c2') : uiText('auto.a158f4f6ab64')
  const onAction = active ? () => store?.togglePlay() : onPlay
  return (
    <div
      className={`music-row nav ${active ? 'active' : ''}`}
      onClick={onOpen}
      onAuxClick={onMiddleClick(onOpen)}
      onContextMenu={onMenu}
      role="button"
      tabIndex={0}
    >
      <button
        className="music-row-play"
        title={actionLabel}
        aria-label={actionLabel}
        onClick={(e) => {
          e.stopPropagation()
          onAction()
        }}
      >
        <CoverImg
          className="music-cover"
          style={{ width: 32, height: 32, ...coverStyle }}
          src={coverPath ? assetUrlForRelPath(coverPath) : undefined}
          alt=""
          loading="lazy"
          fallback={
            <span className="music-cover music-cover-empty" style={{ width: 32, height: 32 }}>
              <ListMusic />
            </span>
          }
        />
        {active && (
          <span className={`music-row-wave ${snap.isPlaying ? '' : 'paused'}`}>
            <span className="music-row-wave-bar" />
            <span className="music-row-wave-bar" />
            <span className="music-row-wave-bar" />
          </span>
        )}
        <span className="music-row-playicon">{active && snap.isPlaying ? <Pause /> : <Play />}</span>
      </button>
      <div className="music-row-meta">
        <span className="music-row-title">{name}</span>
        <span className="music-row-artist">
          {musicCount(count, 'song')}
        </span>
      </div>
    </div>
  )
}

/** An artist row: round avatar plays everything credited to them,
 *  the rest of the row opens the artist page. */
const ArtistRow: FC<{
  artist: Artist
  count: number
  imageUrl: string | null
  imageStyle?: React.CSSProperties
  trackId?: string
  active?: boolean
  onOpen: (event: React.MouseEvent) => void
  onPlay: () => void
  onMenu: (e: React.MouseEvent) => void
}> = ({ artist, count, imageUrl: customImage, imageStyle, trackId, active = false, onOpen, onPlay, onMenu }) => {
  const { store, snap } = useMusic(false)
  const { url, ref } = useMusicCover(store, customImage ? undefined : trackId)
  const imageUrl = customImage ?? url
  return (
    <div ref={ref} className="music-row nav" onClick={onOpen} onAuxClick={onMiddleClick(onOpen)} onContextMenu={onMenu} role="button" tabIndex={0}>
      <button
        className="music-row-play artist"
        title={uiText('auto.124eed498a01')}
        aria-label={uiText('auto.124eed498a01')}
        onClick={(e) => {
          e.stopPropagation()
          if (active) store?.togglePlay()
          else onPlay()
        }}
      >
        {imageUrl ? (
          <img
            className="music-cover artist"
            style={{ width: 32, height: 32, ...(customImage ? imageStyle : undefined) }}
            src={imageUrl}
            alt=""
            loading="lazy"
          />
        ) : (
          <span className="music-cover artist music-cover-empty" style={{ width: 32, height: 32 }}>
            <User />
          </span>
        )}
        {active && (
          <span className={`music-row-wave artist ${snap.isPlaying ? '' : 'paused'}`}>
            <span className="music-row-wave-bar" />
            <span className="music-row-wave-bar" />
            <span className="music-row-wave-bar" />
          </span>
        )}
        <span className="music-row-playicon">
          {active && snap.isPlaying ? <Pause /> : <Play />}
        </span>
      </button>
      <div className="music-row-meta">
        <span className="music-row-title">{artist.name}</span>
        <span className="music-row-artist">
          {musicCount(count, 'song')}
        </span>
      </div>
    </div>
  )
}

export const Section: FC<{
  id: string
  title: string
  icon: ReactNode
  count: number
  children: ReactNode
  open: boolean
  onOpenChange: (open: boolean) => void
  action?: ReactNode
  /** Makes the title a link (e.g. to a page listing everything in the section). */
  onTitleClick?: () => void
}> = ({ id, title, icon, count, children, open, onOpenChange, action, onTitleClick }) => {
  return (
    <div className="music-section" data-music-section={id}>
      <button className="music-section-head" onClick={() => onOpenChange(!open)}>
        {open ? <ChevronDown /> : <ChevronRight />}
        {icon}
        {onTitleClick ? (
          <span
            className="music-section-title link"
            role="link"
            tabIndex={0}
            onClick={(e) => {
              e.stopPropagation()
              onTitleClick()
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return
              e.stopPropagation()
              onTitleClick()
            }}
          >
            {title}
          </span>
        ) : (
          <span className="music-section-title">{title}</span>
        )}
        {action}
        <span className="music-section-count">{count}</span>
      </button>
      {open && <div className="music-section-body">{children}</div>}
    </div>
  )
}

export const Panel: FC = () => {
  const { store, snap } = useMusic(false)
  const {
    tracks,
    favorites,
    playlists,
    playlistTracks,
    playlistCovers,
    currentPlaylistId,
    artists,
    loading,
    musicPath
  } = snap

  const { openSongMenu, songEditor } = useSongMenu()
  const { openPlaylistMenu } = usePlaylistMenu()
  const { openArtistMenu } = useArtistMenu()
  const [addingPlaylist, setAddingPlaylist] = React.useState(false)
  const [newPlName, setNewPlName] = React.useState('')
  const newPlRef = React.useRef<HTMLInputElement>(null)
  const query = snap.leftPanelSearch
  const libraryArtists = React.useMemo(
    () => artists
      .filter((artist) => tracksForArtist(tracks, artist).length > 0)
      .sort((a, b) => a.name.localeCompare(b.name)),
    [artists, tracks]
  )

  React.useEffect(() => {
    if (addingPlaylist) newPlRef.current?.focus()
  }, [addingPlaylist])

  if (!store) return null

  const favoriteTracks = tracks.filter((t) => favorites.has(t.id))

  const q = query.trim().toLowerCase()
  const searching = q.length > 0
  const songResults = searching ? searchTracks(tracks, q, false) : []
  const playlistResults = searching ? playlists.filter((pl) => pl.name.toLowerCase().includes(q)) : []
  const artistResults = searching
    ? artists.filter(
        (a) =>
          a.name.toLowerCase().includes(q) ||
          (a.aliases ?? []).some((al) => al.toLowerCase().includes(q))
      )
    : []
  const noMatches =
    searching && songResults.length === 0 && playlistResults.length === 0 && artistResults.length === 0

  const renderArtist = (a: Artist): ReactNode => {
    const list = tracksForArtist(tracks, a)
    const imagePath = resolveCoverPath(store.getIndexEntries(), a.image)
    const imageUrl = imagePath
      ? assetUrlForRelPath(imagePath)
      : null
    return (
      <ArtistRow
        key={a.id}
        artist={a}
        count={list.length}
        imageUrl={imageUrl}
        imageStyle={coverCropStyle(snap.coverCrops[`artist:${a.id}`], a.image, '50%')}
        trackId={list[0]?.id}
        active={!!snap.currentTrack && list.some(track => track.id === snap.currentTrack!.id)}
        onOpen={(e) => navigateOrOpenTab(e, store, { kind: 'artist', id: a.id }, () => store.showArtist(a.id))}
        onPlay={() => list.length && store.playQueue(list, 0, null)}
        onMenu={(e) => openArtistMenu(e, list)}
      />
    )
  }

  const renderPlaylist = (pl: Playlist): ReactNode => {
    const list = playlistTracks[pl.id] ?? []
    return (
      <PlaylistRow
        key={pl.id}
        name={pl.name}
        count={list.length}
        active={currentPlaylistId === pl.id}
        coverPath={playlistCovers[pl.id] ?? null}
        coverStyle={coverCropStyle(snap.coverCrops[`playlist:${pl.id}`], pl.cover, '4px')}
        onOpen={(e) => navigateOrOpenTab(e, store, { kind: 'playlist', id: pl.id }, () => store.showPlaylist(pl.id))}
        onPlay={() => list.length && store.playQueue(list, 0, pl.id)}
        onMenu={(e) => openPlaylistMenu(e, pl.id)}
      />
    )
  }

  const submitNewPlaylist = async (): Promise<void> => {
    const name = newPlName.trim()
    setAddingPlaylist(false)
    setNewPlName('')
    if (name) await store.createPlaylist(name)
  }

  const podcastMode = snap.panelLibraryMode === 'podcast'
  // ⌘/middle click opens the sidebar's library in a new tab; a plain click shows it in the main Music tab.
  const openLibraryPage = (event: React.MouseEvent): void => {
    if (isNewTabClick(event)) {
      openPageTargetInNewTab(store, { kind: podcastMode ? 'podcasts' : 'home' })
      return
    }
    store.revealLibraryPage(podcastMode ? 'podcast' : 'music')
  }
  const switchLabel = uiText(podcastMode ? 'music.mode.toMusic' : 'music.mode.toPodcasts')
  const header = (
    <div className="panel-header">
      <span className="panel-title">{podcastMode ? uiText('music.podcasts') : uiText('auto.131260cbfbb0')}</span>
      <div className="music-panel-actions">
        {!snap.libraryLock && <button
          className="music-mode-toggle"
          onClick={() => {
            store.setLeftPanelSearch('')
            store.showLibrary(podcastMode ? 'music' : 'podcast')
          }}
          aria-label={switchLabel}
          title={switchLabel}
        >
          {podcastMode ? <Music /> : <Podcast />}
        </button>}
        <button
          className="plugin-open-page"
          onClick={openLibraryPage}
          onAuxClick={onMiddleClick(openLibraryPage)}
          aria-label={uiText('auto.9ee309dcedc9')}
          title={uiText('auto.9ee309dcedc9')}
        />
      </div>
    </div>
  )

  if (podcastMode) {
    return (
      <div className="panel music-panel">
        {header}
        <PodcastPanelBody />
      </div>
    )
  }

  return (
    <div className="panel music-panel">
      {songEditor}
      {header}
      <div className="panel-body hidescrollbar">
        {snap.libraryError ? (
          <div className="music-empty" role="alert">{snap.libraryError}</div>
        ) : loading && tracks.length === 0 ? (
          <div className="music-empty">{uiText('auto.78df555a3a52')}</div>
        ) : tracks.length === 0 ? (
          <div className="music-empty">
            {musicPath ? <>{uiText('auto.831bef6ea1ed')}{' '}<code>{musicPath}</code> {uiText('auto.ee711996ebe4')}</> : uiText('music.library.chooseFolder')}</div>
        ) : (
          <>
            <div className="search-field-row">
              <div className="music-search search-field">
                <Search className="search-field-icon" />
                <input
                  className="search-field-input"
                  value={query}
                  placeholder={uiText('auto.7b3ba9f01de0')}
                  onChange={(e) => store.setLeftPanelSearch(e.target.value)}
                  onKeyDown={(e) => e.key === 'Escape' && store.setLeftPanelSearch('')}
                />
                {query && (
                  <button
                    className="search-field-action"
                    onClick={() => store.setLeftPanelSearch('')}
                    aria-label={uiText('auto.67300d0fed7c')}
                    title={uiText('auto.67300d0fed7c')}
                  >
                    <X />
                  </button>
                )}
              </div>
            </div>
            {searching ? (
              noMatches ? (
                <div className="music-empty small">{uiText('auto.8ba67db2da41')}{' '}{query.trim()}”.</div>
              ) : (
                <>
                  {artistResults.length > 0 && (
                    <div className="music-results">
                      <div className="music-results-label">{uiText('auto.1528d87e634e')}</div>
                      {artistResults.map(renderArtist)}
                    </div>
                  )}
                  {playlistResults.length > 0 && (
                    <div className="music-results">
                      <div className="music-results-label">{uiText('auto.77b69f32c878')}</div>
                      {playlistResults.map(renderPlaylist)}
                    </div>
                  )}
                  {songResults.length > 0 && (
                    <div className="music-results">
                      <div className="music-results-label">{uiText('auto.e1404b4267e4')}</div>
                      {songResults.map((track, i) => (
                        <SongRow
                          key={track.id}
                          track={track}
                          onOpen={(e) => navigateOrOpenTab(e, store, { kind: 'song', id: track.id }, () => store.revealSong(track.id))}
                          onPlay={() => store.playQueue(songResults, i, null)}
                          onMenu={openSongMenu}
                        />
                      ))}
                    </div>
                  )}
                </>
              )
            ) : (
              <>
                <Section
                  id="songs"
                  title={uiText('auto.b8100f5ba8bd')}
                  icon={<Music />}
                  count={tracks.length}
                  open={snap.leftPanelSections.songs}
                  onOpenChange={(open) => store.setLeftPanelSection('songs', open)}
                >
                  {tracks.map((track, i) => (
                    <SongRow
                      key={track.id}
                      track={track}
                      onOpen={(e) => navigateOrOpenTab(e, store, { kind: 'song', id: track.id }, () => store.revealSong(track.id))}
                      onPlay={() => store.playQueue(tracks, i, null)}
                      onMenu={openSongMenu}
                    />
                  ))}
                </Section>

                <Section
                  id="favorites"
                  title={uiText('auto.e6ccc0fdea85')}
                  icon={<Heart />}
                  count={favoriteTracks.length}
                  open={snap.leftPanelSections.favorites}
                  onOpenChange={(open) => store.setLeftPanelSection('favorites', open)}
                >
                  {favoriteTracks.length === 0 ? (
                    <div className="music-empty small">{uiText('auto.6dfaf139840f')}</div>
                  ) : (
                    favoriteTracks.map((track, i) => (
                      <SongRow
                        key={track.id}
                        track={track}
                        onOpen={(e) => navigateOrOpenTab(e, store, { kind: 'song', id: track.id }, () => store.revealSong(track.id))}
                        onPlay={() => store.playQueue(favoriteTracks, i, null)}
                        onMenu={openSongMenu}
                      />
                    ))
                  )}
                </Section>

                <Section
                  id="playlists"
                  title={uiText('auto.77b69f32c878')}
                  icon={<ListMusic />}
                  count={playlists.length}
                  open={snap.leftPanelSections.playlists}
                  onOpenChange={(open) => store.setLeftPanelSection('playlists', open)}
                >
                  {addingPlaylist && (
                    <div className="music-newpl">
                      <input
                        ref={newPlRef}
                        value={newPlName}
                        placeholder={uiText('auto.544f7553c85a')}
                        onChange={(e) => setNewPlName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void submitNewPlaylist()
                          if (e.key === 'Escape') {
                            setAddingPlaylist(false)
                            setNewPlName('')
                          }
                        }}
                        onBlur={() => void submitNewPlaylist()}
                      />
                    </div>
                  )}
                  {playlists.length === 0 && !addingPlaylist ? (
                    <div className="music-empty small">{uiText('auto.7fde85a9da87')}</div>
                  ) : (
                    playlists.map(renderPlaylist)
                  )}
                </Section>

                {libraryArtists.length > 0 && (
                  <Section
                    id="artists"
                    title={uiText('auto.1528d87e634e')}
                    icon={<User />}
                    count={libraryArtists.length}
                    open={snap.leftPanelSections.artists}
                    onOpenChange={(open) => store.setLeftPanelSection('artists', open)}
                  >
                    {libraryArtists.map(renderArtist)}
                  </Section>
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  )
}
