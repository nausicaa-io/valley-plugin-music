# Changelog

## 4.0.0

- Music's id is now `nausicaa.music`. A realm that has Music 3 needs Valley's tool for new plugin ids once (`tooling/realm/move-plugin-ids.mjs`): it moves the library, playlists, history, settings, bookmarks and open tabs; no library file is rewritten, and playback goes on at the saved position. Until then version 4 stays switched off and the old data is left as it is. `valley music …` works as before.
- Needs Valley with plugin SDK 9.3.
- **Back and Forward.** Valley's own Back and Forward step through the playlists, artists, songs and shows of a tab, and between Music and Podcasts. A step never changes a setting and never starts or stops playback.
- **Header.** The title, the Home button and the search field are in Valley's bar above the page. ⌘-click on Home no longer opens a new tab.
- A bookmark or link keeps the page and its library (Music or Podcasts), no longer the search text. Those made before still open as they were saved.
- **Assistant.** The seven combined tools (`music_play`, `music_library`, `music_open`, `music_control`, `music_queue`, `music_playlist`, `music_favorite`) are replaced by 33, one for each command they ran. The preset *Recommended* allows playing, queueing a song or playlist and the transport controls, and asks before a playlist changes; *Blocked* now refuses every one of them.
- **Permissions.** Valley's own default permissions name Music's commands under the old id. In a realm whose permissions were never changed, Valley therefore asks an agent, a connected app or another plugin before 16 commands that ran without a question until now: `toggle`, `seek`, `repeat`, `playlist-shuffle`, `selected-playlist-play`, `selected-playlist-shuffle`, `selected-playlist-next`, `selected-playlist-last`, `remove-from-queue`, `queue-reorder`, `playlist-reorder`, `open-page`, `open-media`, `open-playlist`, `open-artist` and `open-song-artist`. With the preset *Recommended* it also asks before `create-playlist`, `rename-playlist`, `add-to-playlist` and `remove-from-playlist`, as the preset has always said. What you do yourself in Music is not asked.
- An approval of a playback or library command is tied to the song, the queue, the playlist or the artist it was given for: if that has changed since, Valley asks again.
