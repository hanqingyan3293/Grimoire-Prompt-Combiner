// @vitest-environment node
import { describe, expect, it } from 'vitest'
import path from 'node:path'
import { resolveDataRoot, shouldFallbackToDefault } from './data-root.service'

const exeDir = path.resolve('C:/Apps/Grimoire')
const defaultUserData = path.resolve('C:/Users/x/AppData/Roaming/Grimoire')

describe('resolveDataRoot', () => {
  it('keeps everything where it is in default mode', () => {
    const state = resolveDataRoot({ bootDataRoot: null, exeDir, defaultUserData, exists: () => false })
    expect(state.mode).toBe('default')
    expect(state.root).toBe(defaultUserData)
    // default 模式下 Chromium 与业务数据同根，升级不会搬任何东西
    expect(state.profileDir).toBe(defaultUserData)
  })

  it('uses <exeDir>/data when the portable marker exists', () => {
    const state = resolveDataRoot({
      bootDataRoot: null,
      exeDir,
      defaultUserData,
      exists: (target) => target === path.join(exeDir, 'portable'),
    })
    expect(state.mode).toBe('portable')
    expect(state.root).toBe(path.join(exeDir, 'data'))
    expect(state.profileDir).toBe(path.join(exeDir, 'data', 'profiles'))
  })

  it('lets boot.json win over the portable marker', () => {
    const custom = path.resolve('D:/GrimoireData')
    const state = resolveDataRoot({
      bootDataRoot: custom,
      exeDir,
      defaultUserData,
      exists: () => true, // portable 文件也在，但自定义根优先
    })
    expect(state.mode).toBe('custom')
    expect(state.root).toBe(custom)
    expect(state.profileDir).toBe(path.join(custom, 'profiles'))
  })

  it('ignores a blank dataRoot instead of resolving to cwd', () => {
    const state = resolveDataRoot({ bootDataRoot: '   ', exeDir, defaultUserData, exists: () => false })
    expect(state.mode).toBe('default')
    expect(state.root).toBe(defaultUserData)
  })

  it('always keeps Chromium profile inside the chosen root', () => {
    const custom = path.resolve('E:/Data Root With Space')
    const state = resolveDataRoot({ bootDataRoot: custom, exeDir, defaultUserData, exists: () => false })
    // 业务数据在 root，Chromium 在 root/profiles：两者不能分家，否则迁移只搬一半
    expect(state.profileDir.startsWith(state.root)).toBe(true)
  })
})

describe('shouldFallbackToDefault', () => {
  const join = (a: string, b: string) => `${a}/${b}`

  it('falls back when the custom root has no database but the default one does', () => {
    expect(shouldFallbackToDefault({
      mode: 'custom',
      root: '/custom',
      defaultUserData: '/default',
      exists: (target) => target === '/default/grimoire.db',
      join,
    })).toBe(true)
  })

  it('keeps the custom root when it already has a database', () => {
    expect(shouldFallbackToDefault({
      mode: 'custom',
      root: '/custom',
      defaultUserData: '/default',
      exists: () => true,
      join,
    })).toBe(false)
  })

  it('keeps a brand-new custom root when neither side has a database (fresh install)', () => {
    expect(shouldFallbackToDefault({
      mode: 'portable',
      root: '/exe/data',
      defaultUserData: '/default',
      exists: () => false,
      join,
    })).toBe(false)
  })

  it('never falls back in default mode', () => {
    expect(shouldFallbackToDefault({
      mode: 'default',
      root: '/default',
      defaultUserData: '/default',
      exists: (target) => target === '/default/grimoire.db',
      join,
    })).toBe(false)
  })
})
