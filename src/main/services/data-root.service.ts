// 数据根：决定「业务数据放哪」与「Chromium 的 userData 放哪」。
//
// 三种模式：
//  * default  —— 全部留在 `%APPDATA%\Grimoire`（现状，升级后不搬任何东西）
//  * portable —— exe 同目录存在 `portable` 文件 → 数据进 `<exeDir>/data`
//  * custom   —— `boot.json` 里写了 dataRoot → 数据进那个目录
//
// 两条 Electron 硬约束决定了实现顺序：
//  1. `app.setPath('userData', …)` **必须**在 `app.ready` 之前调用，否则 Chromium 已经把
//     缓存/Storage 建好了，再改路径只会让两部分数据分家。
//  2. 业务数据不能跟着 userData 走：userData 被指向 `<root>/profiles` 之后，
//     `app.getPath('userData')` 就只代表 Chromium 的东西了。所以所有业务路径统一走 `dataRootPath()`。
//
// 纯函数 `resolveDataRoot()` 单独导出，便于在没有 Electron 的环境里测三种模式的判定。

import { app } from 'electron'
import fs from 'fs'
import path from 'path'

export type DataRootMode = 'default' | 'portable' | 'custom'

export interface DataRootState {
  readonly mode: DataRootMode
  /** 业务数据根：数据库、media、models、logs、backups、trash 都在它下面。 */
  readonly root: string
  /** Chromium 的 userData（`app.setPath('userData')` 的目标）。 */
  readonly profileDir: string
  readonly source: 'boot' | 'portable' | 'default'
  readonly bootFile: string
  readonly portableMarker: string
}

export interface ResolveInput {
  readonly bootDataRoot?: string | null
  readonly exeDir: string
  readonly defaultUserData: string
  readonly exists: (target: string) => boolean
}

export const BOOT_FILE_NAME = 'boot.json'
export const PORTABLE_MARKER = 'portable'

export function bootFilePath(exeDir: string): string {
  // boot.json 放 exe 旁边而不是 userData 里：userData 的位置正是它要决定的东西，不能自引用。
  return path.join(exeDir, BOOT_FILE_NAME)
}

export function resolveDataRoot(input: ResolveInput): DataRootState {
  const bootFile = bootFilePath(input.exeDir)
  const portableMarker = path.join(input.exeDir, PORTABLE_MARKER)
  const bootDataRoot = input.bootDataRoot?.trim()

  if (bootDataRoot) {
    const root = path.resolve(bootDataRoot)
    return { mode: 'custom', root, profileDir: path.join(root, 'profiles'), source: 'boot', bootFile, portableMarker }
  }
  if (input.exists(portableMarker)) {
    const root = path.join(input.exeDir, 'data')
    return { mode: 'portable', root, profileDir: path.join(root, 'profiles'), source: 'portable', bootFile, portableMarker }
  }
  return { mode: 'default', root: input.defaultUserData, profileDir: input.defaultUserData, source: 'default', bootFile, portableMarker }
}

/**
 * 是否应该放弃自定义/便携根、回退到默认位置。
 * 条件必须同时成立：非 default 模式、目标根没有数据库、默认位置有数据库。
 * 三条缺一不可——少任何一条都会把「全新安装」误判成「迁移失败」。
 */
export function shouldFallbackToDefault(input: {
  mode: DataRootMode
  root: string
  defaultUserData: string
  exists: (target: string) => boolean
  join?: (a: string, b: string) => string
}): boolean {
  if (input.mode === 'default') return false
  const join = input.join ?? path.join
  const targetDb = join(input.root, 'grimoire.db')
  const defaultDb = join(input.defaultUserData, 'grimoire.db')
  return !input.exists(targetDb) && input.exists(defaultDb)
}

let resolved: DataRootState | null = null
let resolvedKey = ''

/** 读取 exe 旁的 boot.json（容忍损坏：坏文件按「没有配置」处理，不能因此打不开应用）。 */
export function readBootConfig(exeDir: string): { dataRoot?: string } | null {
  const file = bootFilePath(exeDir)
  try {
    if (!fs.existsSync(file)) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { dataRoot?: unknown }
    return typeof parsed.dataRoot === 'string' ? { dataRoot: parsed.dataRoot } : null
  } catch {
    return null
  }
}

/**
 * 解析数据根并（必要时）重定向 Chromium 的 userData。
 * **必须在 app.ready 之前调用**；重复调用幂等。
 */
export function applyDataRoot(): DataRootState {
  const probeExe = path.dirname(app.getPath('exe'))
  const probeUserData = app.getPath('userData')
  const key = probeExe + '|' + probeUserData
  // 缓存按「exe 目录 + userData」失效：测试会在同一进程里换临时目录，
  // 只认第一次会把后续用例全部指向一个已被删除的路径（曾导致 5 个用例连环失败）。
  if (resolved && resolvedKey === key) return resolved
  const exeDir = path.dirname(app.getPath('exe'))
  const defaultUserData = app.getPath('userData')
  const boot = readBootConfig(exeDir)
  const resolvedState = resolveDataRoot({
    bootDataRoot: boot?.dataRoot ?? null,
    exeDir,
    defaultUserData,
    exists: (target) => fs.existsSync(target),
  })

  // 启动保护必须在这里做，而不是在 initDatabase 之后：
  // 一旦先按 custom 根打开（并新建空库），这次会话就只能看到空库，用户会以为数据丢了。
  // 判定：自定义/便携根里没有数据库，而默认位置有 → 上次迁移没搬完，回退默认并作废配置。
  let state = resolvedState
  if (state.mode !== 'default') {
    if (shouldFallbackToDefault({ mode: state.mode, root: state.root, defaultUserData, exists: (target) => fs.existsSync(target) })) {
      try { fs.rmSync(state.bootFile, { force: true }) } catch { /* 本来就没有 */ }
      try { fs.rmSync(state.portableMarker, { force: true }) } catch { /* 本来就没有 */ }
      state = resolveDataRoot({ bootDataRoot: null, exeDir, defaultUserData, exists: () => false })
      try {
        // 日志服务此时可能还没初始化，直接落一行到 stderr 也比静默好
        console.error('[data-root] 自定义数据根缺少数据库，已回退到默认位置：' + resolvedState.root)
      } catch { /* 忽略 */ }
    }
  }
  if (state.profileDir !== defaultUserData) {
    // 目录可能还不存在，Electron 不会替你建，先建好再 setPath。
    try { fs.mkdirSync(state.profileDir, { recursive: true }) } catch { /* 权限问题留到启动自检报 */ }
    app.setPath('userData', state.profileDir)
  }
  resolved = state
  resolvedKey = key
  return state
}

export function getDataRoot(): DataRootState {
  return applyDataRoot()
}

/** 业务数据路径。所有落盘的地方都应该走它，而不是 `app.getPath('userData')`。 */
export function dataRootPath(...segments: string[]): string {
  return path.join(getDataRoot().root, ...segments)
}

/** 写/清自定义根。写完后必须重启才生效（Chromium 的 userData 已经定死）。 */
export function writeCustomDataRoot(target: string | null): void {
  const state = getDataRoot()
  const file = state.bootFile
  if (!target) {
    try { fs.rmSync(file, { force: true }) } catch { /* 没配置也算成功 */ }
    return
  }
  const absolute = path.resolve(target)
  fs.mkdirSync(absolute, { recursive: true })
  const payload = { dataRoot: absolute, updatedAt: new Date().toISOString() }
  const temp = file + '.tmp'
  fs.writeFileSync(temp, JSON.stringify(payload, null, 2), 'utf8')
  fs.renameSync(temp, file)
}

/** 便携模式开关：在 exe 旁创建/删除 `portable` 文件。 */
export function setPortableMode(enabled: boolean): void {
  const state = getDataRoot()
  if (enabled) fs.writeFileSync(state.portableMarker, 'portable\n', 'utf8')
  else fs.rmSync(state.portableMarker, { force: true })
}
