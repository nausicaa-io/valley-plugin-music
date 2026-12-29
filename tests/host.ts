import Ajv from 'ajv'
import { createElement, type ComponentType } from 'react'
import { createMockValleyApi, type MockApiOptions, type MockValleyApi } from '@valley/plugin-testkit'
import type { PluginBackendApi, PluginBackendCommandContext, PluginBackendOperationContext, ValleyPluginApi } from '@valley/plugin-sdk'
import type { InteropValueSchema } from '@valley/plugin-sdk/pluginSchema'
import type { ValleyPluginManifest } from '@valley/plugin-sdk/types'
import { expect } from 'vitest'
import * as plugin from '../src/index'
import * as backend from '../src/backend'
import manifest from '../manifest.json'
import config from '../config.json'

type Handler = (input: unknown, context?: unknown) => unknown
export interface DeclaredCommand {
  id: string
  sideEffect: 'read' | 'write' | 'execute'
  paletteSafe?: boolean
  input?: { schema: object; cli?: { positional?: string[]; joined?: string; flags?: Record<string, string> } }
  outputSchema: object
  run: { kind: 'view' | 'backend'; handler: string; request?: { constants?: Record<string, unknown> } }
  revisionMethod?: string
  previewMethod?: string
}

export const declared = { ...manifest, ...config } as unknown as ValleyPluginManifest
export const NS = manifest.id
export const COMMANDS = config.ui.commands as unknown as DeclaredCommand[]
export const VIEW_COMMANDS = COMMANDS.filter(({ run }) => run.kind === 'view')
export const BACKEND_COMMANDS = COMMANDS.filter(({ run }) => run.kind === 'backend')

const ajv = new Ajv({ strict: false, strictSchema: true, allErrors: true, validateFormats: false, allowUnionTypes: true, ownProperties: true })
const outputs = new Map<string, ReturnType<Ajv['compile']>>()
const inputs = new Map<string, ReturnType<Ajv['compile']>>()
const compiled = (cache: typeof outputs, id: string, schema: object) => {
  const validate = cache.get(id) ?? ajv.compile(schema)
  cache.set(id, validate)
  return validate
}
export const command = (id: string): DeclaredCommand => COMMANDS.find((entry) => entry.id === id)!
export const outputOf = (id: string) => compiled(outputs, id, command(id).outputSchema)
export const inputOf = (id: string) => compiled(inputs, id, command(id).input?.schema ?? { type: 'object' })

const views = plugin as unknown as Record<string, Handler>
const owner = backend as unknown as Record<string, Handler>

/** The plugin's UI module, in which each command's answer is held to the schema `config.json` promises. */
const checked = Object.fromEntries(VIEW_COMMANDS.map(({ id, sideEffect, run }) => [run.handler, async (input: unknown, context: unknown) => {
  const result = await views[run.handler](input, context)
  const value = sideEffect === 'write' ? (result as { value: unknown }).value : result
  const validate = outputOf(id)
  expect(validate(value), `${id}: ${JSON.stringify(validate.errors)}`).toBe(true)
  return result
}]))

const definitions = config.definitions as unknown as Record<string, unknown>
function written(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(written)
  if (!schema || typeof schema !== 'object') return schema
  const { $ref } = schema as { $ref?: string }
  if ($ref) return written(definitions[$ref.replace('#/definitions/', '')])
  return Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, written(value)]))
}
const published = config.ui.published.map(({ id, schema }) => ({ id, scope: 'surface' as const, schema: written(schema) as InteropValueSchema }))

/**
 * The mock host with Music installed: its manifest, its declared commands and its published values. Without its
 * WebAssembly module, whose answers `libraryParity` compares with the TypeScript ones used here.
 */
export function mockHost(options: MockApiOptions = {}): MockValleyApi {
  return createMockValleyApi({ manifest: { ...declared, runtime: { ...declared.runtime, wasm: undefined } }, published, declaredCommandModules: { ui: { ...plugin, ...checked } }, ...options })
}

const VIEWS = { 'music.panel': plugin.PanelView, 'music.player': plugin.PlayerView, 'music.page': plugin.PageView, 'music.settings': plugin.SettingsView, 'music.nowPlaying': plugin.NowPlayingView }
export const VIEW_IDS = Object.keys(VIEWS) as (keyof typeof VIEWS)[]

/** Starts the plugin as the host does, and gives the tests its views by name. */
export function register(api: ValleyPluginApi): ReturnType<typeof plugin.register> {
  const dispose = plugin.register(api)
  for (const id of VIEW_IDS) api.registerView(id, viewOf(id))
  return dispose
}

/** One of the declared views, with the surface id the host gives it. */
export const viewOf = (id: keyof typeof VIEWS): ComponentType<Record<string, unknown>> => (props) => createElement(VIEWS[id] as ComponentType<Record<string, unknown>>, { surfaceId: id, ...props })

const said = (id: string, key: 'revisionMethod' | 'previewMethod', input: unknown): unknown => views[command(id)[key]!](input ?? {})
export const revisionOf = async (id: string, input?: unknown): Promise<string> => JSON.stringify(await said(id, 'revisionMethod', input))
export const previewOf = (id: string, input?: unknown): unknown => said(id, 'previewMethod', input)

const artistValue = (id: string) => ({ id, name: id, aliases: [] })
const revisions = { expectedRevision: 0, expectedMembersRevision: 0 }, artistRevisions = { expectedRevision: 0, expectedAliasesRevision: 0 }
const mergeRevisions = { expectedSourceRevision: 0, expectedTargetRevision: 0, expectedAliasesRevision: 0 }
/** An input each backend command accepts; those left out take none. */
export const INPUTS: Readonly<Record<string, Record<string, unknown>>> = {
  'playback.start': { ids: ['fern', 'moss'], index: 0 }, 'playback.seek': { value: 1 }, 'playback.volume': { value: 1 },
  'playback.add': { ids: ['canopy'], where: 'end' }, 'playback.remove': { index: 1 }, 'playback.playQueued': { index: 1 }, 'playback.reorder': { from: 1, to: 1 },
  'library.list': { kind: 'tracks' }, 'library.rescan': { expectedRevision: 0 },
  'track.read': { id: 'fern' }, 'track.update': { id: 'fern', expectedRevision: 0, patch: { title: 'Fern' } }, 'track.delete': { id: 'fern', expectedRevision: 0 },
  'track.restore': { value: { id: 'fern', file: 'Music/fern.mp3', title: 'fern', artist: 'Forest', artists: null, album: null, duration: null, favorite: false, addedAt: null, details: null }, expectedRevision: 0 },
  'playlist.read': { id: 'walk' }, 'playlist.create': { id: 'new', name: 'New', ...revisions }, 'playlist.update': { id: 'walk', patch: { name: 'Long walk' }, ...revisions }, 'playlist.delete': { id: 'walk', ...revisions },
  'artist.read': { id: 'source' }, 'artist.update': { id: 'source', patch: { bio: 'Biography' }, ...artistRevisions }, 'artist.rename': { id: 'source', name: 'Renamed', ...artistRevisions },
  'artist.merge': { sourceId: 'source', targetId: 'target', ...mergeRevisions }, 'artist.unmerge': { source: artistValue('source'), target: artistValue('target'), ...mergeRevisions }
}

type Operation = (input: unknown, context: PluginBackendOperationContext) => Promise<unknown>

/** The backend entry started on a mock API, its declared commands run as the host runs them. */
export function startBackend(api: ValleyPluginApi, extra: object) {
  const operations = new Map<string, Operation>()
  const backendApi = { ...api, pluginId: NS, files: { release: async () => {} }, rpc: {
    emit() {}, handle: () => () => {}, handleOperation: (name: string, handler: Operation) => { operations.set(name, handler); return () => operations.delete(name) }
  }, ...extra } as unknown as PluginBackendApi
  const dispose = backend.register(backendApi)
  /** Runs a command without looking at its schemas. */
  const run = async (id: string, input: unknown, as = backendApi, cancellation = new AbortController().signal): Promise<unknown> => {
    const { handler, request } = command(id).run
    return owner[handler]({ ...input as object, ...request?.constants }, { id: `test-${id}`, api: as, cancellation, execution: { id: 'execution', correlationId: 'correlation' } } as unknown as PluginBackendCommandContext)
  }
  /** Runs a command and holds its input and its answer to their schemas. */
  const invoke = async (id: string, input: unknown, as = backendApi, cancellation?: AbortSignal): Promise<Record<string, any>> => {
    expect(inputOf(id)(input), JSON.stringify(inputOf(id).errors)).toBe(true)
    const result = await run(id, input, as, cancellation)
    expect(outputOf(id)(result), `${id}: ${JSON.stringify(outputOf(id).errors)}`).toBe(true)
    expect(outputOf(id)({}), id).toBe(false)
    return result as Record<string, any>
  }
  const revision = async (id: string, input: unknown): Promise<unknown> => operations.get(command(id).revisionMethod!)!(
    { input: { ...input as object, ...command(id).run.request?.constants }, execution: { id: 'execution' } },
    { id: `revision-${id}`, api: backendApi, cancellation: new AbortController().signal } as PluginBackendOperationContext
  )
  return { api: backendApi, operations, run, invoke, revision, dispose }
}
