// P4b：数据根的引导保护 + 迁移。
//
// 两件事：
//  1. **启动保护**：如果配置了自定义根但那里没有数据库、而默认位置有，说明上次迁移没搬完
//     （断电/磁盘满/用户手动删了）。这时必须回退到默认位置并把 boot.json 标成失效，
//     否则用户会看到一个空库，以为数据没了。
//  2. **迁移**：把业务数据复制到新根（数据库用 VACUUM INTO，目录递归复制），写 boot.json，
//     重启生效。**不删除源目录** —— 删数据应该是用户确认后另行操作。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { app } from 'electron'
import { getDatabase } from '../database'
import { logEvent } from './logger.service'
import {
  applyDataRoot,
  getDataRoot,
  readBootConfig,
  setPortableMode,
  writeCustomDataRoot,
  type DataRootState,
} from './data-root.service'

const COPY_DIRS = ['media', 'models', 'logs', 'backups'] as const

export interface DataRootInfo {
  readonly mode: DataRootState['mode']
  readonly root: string
  readonly profileDir: string
  readonly bootFile: string
  readonly portableMarker: string
  readonly defaultRoot: string
  readonly restartRequired: boolean
}

function defaultRoot(): string {
  // 自定义/便携模式下 app.getPath('userData') 已被改到 <root>/profiles，
  // 所以"默认位置"必须按 %APPDATA%\<应用名> 重新拼，不能再用 userData 反推。
  const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, app.getName() || 'Grimoire')
}

export function getDataRootInfo(): DataRootInfo {
  const state = getDataRoot()
  return {
    mode: state.mode,
    root: state.root,
    profileDir: state.profileDir,
    bootFile: state.bootFile,
    portableMarker: state.portableMarker,
    defaultRoot: defaultRoot(),
    restartRequired: false,
  }
}

/**
 * 启动保护：自定义/便携根里没有库、但默认位置有库 → 回退默认并作废 boot.json。
 * 返回 true 表示发生了回退（调用方应记录并提示用户）。
 */
export function guardDataRootAtStartup(): boolean {
  const state = getDataRoot()
  if (state.mode === 'default') return false
  const targetDb = path.join(state.root, 'grimoire.db')
  const fallback = defaultRoot()
  const fallbackDb = path.join(fallback, 'grimoire.db')
  if (fs.existsSync(targetDb) || !fs.existsSync(fallbackDb)) return false

  logEvent('error', 'storage', '自定义数据根缺少数据库，回退到默认位置', {
    context: `root=${state.root} fallback=${fallback}`,
    errorCode: 'DATA_ROOT_FALLBACK',
    retryable: false,
  })
  try { fs.rmSync(state.bootFile, { force: true }) } catch { /* 已经不存在 */ }
  try { fs.rmSync(state.portableMarker, { force: true }) } catch { /* 已经不存在 */ }
  return true
}

export interface SwitchResult {
  readonly root: string
  readonly copiedFiles: number
  readonly copiedBytes: number
  readonly skipped: readonly string[]
  readonly restartRequired: true
}

async function copyTree(source: string, target: string, skipped: string[]): Promise<{ files: number; bytes: number }> {
  let files = 0
  let bytes = 0
  const walk = async (from: string, to: string): Promise<void> => {
    let entries: fs.Dirent[]
    try {
      entries = await fsp.readdir(from, { withFileTypes: true })
    } catch {
      skipped.push(from)
      return
    }
    await fsp.mkdir(to, { recursive: true })
    for (const entry of entries) {
      const sourcePath = path.join(from, entry.name)
      const targetPath = path.join(to, entry.name)
      if (entry.isDirectory()) { await walk(sourcePath, targetPath); continue }
      if (!entry.isFile()) continue
      try {
        await fsp.copyFile(sourcePath, targetPath)
        const stat = await fsp.stat(targetPath)
        files += 1
        bytes += stat.size
      } catch (error) {
        skipped.push(sourcePath)
        logEvent('warn', 'storage', '复制数据文件失败', {
          context: `${sourcePath}: ${error instanceof Error ? error.message : String(error)}`,
          errorCode: 'DATA_ROOT_COPY_FAILED',
          retryable: true,
        })
      }
    }
  }
  await walk(source, target)
  return { files, bytes }
}

/** 把业务数据迁到新根并写 boot.json（重启生效，源目录保留）。 */
export async function switchDataRoot(target: string): Promise<SwitchResult> {
  const absolute = path.resolve(target)
  const source = getDataRoot()
  if (absolute === source.root) throw new Error('目标目录就是当前数据位置')

  await fsp.mkdir(absolute, { recursive: true })
  const skipped: string[] = []
  let files = 0
  let bytes = 0

  // 数据库：VACUUM INTO 得到一致快照（也顺带压实），而不是直接 copy 一个正在写的文件。
  const targetDb = path.join(absolute, 'grimoire.db')
  const escaped = targetDb.replace(/\\/g, '/').replace(/'/g, "''")
  getDatabase().exec(`VACUUM INTO '${escaped}'`)
  const dbStat = await fsp.stat(targetDb)
  files += 1
  bytes += dbStat.size

  for (const dir of COPY_DIRS) {
    const from = path.join(source.root, dir)
    if (!fs.existsSync(from)) continue
    const result = await copyTree(from, path.join(absolute, dir), skipped)
    files += result.files
    bytes += result.bytes
  }

  writeCustomDataRoot(absolute)
  logEvent('info', 'storage', 'Data root switched', { context: `${source.root} -> ${absolute}, ${files} files, ${bytes} bytes` })
  return { root: absolute, copiedFiles: files, copiedBytes: bytes, skipped, restartRequired: true }
}

/** 取消自定义根（回到默认位置）；不搬运数据，只改配置。 */
export function resetDataRoot(): void {
  writeCustomDataRoot(null)
}

export function togglePortable(enabled: boolean): void {
  setPortableMode(enabled)
}

export function currentBootConfig(): { dataRoot?: string } | null {
  return readBootConfig(path.dirname(app.getPath('exe')))
}

export { applyDataRoot }
