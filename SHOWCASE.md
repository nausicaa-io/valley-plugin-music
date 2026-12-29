# Music & Podcasts

## Your music and podcasts, always in reach

Play the music and podcasts in your realm without leaving your notes: a library in a tab, a player in the sidebar, playlists, artists and listening history, podcast speed and key moments, and songs or episodes inside any note.

![Music home with playlists, artists and recently played songs beside the player and Up Next](gallery/dark/home.png)

## Your library in a tab

Music turns the audio files in your realm's Music folder into a library: songs with their covers, albums and artists from the files' tags, playlists you make, and a history of what you played. The Music page shows your **Playlists**, an **Artists** row sorted by how many songs each has, **Recently played**, **Most listened** and all **Songs**. A playlist or artist picture plays it with one click, the rest of the card opens its page.

The player sits in the right sidebar with the cover, the seek bar, shuffle and repeat, the songs in **Up Next**, which you reorder by dragging, and the **History**. The status bar keeps the current song, the volume and play, previous and next in reach, so you can switch tabs and keep writing.

![Playlist page with the song that is playing, next to the Music sidebar with playlists and artists](gallery/dark/playlist.png)

The Music sidebar on the left holds **Search songs & playlists** and the sections **Library**, **Favourites**, **Playlists** and **Artists**. A playlist page plays, shuffles, edits and adds songs; right-click a song for **Play Next**, **Play Last**, **Add to playlist** or **New playlist from this song**.

## Podcasts with speed and key moments

![Podcast player with playback speed, key moments and show notes beside the podcast library](gallery/dark/podcast.png)

Point Music at a Podcast folder and the switch in the sidebar opens your shows: **Continue listening** with what is left of each episode, the shows, and the **Latest episodes**. Episodes resume where you stopped. While an episode plays the sidebar becomes a podcast player with playback speed from 0.75× to 2×, 15 seconds back and 30 seconds forward, and a button that marks a key moment. **Key moments** keeps those marks with a note each, also as ticks on the seek bar; **Show notes** shows the guests and description, and **More from** lists the show's other episodes.

## Tidy the details

![Editing a song's title, artist, album, credits, genre, year and lyrics](gallery/dark/editor.png)

Right-click a song and choose **Edit song** to change its title, artist, album and cover, the credits (**Featured artists**, **Songwriter**, **Composer**, **Author**), **Genre**, **Year** and **Lyrics**. Covers come from the images in your Music folder or from a new image. Your changes are kept in the Music library; the tags in your files stay as they are. **Edit episode** does the same for a podcast episode: title, show, host, season, episode number, date, guests, description and key moments.

## Music in your notes

![A note with music code blocks: a playlist, a podcast episode and a show's latest episodes](gallery/dark/codeblock.png)

A `music` code block puts a song, playlist, artist, podcast or episode into a note as a card you play from the note, with its songs or episodes listed below. A note about a project can carry the playlist the team works to, or the episode everyone should hear before a review.

## Your data

- **Offline.** Music has no network access. It plays files from your realm and never looks up covers, lyrics or podcast feeds online.
- **Stored in your realm.** The library, playlists, artist pictures and biographies, edits and listening history are kept in `.valley/plugins/data/nausicaa.music/`; podcast positions in `podcast-progress.json` there. Your media files are never changed, also not when you edit a song.
- **Only two folders.** Music reads only the Music folder and the Podcast folder you choose. Files can be arranged freely inside them.

[repository]: https://github.com/nausicaa-io/valley-plugin-music
