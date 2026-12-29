import type { PluginBackendApi, PluginBackendOperationContext } from '@valley/plugin-sdk'
import { registerWorkflowContribution, type WorkflowContributionContract, type WorkflowExecutionRequest, type WorkflowContributionRegistrationOptions } from '@valley/plugin-sdk/workflow'
import config from '../../config.json'

type Handler = (input: unknown, context: PluginBackendOperationContext) => unknown | Promise<unknown>
type Binding = { method: string; constants?: Record<string, unknown>; effect: 'read' | 'write' | 'execute' }
const playback = (type: string): Binding => ({ method: 'commandPlaybackAction', constants: { type }, effect: 'execute' })
const bindings: Record<string, Binding> = {
  'playback.snapshot': { method: 'commandPlaybackSnapshot', effect: 'read' },
  ...Object.fromEntries(['resume', 'toggle', 'pause', 'next', 'previous', 'clear', 'stop', 'eject', 'repeat', 'shuffle', 'flush', 'start', 'seek', 'volume', 'add', 'remove', 'playQueued', 'reorder'].map(type => [`playback.${type}`, playback(type)])),
  'library.list': { method: 'commandLibraryList', effect: 'read' },
  'library.rescan': { method: 'commandLibraryRescan', effect: 'write' },
  'track.read': { method: 'commandTrackRead', effect: 'read' },
  'track.update': { method: 'commandTrackUpdate', effect: 'write' },
  'track.delete': { method: 'commandTrackDelete', effect: 'write' },
  'track.restore': { method: 'commandTrackRestore', effect: 'write' },
  'playlist.read': { method: 'commandPlaylistRead', effect: 'read' },
  'playlist.create': { method: 'commandPlaylistCreate', effect: 'write' },
  'playlist.update': { method: 'commandPlaylistUpdate', effect: 'write' },
  'playlist.delete': { method: 'commandPlaylistDelete', effect: 'write' },
  'artist.read': { method: 'commandArtistRead', effect: 'read' },
  'artist.update': { method: 'commandArtistUpdate', effect: 'write' },
  'artist.rename': { method: 'commandArtistRename', effect: 'write' },
  'artist.merge': { method: 'commandArtistMerge', effect: 'write' },
  'artist.unmerge': { method: 'commandArtistUnmerge', effect: 'write' }
}
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))

export async function executeWorkflowOperation(binding: Binding, handler: Handler, request: WorkflowExecutionRequest, context: PluginBackendOperationContext) {
  context.cancellation.throwIfAborted()
  let value: unknown
  try { value = await handler({ ...request.parameters, ...binding.constants }, context) }
  catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    const details = failure as Error & { fatal?: boolean; transient?: boolean; retryable?: boolean; outcome?: string; outcomeUnknown?: boolean }
    const unknown = details.outcome === 'unknown' || details.outcomeUnknown === true || binding.effect === 'execute' && details.outcome !== 'not-applied'
    if (details.fatal === undefined) details.fatal = true
    if (details.transient === undefined) details.transient = false
    if (details.retryable === undefined || unknown || details.fatal) details.retryable = false
    if (unknown) { details.outcome = 'unknown'; details.outcomeUnknown = true }
    throw failure
  }
  if (!object(value)) throw Object.assign(new Error('Provider result is not a JSON object'), { code: 'PROVIDER_INVALID_RESULT', outcome: 'unknown', outcomeUnknown: true, fatal: true, transient: false, retryable: false })
  return { items: [{ json: JSON.parse(JSON.stringify(value)) as Record<string, unknown>, ...(request.items.length ? { pairedItem: { itemIndex: 0 } } : {}) }] }
}

export function createWorkflowAdapter(api: PluginBackendApi, options: WorkflowContributionRegistrationOptions = {}) {
  const handlers = new Map<string, Handler>()
  const local = (method: string, handler: Handler) => { handlers.set(method, handler); return () => { if (handlers.get(method) === handler) handlers.delete(method) } }
  const run = (method: string, input: unknown, context: PluginBackendOperationContext) => {
    const handler = handlers.get(method)
    if (!handler) throw Object.assign(new Error('Workflow backend operation is unavailable'), { code: 'PROVIDER_UNAVAILABLE', fatal: true, transient: false, retryable: false })
    return handler(input, context)
  }
  const contract = (config.runtime.services as unknown as Array<{ id: string; metadata?: { workflow?: WorkflowContributionContract } }>).find(service => service.id === 'workflow.provider')!.metadata!.workflow!
  const contribution = registerWorkflowContribution(api, contract, (request, context) => {
    const binding = bindings[request.nodeTypeId]
    if (!binding) throw new Error('Unknown registered Workflow block')
    return executeWorkflowOperation(binding, (input, scoped) => run(binding.method, input, scoped), request, context)
  }, options)
  void contribution.ready.catch(error => api.rpc.emit?.('workflow.registrationFailed', { message: error instanceof Error ? error.message : String(error) }))
  return { local, run, ready: contribution.ready, dispose: contribution.dispose, emit: contribution.emit }
}
