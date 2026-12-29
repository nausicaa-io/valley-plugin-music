import type { PluginBackendCommandContext, PluginBackendOperationContext } from '@valley/plugin-sdk'
import { MusicLibrary, refusal } from '../library'
import { parsePlaybackAction } from '../playback'
import { shortRevision } from '../revision'
import { libraryHandlers } from './library'
import type { MusicPlayback } from './playback'

type Handler = (input: unknown, context: PluginBackendOperationContext) => Promise<unknown>

/**
 * The exports `ui.commands` in config.json names. They load with the entry, before the backend itself, so each looks its
 * handler up when it is called.
 */
let handlers: Readonly<Record<string, Handler>> = {}
export function bindCommands(next: Readonly<Record<string, Handler>>): () => void {
  handlers = next
  return () => { if (handlers === next) handlers = {} }
}
const command = (name: string) => async (input: unknown, context: PluginBackendCommandContext): Promise<unknown> => {
  const run = handlers[name]
  if (!run) throw refusal('NOT_READY', 'Music is not running')
  return run(input, context)
}

export const commandPlaybackSnapshot = command('commandPlaybackSnapshot')
export const commandPlaybackAction = command('commandPlaybackAction')
export const commandLibraryList = command('commandLibraryList')
export const commandLibraryRescan = command('commandLibraryRescan')
export const commandTrackRead = command('commandTrackRead')
export const commandTrackUpdate = command('commandTrackUpdate')
export const commandTrackDelete = command('commandTrackDelete')
export const commandTrackRestore = command('commandTrackRestore')
export const commandPlaylistRead = command('commandPlaylistRead')
export const commandPlaylistCreate = command('commandPlaylistCreate')
export const commandPlaylistUpdate = command('commandPlaylistUpdate')
export const commandPlaylistDelete = command('commandPlaylistDelete')
export const commandArtistRead = command('commandArtistRead')
export const commandArtistUpdate = command('commandArtistUpdate')
export const commandArtistRename = command('commandArtistRename')
export const commandArtistMerge = command('commandArtistMerge')
export const commandArtistUnmerge = command('commandArtistUnmerge')
export const commandPlaybackRevision = command('commandPlaybackRevision')
export const commandTrackRevision = command('commandTrackRevision')
export const commandPlaylistRevision = command('commandPlaylistRevision')
export const commandArtistRevision = command('commandArtistRevision')
export const commandArtistMergeRevision = command('commandArtistMergeRevision')
export const commandArtistUnmergeRevision = command('commandArtistUnmergeRevision')
export const commandLibraryRevision = command('commandLibraryRevision')

export function commandHandlers(playback: MusicPlayback): Record<string, Handler> {
  return {
    ...libraryHandlers(),
    commandPlaybackSnapshot: async (_input, context) => { context.cancellation.throwIfAborted(); return playback.read() },
    commandPlaybackAction: async (input, context) => playback.dispatch(parsePlaybackAction(input), context.cancellation, context.api)
  }
}

const fields = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const id = (value: unknown): string => { if (typeof value !== 'string' || !value.trim() || value.length > 256) throw refusal('INVALID_INPUT', 'An ID is required'); return value }

/** What a command would change, as it is now: Valley asks before the preview and again before the approved run. */
export function revisionHandlers(playback: MusicPlayback): Record<string, Handler> {
  const library = (read: (library: MusicLibrary, input: Record<string, unknown>) => Promise<unknown>): Handler => async (request, context) => {
    context.cancellation.throwIfAborted()
    return read(new MusicLibrary(context.api, path => context.api.media.readMetadata(path)), fields(fields(request).input))
  }
  const artists = async (music: MusicLibrary, sourceId: string, targetId: string) => {
    if (sourceId === targetId) throw refusal('INVALID_INPUT', 'Select two different artists')
    const [source, target] = await music.readArtists([sourceId, targetId])
    return { expectedSourceRevision: source.revision, expectedTargetRevision: target.revision, expectedAliasesRevision: target.aliasesRevision }
  }
  return {
    commandPlaybackRevision: async request => shortRevision(await playback.revisionOf(parsePlaybackAction(fields(request).input).type)),
    commandTrackRevision: library(async (music, input) => (await music.readTrack(id(input.id ?? fields(input.value).id))).revision),
    commandPlaylistRevision: library(async (music, input) => {
      const { revision, membersRevision } = await music.readPlaylist(id(input.id))
      return { expectedRevision: revision, expectedMembersRevision: membersRevision }
    }),
    commandArtistRevision: library(async (music, input) => {
      const { revision, aliasesRevision } = await music.readArtist(id(input.id))
      return { expectedRevision: revision, expectedAliasesRevision: aliasesRevision }
    }),
    commandArtistMergeRevision: library((music, input) => artists(music, id(input.sourceId), id(input.targetId))),
    commandArtistUnmergeRevision: library((music, input) => artists(music, id(fields(input.source).id), id(fields(input.target).id))),
    commandLibraryRevision: library(async music => (await music.list('tracks', undefined, 1)).revision)
  }
}
