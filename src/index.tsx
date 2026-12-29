/**
 * Music — the realm music library and player as a fully disk-loaded plugin.
 * Library data flows through plugin-isolated track, playlist, play-event,
 * artist, and queue datasets; playback registers with the core controller through
 * `api.playback`, so the footer mini player, volume slider and OS media keys
 * keep working with zero music-specific code in the host.
 *
 * config.json names the exports of this module: the views (`PanelView` in the
 * left sidebar, `PlayerView` in the right one, `PageView` in the main workspace,
 * `NowPlayingView` in the footer, Settings, the code block and the Properties
 * segment) and the handlers of the view commands.
 */
import type { PluginPageViewProps, PluginPanelViewProps, ValleyPluginApi, ValleyPluginModule } from '@valley/plugin-sdk'
import { PLUGIN_METADATA_V1, WORKSPACE_VIEW_STATE_V1 } from '@valley/plugin-sdk'
import { musicMetadataProvider } from './metadata'
import { initRuntime } from './runtime'
import { injectStyles } from './styles'
import { createStore, disposeStore } from './store'
import { NowPlaying, registerMusicSurfaces, usePublished } from './surfaces'
import { removeFenceStyles } from './fence'
import { Panel } from './Panel'
import { Player } from './Player'
import { Page } from './Page'
import { initLocalization } from './localization'
import { installCreditsKernel } from './artists'
import { loadCreditsKernel } from './credits'

export * from './commands'
export { PropertiesView, propertiesUpdateCommand, propertiesUpdatePreview, propertiesUpdateRevision } from './surfaces'
export { FenceView } from './fence'
export { Settings as SettingsView } from './Settings'

export function PanelView({ surfaceId }: PluginPanelViewProps) {
  usePublished('left_sidebar', surfaceId)
  return <Panel />
}

export function PlayerView({ surfaceId }: PluginPanelViewProps) {
  usePublished('right_sidebar', surfaceId)
  return <Player />
}

export function PageView({ surfaceId, instanceId }: PluginPageViewProps) {
  usePublished('main_workspace', surfaceId, instanceId)
  return <Page instanceId={instanceId} />
}

export function NowPlayingView({ surfaceId }: PluginPanelViewProps) {
  usePublished('footer', surfaceId)
  return <NowPlaying />
}

export function register(api: ValleyPluginApi): () => Promise<void> {
  initLocalization(api)
  initRuntime(api)
  const disposeStyles = injectStyles()
  // Artist credits run in the Rust kernel once it loads; until then, and if it cannot, TypeScript computes the same.
  let disposed = false
  if (api.wasm.list().some((module) => module.id === 'credits')) {
    void loadCreditsKernel(api).then(
      (kernel) => { if (!disposed) installCreditsKernel(kernel) },
      (error: unknown) => console.warn('Music credits kernel unavailable; using TypeScript', error)
    )
  }

  // Views observe the persistent backend's queue and host media session.
  const store = createStore(api)
  const offOwnLink = api.workspace.onOpenOwnLink((state) => {
    store.applyLinkState(state)
  })
  const offSurfaces = registerMusicSurfaces(api, store)

  // Music owns no file extension, so the manifest alone cannot say what it is
  // doing. Read from the live snapshot at render time.
  const offMetadata = api.interop.extensions.provide(
    PLUGIN_METADATA_V1,
    musicMetadataProvider(store.getSnapshot)
  )
  const offWorkspaceViews = [
    api.interop.extensions.provide(WORKSPACE_VIEW_STATE_V1, {
      id: 'music.main',
      surface: 'main_workspace',
      capture: store.captureMainWorkspaceView,
      restore: store.restoreMainWorkspaceView,
      subscribe: store.subscribeWorkspaceViewState
    }),
    api.interop.extensions.provide(WORKSPACE_VIEW_STATE_V1, {
      id: 'music.left',
      surface: 'left_sidebar',
      capture: store.captureLeftWorkspaceView,
      restore: store.restoreLeftWorkspaceView,
      subscribe: store.subscribeWorkspaceViewState
    }),
    api.interop.extensions.provide(WORKSPACE_VIEW_STATE_V1, {
      id: 'music.right',
      surface: 'right_sidebar',
      capture: store.captureRightWorkspaceView,
      restore: store.restoreRightWorkspaceView,
      subscribe: store.subscribeWorkspaceViewState
    })
  ]

  return () => {
    disposed = true
    installCreditsKernel(null)
    offOwnLink()
    offWorkspaceViews.forEach((off) => off())
    offMetadata()
    offSurfaces()
    removeFenceStyles()
    disposeStyles()
    return disposeStore(api, store)
  }
}

const plugin: ValleyPluginModule = { register }
export default plugin
