# Changelog

## 4.0.0

- Music's id is now `nausicaa.music`. Valley moves the library, playlists, history, settings, bookmarks and open tabs over; no library file is rewritten, and playback goes on at the saved position. `valley music …` works as before.
- Needs Valley with plugin SDK 9.3.
- **Back and Forward.** Valley's own Back and Forward step through the playlists, artists, songs and shows of a tab, and between Music and Podcasts. A step never changes a setting and never starts or stops playback.
- **Header.** The title, the Home button and the search field are in Valley's bar above the page. ⌘-click on Home no longer opens a new tab.
- A bookmark or link keeps the page and its library (Music or Podcasts), no longer the search text. Those made before still open as they were saved.
- **Assistant.** The seven combined tools (`music_play`, `music_library`, `music_open`, `music_control`, `music_queue`, `music_playlist`, `music_favorite`) are replaced by 33, one for each command they ran. The preset *Recommended* allows playing, queueing a song or playlist and the transport controls, and asks before a playlist changes; *Blocked* now refuses every one of them.
- An approval of a playback or library command is tied to the song, the queue, the playlist or the artist it was given for: if that has changed since, Valley asks again.
