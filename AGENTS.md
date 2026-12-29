# Music & Podcasts

Music & Podcasts is a music and podcast library and player with page, sidebar, player and footer views.

## Decisions

### Library

- The library is the Music folder and the Podcast folder only (18 Nov): the plugin observes just those two index scopes, cover choosers list only the images of that library's folder, and the arrangement inside the folders carries no meaning. A show is the episode's Show (album) tag or edited Show, else its folder name.
- Podcast mode is a library mode toggled from the left panel header; the podcast folder is a realm-relative setting in its own Podcasts settings section.
- Show Music and Show Podcasts are two switches (8 Dec): with only one on, that library is the only one shown (sidebar, page, tabs) and the panel's library switch is hidden; with both on, both are shown. They are never both off: switching off the last one switches the other on (a both-off state saved before 3.1.11 shows both, with both switches on). Switching one off never clears its saved folder.
- Each track's realm path is stored in the `tracks` dataset and does not follow file moves: repoint those paths with Music disabled before moving or renaming the library folders.
- Recently played cards keep their session order during playback, pause, metadata edits and navigation; their order refreshes only on an explicit library refresh or plugin reload. Play history keeps recording normally.

### Playback

- The local player's id and every descriptor's `sourceId` stay `music`, although the plugin is `nausicaa.music` (29 Dec): Valley finds the playback positions of earlier versions by them (`tests/savedPositions.test.ts`).
- Every command that changes something names a revision, the backend ones through `revisionHandlers` (`src/backend/commands.ts`): the current song and Up Next, never the clock (29 Dec).
- Previous stays enabled on the first song and restarts it.
- Playback scrubbers follow the pointer locally and coalesce seeks: at most one in flight, the last value always sent.
- Now-playing artwork (Player and footer) loads eagerly and never waits on lazy visibility; list rows stay lazy, and visibility observers read the newest entry of a delivery.

### Page

- The bar above the page is Valley's (29 Dec): Music only reports it (`pageHeader` in `src/surfaces.tsx`), with Home as the leading button, the page's icon and title, and the search field. No breadcrumb or path (11 Nov); the title names the open page (Music, Podcasts, playlist, artist, show, song). Never a second Home/Search row in the page.
- Back and Forward are Valley's (29 Dec): Music keeps no history of its own. A page is a place (`pagePlace`), `showPlace` opens no tab and writes no setting, and a revealed song or the search text is never part of a place. State saved before 4.0.0 (without a library, with search text) still opens.
- Cards use square covers with 6px corners and a quiet title/subtitle pair below, no card shadow. Recently played and Continue listening are one horizontally scrolling shelf.
- Every page list (songs, Most listened, artist, playlist and podcast episodes) uses compact rows: 1px list gap and 4px row corners.

### Left sidebar

- The left sidebar keeps its current design. Artists are listed under Playlists with round avatars.
- Covers in the left sidebar (songs, playlists, artists, shows, episodes) only play and never open the page; the rest of the row opens it.

### Right sidebar and player

- Properties tabs are ordered Music first, then Info; preserve the saved Music-specific tab order.
- The Song/Video mode switch is one segmented pill in one standard 38px bar using `--search-field-height`. The row is reserved even for audio-only tracks; media starts 5px below it.
- Cover and video share one square, height-capped frame so switching modes never moves the title, artist or transport controls. Media uses the available width, keeps its proportions, stays within the sidebar height and has a transparent background with 2px corners.
- Video corners are 2px on the visible video rectangle itself: size the video element to its intrinsic aspect ratio within the fixed frame (rounding only the surrounding square leaves letterboxed corners sharp).
- Give the sandboxed `MediaSurface` an explicit fill layout inside its fixed frame and keep its presentation stable through clock, seek, pause and unrelated player updates; flicker checks cover both playing and paused states.
- Media and transport controls stay fixed while Up Next and History scroll beneath them; scrolling never shifts the cover or video frame.
- Sections (music and podcast): headers, rows, icons and chevrons keep 6px inner padding so nothing touches the sidebar edge, and collapsed sections stack tightly (4px gap).
- Podcast sidebar: Key moments, Show notes and More-from rows use the full sidebar width (no 24px indent). Key-moment times use the Core-badge pill style, and progress-bar ticks snap the scrubber within 10px. The moment note and show notes are borderless inline fields with no box or hover fill while typing, and both must accept typing.
- In podcast mode the Properties panel shows show/library and Now playing episode properties, never the last music artist or playlist.
- Metadata uses plain Info-style key/value rows, not input boxes, with total duration and per-artist track/minute breakdowns; covers display only their realm path.

### Tabs (14 Nov)

- Every Music tab has its own library and the left panel always shows the focused tab's; the panel toggle switches the focused tab itself (a ⌘-clicked tab remembers it in `tabLibraries`).
- Tabs read Music or Podcasts only at home, else the playlist, artist, song or show, set by the plugin for hidden tabs too.
- A plain click on the open-page button does nothing while a Music tab is focused; otherwise it reveals the open tab of the playing library, else the first open Music or Podcast tab, else the main tab.
- Animated icons belong only to tab icons: a Music tab shows Ionicons' musical notes (`IoIosMusicalNotes`, two beamed notes) still at rest and, while music plays, the same notes split into the left note with the beam and the right note, bouncing alternately; a Podcast tab shows the podcast icon, pulsing while an episode plays. Only the playing library animates, never Music and Podcast tabs together; the right-sidebar player tab follows the loaded item. Monochrome, through the host's standard playing motion.
- In-plugin playing marks keep the three-bar wave (the artist card uses the level-bar equalizer at the bottom). Music never changes the shared host audio artwork used by audio file tabs, the footer or the audio viewer.

### Footer

- The now-playing footer item renders nothing when no track is selected, not even a music icon. It uses only the host footer hover background over its entire hit area and 1px horizontal padding; keep the player-opening action and accessible label while a track is selected.
- Footer details omit Missing files entirely. The duration value contains only the formatted time, without a "Library duration" prefix; the descriptive label stays in the options picker.

### Settings and editor

- Each folder input (Music and Podcast) and its Rescan button stay on one line, with the media-file count inside that row's description text, coloured `--tint-green-text`; never a separate status or Rescan row.
- The song editor keeps Lyrics at least 68px tall when resized and aligns the Cover selector and image action buttons along their bottom edge.
