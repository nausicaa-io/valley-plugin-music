import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PLUGIN_SURFACE_V1 } from '@valley/plugin-sdk'
import * as plugin from '../src/index'
import * as backend from '../src/backend'
import en from '../locales/en.json'
import config from '../config.json'
import { command, COMMANDS, declared, mockHost, NS } from './host'

const ui = plugin as unknown as Record<string, unknown>, owner = backend as unknown as Record<string, unknown>
const labels = en as Record<string, string>

describe('Music\'s declared commands, views and tools', () => {
  it('declares every command with its schemas and an export that answers it', () => {
    expect(COMMANDS).toHaveLength(86)
    expect(new Set(COMMANDS.map(({ id }) => id)).size).toBe(COMMANDS.length)
    for (const entry of config.ui.commands as unknown as (typeof COMMANDS[number] & { labelKey?: string; textMethod?: string })[]) {
      const { id, run, sideEffect, revisionMethod, previewMethod, textMethod, outputSchema, labelKey } = entry
      expect((run.kind === 'view' ? ui : owner)[run.handler], `${id}: ${run.handler}`).toBeTypeOf('function')
      expect(outputSchema, id).toBeTypeOf('object')
      if (sideEffect !== 'read') expect(revisionMethod, `${id} changes something without naming what it saw`).toBeTruthy()
      if (labelKey) expect(labels[labelKey], `${id}: ${labelKey}`).toBeTruthy()
      for (const name of [revisionMethod, previewMethod, textMethod]) if (name) expect((run.kind === 'view' ? ui : owner)[name], `${id}: ${name}`).toBeTypeOf('function')
    }
    for (const { labelKey } of config.ui.codeBlocks[0].examples) expect(labels[labelKey], labelKey).toBeTruthy()
  })

  it('offers only its own commands as tools, and asks about each that no rule allows', () => {
    const own = new Set(COMMANDS.map(({ id }) => id)), names = config.tools.map((tool) => tool.command)
    expect(names).toHaveLength(33)
    expect(names.filter((name) => !own.has(name))).toEqual([])
    const presets = config.guardPresets.presets as unknown as { id: string; entries: { tools?: object; commands: Record<string, { decision: string }> } }[]
    for (const { id, entries } of presets) {
      expect(entries.tools, `${id} names a tool of its own, which Music no longer has`).toBeUndefined()
      expect(Object.keys(entries.commands).filter((name) => !own.has(name)), id).toEqual([])
    }
    const decided = (id: string, decision: string) => Object.entries(presets.find((preset) => preset.id === id)!.entries.commands).filter(([, entry]) => entry.decision === decision).map(([name]) => name).sort()
    expect(decided('recommended', 'allow')).toEqual(['back', 'pause', 'play', 'play-last', 'play-next', 'playlist', 'playlist-last', 'playlist-next', 'resume', 'shuffle', 'skip', 'stop', 'volume'])
    expect(presets.filter(({ id }) => id !== 'recommended').flatMap(({ id }) => decided(id, 'allow'))).toEqual([])
    expect([...own].filter((name) => !decided('blocked', 'deny').includes(name))).toEqual([])
    // Valley offers an applied preset again only when its version went up; 3.1.14 had 1 for all four.
    expect(Object.fromEntries(config.guardPresets.presets.map(({ id, version }) => [id, version]))).toEqual({ recommended: 2, 'ask-for-writes': 1, 'read-only': 1, blocked: 2 })
  })

  it('edits Properties through a declared write and reports a surface in every slot it fills', () => {
    const [segment] = config.ui.propertiesSegments as unknown as { editCommand?: string }[]
    expect(command(segment.editCommand!)).toMatchObject({ sideEffect: 'write' })
    const mock = mockHost(), dispose = plugin.register(mock.api)
    try {
      const surfaces = mock.api.interop.extensions.providers(PLUGIN_SURFACE_V1)
      expect(surfaces.map(({ extension }) => extension.surface).sort()).toEqual(['footer', 'left_sidebar', 'main_workspace', 'right_sidebar'])
      expect(surfaces.map(({ extension }) => extension.id).sort()).toEqual(['music.footer', 'music.left_sidebar', 'music.main_workspace', 'music.right_sidebar'])
      expect(declared.id).toBe(NS)
    } finally { void dispose() }
  })

  it('names itself by its package id and replaces the old one', () => {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), 'manifest.json'), 'utf8')) as Record<string, unknown>
    expect(manifest).toMatchObject({ id: 'nausicaa.music', apiVersion: 6, publisher: 'nausicaa', replaces: ['music'], version: '4.0.0' })
    expect(JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'))).toMatchObject({ version: '4.0.0' })
    expect(existsSync(join(process.cwd(), 'src/agentTools.ts'))).toBe(false)
  })
})
