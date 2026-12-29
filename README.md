<p align="center">
  <img src="gallery/icon.svg" width="80" height="80" alt="">
</p>

<h1 align="center">Music &amp; Podcasts</h1>

<p align="center">
  Play the music and podcasts in your realm without leaving your notes: a library in a tab, a player in the sidebar, playlists, artists and listening history, podcast speed and key moments, and songs or episodes inside any note.
</p>

<p align="center">
  <a href="https://github.com/nausicaa-io"><img src="https://img.shields.io/badge/Valley-plugin-4163e4" alt="Valley plugin"></a>
  <a href="manifest.json"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fnausicaa-io%2Fvalley-plugin-music%2Fmain%2Fmanifest.json&query=%24.version&label=version&color=4163e4" alt="Version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/nausicaa-io/valley-plugin-music?color=4163e4" alt="License"></a>
</p>

<p align="center">
  <a href="https://github.com/nausicaa-io"><img src="https://github.com/nausicaa-io.png?size=56" width="28" height="28" alt="" align="center"></a>&nbsp;
  A plugin for <a href="https://github.com/valley-app">Valley</a> by <a href="https://github.com/nausicaa-io">nausicaa</a>
</p>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="gallery/dark/home.png">
  <img src="gallery/light/home.png" alt="Music home with playlists, artists and recently played songs beside the player and Up Next">
</picture>

## Your library in a tab

Music turns the audio files in your realm's Music folder into a library: songs with their covers, albums and artists from the files' tags, playlists you make, and a history of what you played. The Music page shows your **Playlists**, an **Artists** row sorted by how many songs each has, **Recently played**, **Most listened** and all **Songs**. A playlist or artist picture plays it with one click, the rest of the card opens its page.

The player sits in the right sidebar with the cover, the seek bar, shuffle and repeat, the songs in **Up Next**, which you reorder by dragging, and the **History**. The status bar keeps the current song, the volume and play, previous and next in reach, so you can switch tabs and keep writing.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="gallery/dark/playlist.png">
  <img src="gallery/light/playlist.png" alt="Playlist page with the song that is playing, next to the Music sidebar with playlists and artists">
</picture>

The Music sidebar on the left holds **Search songs & playlists** and the sections **Library**, **Favourites**, **Playlists** and **Artists**. A playlist page plays, shuffles, edits and adds songs; right-click a song for **Play Next**, **Play Last**, **Add to playlist** or **New playlist from this song**.

## Podcasts with speed and key moments

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="gallery/dark/podcast.png">
  <img src="gallery/light/podcast.png" alt="Podcast player with playback speed, key moments and show notes beside the podcast library">
</picture>

Point Music at a Podcast folder and the switch in the sidebar opens your shows: **Continue listening** with what is left of each episode, the shows, and the **Latest episodes**. Episodes resume where you stopped. While an episode plays the sidebar becomes a podcast player with playback speed from 0.75× to 2×, 15 seconds back and 30 seconds forward, and a button that marks a key moment. **Key moments** keeps those marks with a note each, also as ticks on the seek bar; **Show notes** shows the guests and description, and **More from** lists the show's other episodes.

## Tidy the details

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="gallery/dark/editor.png">
  <img src="gallery/light/editor.png" alt="Editing a song's title, artist, album, credits, genre, year and lyrics">
</picture>

Right-click a song and choose **Edit song** to change its title, artist, album and cover, the credits (**Featured artists**, **Songwriter**, **Composer**, **Author**), **Genre**, **Year** and **Lyrics**. Covers come from the images in your Music folder or from a new image. Your changes are kept in the Music library; the tags in your files stay as they are. **Edit episode** does the same for a podcast episode: title, show, host, season, episode number, date, guests, description and key moments.

## Music in your notes

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="gallery/dark/codeblock.png">
  <img src="gallery/light/codeblock.png" alt="A note with music code blocks: a playlist, a podcast episode and a show's latest episodes">
</picture>

A `music` code block puts a song, playlist, artist, podcast or episode into a note as a card you play from the note, with its songs or episodes listed below. A note about a project can carry the playlist the team works to, or the episode everyone should hear before a review.

## Your data

- **Offline.** Music has no network access. It plays files from your realm and never looks up covers, lyrics or podcast feeds online.
- **Stored in your realm.** The library, playlists, artist pictures and biographies, edits and listening history are kept in `.valley/plugins/data/nausicaa.music/`; podcast positions in `podcast-progress.json` there. Your media files are never changed, also not when you edit a song.
- **Only two folders.** Music reads only the Music folder and the Podcast folder you choose. Files can be arranged freely inside them.

## Getting started

1. Put your audio files in a folder of your realm, for example `Music/`, and podcast episodes in another, for example `Podcasts/`.
2. Open Settings → **Music & Podcasts** and enter the folders under **Music folder** and **Podcasts** → **Podcast folder**. The setting shows how many media files it found.
3. Open Music with the headphones icon in the left ribbon.

## Settings

Settings → **Music & Podcasts**:

| Setting | What it does | Default |
| --- | --- | --- |
| **Music folder** | Realm folder scanned for songs; audio and video files become library entries. **Rescan** looks for new or removed files. | Empty |
| **Podcasts** → **Podcast folder** | Realm folder scanned for podcasts. An episode belongs to the show in its Show tag, else to the folder it sits in. | Empty |
| **Show Music** | Off shows only podcasts; the Music folder stays saved. | On |
| **Show Podcasts** | Off shows only music, without the podcast switch; the Podcast folder stays saved. | On |

Music and Podcasts cannot both be off.

## Commands

| Command | What it does |
| --- | --- |
| **Play/Pause** | Plays or pauses the current song or episode. |
| **Next Track** / **Previous Track** | Skips forward or back in Up Next. |
| **Stop** | Stops playback and clears Up Next. |
| **Toggle Shuffle** | Turns shuffle on or off. |
| **Play Selected Playlist** / **Shuffle Selected Playlist** | Plays the playlist selected in the sidebar, in order or shuffled. |
| **Play Selected Playlist Next** / **Add Selected Playlist to Queue** | Puts the selected playlist after the current song or at the end of Up Next. |
| **Refresh Library** | Rescans the Music and Podcast folders. |

The same controls are available from the terminal with `valley music …`; see [CLI.md](CLI.md).

## Music in a note

````markdown
```music
playlist: Studio focus
limit: 3
```
````

Use `song:`, `playlist:`, `artist:`, `podcast:` or `episode:` with a name; `limit:` sets how many songs or episodes are listed below the card.

## Troubleshooting

- **Folder exists, but no supported audio or video files were found there.** Check the folder path in Settings and that the files are audio or video files Valley can play.
- **Folder is not in the current realm index yet.** Wait until Valley has indexed the realm, then choose **Rescan**.
- **This song changed while you were editing.** The song was changed elsewhere; close and reopen **Edit song** to see the latest details.

---

## About this repository

Music library and player with workspace-aware browser, panel, and player views that never roll back live playlists, queues, or playback.

Version 4 uses plugin API 6 and SDK 9.3; its commands, tools, views, bookmarks and published values are declared in `config.json`. Up to version 3.1.14 the plugin’s id was `music`; Valley's tool for new plugin ids (`tooling/realm/move-plugin-ids.mjs`) moves its data folder and tables to `nausicaa.music` once in each realm, and no library file is rewritten. The local player keeps its own id `music` (`src/backend/playback.ts`), because Valley finds the playback positions saved by earlier versions by it. Valley’s persistent media runtime streams local files and prepares the next queued track without reading or decoding the entire file. Music’s backend owns queue advancement, shuffle, repeat, and play history, so closing application windows leaves local playback running. The backend starts with the realm (`runtime.activation.backend: ["startup"]`): it owns the local player and the restorable playback session, which Valley cannot yet wake on demand. Queue transitions follow confirmed end events and are not sample-accurate gapless transitions. Playlist and artist relationships load every page; writes remain atomic. Removing more relationships than the host's 1,000-operation transaction limit reports an error without partially saving them.

This is an external plugin and is not bundled with Valley. An installed copy lives in the realm's `.valley/plugins/packages/github/nausicaa.music/` (installed from GitHub) or `.valley/plugins/packages/local/nausicaa.music/` (installed from a local package). The compiled `runtime/index.js` is included; Valley does not install dependencies or compile plugins on load.

## Installation

Music is installed from its GitHub repository. In Valley, open Settings → **Plugins** → **GitHub**, choose **Add plugin**, paste `https://github.com/nausicaa-io/valley-plugin-music` into **Repository URL** and choose **Check repository**. Pick a branch under **Branch** (normally `main`) and choose **Install**. The repository includes the compiled plugin, so installation needs neither Git nor npm. Updates and branch changes are applied only when you choose them on the plugin's detail page; **Remove installation** keeps your library, playlists and history. Once Music is listed in the Valley Community marketplace, it can also be installed from Settings → **Plugins** → **Community** with **Search community**.

A local copy of this repository can also be placed in `<realm>/.valley/plugins/packages/local/nausicaa.music`.

## Development

Use Node 24.19.0 and npm 11.17.0, and Rust from `rustup` (the toolchain pinned in `rust-toolchain.toml`) with binaryen's `wasm-opt` at the version plugin-tools names. Run `npm ci` and `npm run check` in this directory. The package owns its dependencies, tests, localization, and vendored SDK/tool/testkit archives; no Valley app checkout is required. `npm run check` validates imports, types, tests, builds the artist-credits kernel in `src/wasm/` twice (the bytes must match each other and the `sha256` declared under `runtime.wasm` in `config.json`) and builds `runtime/index.js` and `runtime/assets/credits.wasm`. After a kernel change, commit the digest the build reports. Commit rebuilt runtime files with source changes.

The kernel computes every track's split artist names in one call, matching `trackArtists` exactly (`tests/libraryParity.test.ts` compares both on edge cases and randomized libraries). Music computes them in TypeScript until the kernel loads, when it cannot load, and for input it cannot encode faithfully (control characters in names, unpaired surrogates, libraries above 12 MiB of credit text).

## Song editing and playback

The library is the Music folder and the Podcast folder (Settings → Music & Podcasts) and nothing else: Music observes only those two folders of the realm index, a file moved inside them keeps its track, playlists and history, and a track whose file left both folders is shown as missing. Album, artist and show come from each file's tags and the edits saved in Music, never from how the folders are arranged.

Right-click a song and choose **Edit song** to change its title, artist, album, featured artists, songwriter, author, composer, genre, year, lyrics, or cover. Covers can come from the images in the Music folder (the Podcast folder for episodes and shows), the image chooser, or drag and drop; the cover chooser lists only that folder's images. Metadata is saved in Music’s library, without rewriting media-file tags. Rescanning preserves these edits; a stale editor reports a conflict instead of overwriting newer metadata.

The backend command catalog exposes `library.list/rescan`, `track.read/update/delete`, `playlist.read/create/update/delete`, and `artist.read/update/rename/merge` without opening a Music view. Read before editing and pass the returned `revision` as `expectedRevision`; playlist changes also require `expectedMembersRevision` from `playlist.read`. Artist edits require `expectedAliasesRevision`; merges require both artists’ revisions as `expectedSourceRevision` and `expectedTargetRevision`. Rescans require the tracks collection revision from `library.list`. These commands share the UI’s library operations, read embedded media tags, and save related dataset changes atomically. Before Valley asks about one of them, or about a `playback.*` action, it reads what the command would act on (the current song and Up Next, a track, a playlist, an artist), and reads it again before the approved run. Deleting a track preserves its media file. Renaming keeps the previous artist name as an alias, while merging preserves target metadata and fills missing artwork or biography from the source. The UI’s undo history remains attached to its view. Commands that find a song by name (`play`, `open-media`) search songs only, not podcast episodes.

The page’s bar is Valley’s: Back and Forward, a Home button beside them, the page’s icon and title (Music, Podcasts, playlist, artist, show or song; no path since 11 Nov) and a search field (also Cmd/Ctrl+F; Escape closes it). Back and Forward step through the pages of a tab; a step changes no setting, and a revealed song or the search text is not a step of its own. Video tracks offer Song and Video modes in one segmented control in the right sidebar. The switch matches the standard input height inside a 38px row. Media begins 5px below it in a shared square, height-capped frame; changing modes keeps the title, artist, and controls stationary. Covers fill the frame and videos preserve their proportions without an added black background. The host MediaSurface presents the same media element used for audio, including when presentation moves to PiP or another window. Shared transport commands wait for the host; an unknown outcome is shown without retrying playback. Music’s Stop also clears the upcoming queue.

Enable **Music** in Footer Rail settings for a cover-and-title button that opens the right-sidebar player. Music’s Footer details picker offers song, playlist, artist, favourite, queue, and known-duration totals. Library lists skip playback-clock renders, search results are memoized, and rescans use indexed path membership.

Music’s details panel presents plain key/value rows, cover paths, total duration, and per-artist song counts and minutes. Collaborations count their full duration for each credited artist, with aliases deduplicated per song; unknown durations are listed separately.

The Music home has an Artists row of round artist pictures sorted by song count; the picture plays the artist, the rest opens the artist page. A Music tab shows two beamed musical notes, bouncing in turn while music plays; a Podcasts tab shows the podcast icon, pulsing while an episode plays. The playing artist's picture shows a level-bar equalizer at the bottom, and covers and rows keep the three-bar wave. Home’s header includes the active song while playing or paused. Recently played cards keep their order for the session, refreshing on library refresh or plugin reload while play history continues updating.

## Podcasts

The podcast button in the left panel header switches the library between Music and Podcasts. Set **Podcast folder** in Settings → Music & Podcasts → Podcasts to a realm-relative folder; every audio or video file inside it, at any depth, is an episode. The Music and Podcast folders are the only folders that matter: inside them files can be arranged freely. An episode belongs to the show named in its Show (album) tag or in its edited Show, else to the humanized name of the folder it sits in, so one show can span folders and one folder can hold several shows. A show's cover is the one chosen for it, else an image named after the show next to its episodes, else a `cover`, `folder` or `artwork` image in a folder only that show uses, else the first episode's embedded art. Episodes share the tracks dataset, playback, queue and history with songs but stay out of the music views. Episodes resume where they were left. While an episode is loaded the right sidebar becomes a podcast player: Listen and Watch modes, playback speed (0.75× to 2×, applied to episodes only), 15-second back and 30-second forward, and a button that marks a key moment, with no queue, history, previous or next. Below it, Key moments (jump, rename in place, remove; also shown as dots on the progress bar), Show notes and More from the show. Clicking the cover artwork (not the video) switches music and podcast players to a compact layout; clicking the small cover, or the title row when there is no artwork, switches back. The compact layout is a small cover (only when there is artwork) with the title beside it and no artwork or Listen/Watch switch, leaving more room for the lists below; the choice is saved (`playerCompact`). Key-moment ticks on the progress bar snap the scrubber when it comes within 10 px. Right-click an episode and choose **Edit episode** for its title, show, host, season, episode number, published date, guests, description and key moments; the cover comes first and shows the artwork currently used. Listening positions are kept in the plugin data file `podcast-progress.json` (at most 300 episodes; older positions saved in the `podcastProgress` setting are still read), key moments and the speed in the plugin settings (`podcastMoments`, `podcastRate`).

## Workflow integration

The backend explicitly registers its supported blocks through `registerWorkflowContribution`. Workflow calls the owning operations with their original authentication, cancellation, grants, revisions, and receipts. The catalogue publishes Draft-07 parameter and port contracts; credential administration and approval bypasses are excluded. Workflow availability is configured separately in Workflow → Plugins. Existing account, connection, and profile settings remain owned by this plugin.

Workflow output collections are explicit: `library.list` → `$.rows`. Selectors are relative to each execution item’s `json`. Library listing deliberately selects rows, preserving parallel row revisions and the collection revision as metadata. Playback snapshots, nullable playlists, song IDs, artist aliases and rescan findings have no collection selector.

## License

MIT — see [LICENSE](LICENSE).
