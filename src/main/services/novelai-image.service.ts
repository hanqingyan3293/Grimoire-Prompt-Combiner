// N3 第 1/2 项：图库集合 + 共用图引用解除 + 图库回收站账本。
//
// 只碰关联，不碰文件：真正的删除仍由 P1 的 `assertImageReferencesRemovable` 与托管路径校验把关。
import crypto from 'node:crypto'

import { getDatabase, saveDatabase } from '../database'
import { novelaiEditSessions, type NovelaiEditOwner } from './novelai-edit-session.service'
import { getNovelaiVersion, getNovelaiWork } from './novelai-version.service'
import { logEvent } from './logger.service'

export class NovelaiImageError extends Error {
  constructor(readonly code: 'WORK_NOT_FOUND' | 'VERSION_NOT_FOUND' | 'REVISION_CONFLICT' | 'INVALID_INPUT' | 'NOT_FOUND', message: string) {
    super(code + ': ' + message)
    this.name = 'NovelaiImageError'
  }
}

const now = (): string => new Date().toISOString()
const id = (prefix: string): string => prefix + '_' + crypto.randomUUID().replaceAll('-', '').slice(0, 24)

function rollbackOrLog(db: ReturnType<typeof getDatabase>, context: string): void {
  try { db.exec('ROLLBACK') } catch (error) {
    logEvent('error', 'novelai', 'Rollback failed', { context: context + ': ' + (error instanceof Error ? error.message : String(error)), errorCode: 'NOVELAI_ROLLBACK_FAILED', retryable: true })
  }
}

export type ImageDetachScope = 'work' | 'gallery'

export interface ImageReference {
  readonly versionId: string
  readonly workId: string
  readonly workName: string
  readonly linkId: string
}

/** 这张图被哪些版本引用（共用图判定与三选一弹窗都靠它）。 */
export function listImageReferences(imageId: string): ImageReference[] {
  const rows = getDatabase().exec(
    `SELECT i.id, i.version_id, v.work_id, w.name
     FROM novelai_version_image i
     JOIN novelai_version v ON v.id = i.version_id
     JOIN novelai_work w ON w.id = v.work_id
     WHERE i.image_id = ?
     ORDER BY w.name ASC, v.number ASC`,
    [imageId],
  )[0]?.values ?? []
  return rows.map((row) => ({ linkId: String(row[0]), versionId: String(row[1]), workId: String(row[2]), workName: String(row[3]) }))
}

/** 共用判定：被 2 个及以上不同作品引用，或同一作品内有 2 处及以上引用。 */
export function isSharedImage(imageId: string): boolean {
  const references = listImageReferences(imageId)
  if (references.length < 2) return false
  const works = new Set(references.map((reference) => reference.workId))
  return works.size > 1 || references.length > 1
}

interface LinkSnapshot {
  readonly versionId: string
  readonly seed: number | null
  readonly variant: string
  readonly sort: number
}

function linksFor(imageId: string, scope: ImageDetachScope, workId?: string): LinkSnapshot[] {
  const sql = scope === 'work'
    ? `SELECT i.version_id, i.seed, i.variant, i.sort FROM novelai_version_image i
       JOIN novelai_version v ON v.id = i.version_id WHERE i.image_id = ? AND v.work_id = ?`
    : `SELECT i.version_id, i.seed, i.variant, i.sort FROM novelai_version_image i WHERE i.image_id = ?`
  const params = scope === 'work' ? [imageId, workId ?? ''] : [imageId]
  const rows = getDatabase().exec(sql, params)[0]?.values ?? []
  return rows.map((row) => ({ versionId: String(row[0]), seed: row[1] === null ? null : Number(row[1]), variant: String(row[2]), sort: Number(row[3]) }))
}

export interface DetachResult {
  readonly imageId: string
  readonly scope: ImageDetachScope
  readonly detached: number
  readonly remaining: number
  readonly ledgerId: string | null
}

/**
 * 共用图的「解除/回收」：
 *  - scope='work'   只解除指定 work 下的引用（别的 work 不动，不写账本）；
 *  - scope='gallery' 解除全部引用并记账（图库回收站，可还原）。
 * 永远不删除文件；文件删除必须走 P1 的受保护路径。
 */
export function detachImage(input: {
  imageId: string
  scope: ImageDetachScope
  workId?: string
  expectedRevision?: number
  owner?: NovelaiEditOwner
  reason?: string
}): DetachResult {
  const imageId = String(input.imageId ?? '').trim()
  if (!imageId) throw new NovelaiImageError('INVALID_INPUT', 'imageId is required')

  const scope = input.scope
  if (scope !== 'work' && scope !== 'gallery') throw new NovelaiImageError('INVALID_INPUT', 'scope must be work or gallery')

  let workId: string | null = input.workId ?? null
  if (scope === 'work') {
    if (!workId) throw new NovelaiImageError('INVALID_INPUT', 'workId is required when scope=work')
    const work = getNovelaiWork(workId)
    if (!work) throw new NovelaiImageError('WORK_NOT_FOUND', 'work not found')
    novelaiEditSessions.assertWrite({ kind: 'work', id: workId }, input.owner)
    if (input.expectedRevision !== undefined && (!Number.isInteger(input.expectedRevision) || input.expectedRevision !== work.revision)) {
      throw new NovelaiImageError('REVISION_CONFLICT', 'work changed since revision ' + input.expectedRevision)
    }
  } else {
    // gallery 范围可能跨多个 work：只要其中任意一个被别的编辑器锁住就拒绝，避免跨作品互相踩。
    for (const reference of listImageReferences(imageId)) {
      novelaiEditSessions.assertWrite({ kind: 'work', id: reference.workId }, input.owner)
    }
    workId = null
  }

  const links = linksFor(imageId, scope, workId ?? undefined)
  if (links.length === 0) throw new NovelaiImageError('NOT_FOUND', 'image is not referenced by the selected scope')

  const db = getDatabase()
  const ledgerId = scope === 'gallery' ? id('nai_imgtrash') : null
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const link of links) {
      db.run('DELETE FROM novelai_version_image WHERE version_id=? AND image_id=?', [link.versionId, imageId])
    }
    if (ledgerId) {
      db.run(
        'INSERT INTO novelai_image_trash_ledger (id,image_id,scope,work_id,removed_links,reason,created_at,restored_at) VALUES (?,?,?,?,?,?,?,NULL)',
        [ledgerId, imageId, scope, null, JSON.stringify(links), String(input.reason ?? ''), now()],
      )
    }
    // 受影响的 work 各自 bump 一次 revision：引用变了，别人手里的 revision 就不该继续有效。
    const touchedWorks = new Set(links.map((link) => getNovelaiVersion(link.versionId)?.workId).filter((value): value is string => Boolean(value)))
    for (const touched of touchedWorks) {
      db.run('UPDATE novelai_work SET revision=revision+1, last_used_at=? WHERE id=?', [now(), touched])
    }
    db.exec('COMMIT')
    saveDatabase()
  } catch (error) {
    rollbackOrLog(db, 'detach-image')
    throw error
  }

  return { imageId, scope, detached: links.length, remaining: listImageReferences(imageId).length, ledgerId }
}

export interface TrashLedgerEntry {
  readonly id: string
  readonly imageId: string
  readonly scope: ImageDetachScope
  readonly workId: string | null
  readonly removed: number
  readonly reason: string
  readonly createdAt: string
  readonly restoredAt: string | null
}

export function listImageTrash(): TrashLedgerEntry[] {
  const rows = getDatabase().exec('SELECT id,image_id,scope,work_id,removed_links,reason,created_at,restored_at FROM novelai_image_trash_ledger ORDER BY created_at DESC')[0]?.values ?? []
  return rows.map((row) => ({
    id: String(row[0]),
    imageId: String(row[1]),
    scope: String(row[2]) === 'work' ? 'work' : 'gallery',
    workId: row[3] === null ? null : String(row[3]),
    removed: (() => { try { return (JSON.parse(String(row[4])) as unknown[]).length } catch { return 0 } })(),
    reason: String(row[5]),
    createdAt: String(row[6]),
    restoredAt: row[7] === null ? null : String(row[7]),
  }))
}

/** 还原一条图库回收站记录：按账本里的快照重建关联（保持 seed/variant/sort 原样）。 */
export function restoreImageFromTrash(ledgerId: string, owner?: NovelaiEditOwner): { restored: number } {
  const row = getDatabase().exec('SELECT image_id,removed_links,restored_at FROM novelai_image_trash_ledger WHERE id=?', [ledgerId])[0]?.values?.[0]
  if (!row) throw new NovelaiImageError('NOT_FOUND', 'trash entry not found')
  if (row[2] !== null && row[2] !== undefined) throw new NovelaiImageError('INVALID_INPUT', 'entry already restored')
  const imageId = String(row[0])
  let links: LinkSnapshot[] = []
  try { links = JSON.parse(String(row[1])) as LinkSnapshot[] } catch { links = [] }

  for (const link of links) {
    const version = getNovelaiVersion(link.versionId)
    if (version) novelaiEditSessions.assertWrite({ kind: 'work', id: version.workId }, owner)
  }

  const db = getDatabase()
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const link of links) {
      db.run(
        'INSERT OR IGNORE INTO novelai_version_image (id,version_id,image_id,seed,variant,sort) VALUES (?,?,?,?,?,?)',
        [id('nai_vi'), link.versionId, imageId, link.seed, link.variant, link.sort],
      )
    }
    db.run('UPDATE novelai_image_trash_ledger SET restored_at=? WHERE id=?', [now(), ledgerId])
    const touchedWorks = new Set(links.map((link) => getNovelaiVersion(link.versionId)?.workId).filter((value): value is string => Boolean(value)))
    for (const touched of touchedWorks) {
      db.run('UPDATE novelai_work SET revision=revision+1, last_used_at=? WHERE id=?', [now(), touched])
    }
    db.exec('COMMIT')
    saveDatabase()
  } catch (error) {
    rollbackOrLog(db, 'restore-image-trash')
    throw error
  }
  return { restored: links.length }
}

// ── 图库集合（collection / member）────────────────────────────────────────────────────────

export function createImageCollection(input: { name: string; workId?: string | null }): { id: string; name: string } {
  const name = String(input.name ?? '').trim()
  if (!name) throw new NovelaiImageError('INVALID_INPUT', 'collection name is required')
  const collectionId = id('nai_col')
  const sort = Number(getDatabase().exec('SELECT coalesce(max(sort),-1)+1 FROM novelai_image_collection')[0]?.values?.[0]?.[0] ?? 0)
  getDatabase().run('INSERT INTO novelai_image_collection (id,work_id,name,sort,created_at) VALUES (?,?,?,?,?)', [collectionId, input.workId ?? null, name, sort, now()])
  saveDatabase()
  return { id: collectionId, name }
}

export function listImageCollections(): Array<{ id: string; name: string; workId: string | null; members: number }> {
  const rows = getDatabase().exec(
    `SELECT c.id, c.name, c.work_id, (SELECT count(*) FROM novelai_image_collection_member m WHERE m.collection_id=c.id)
     FROM novelai_image_collection c ORDER BY c.sort ASC, c.created_at ASC`,
  )[0]?.values ?? []
  return rows.map((row) => ({ id: String(row[0]), name: String(row[1]), workId: row[2] === null ? null : String(row[2]), members: Number(row[3]) }))
}

export function addImageToCollection(input: { collectionId: string; imageId: string }): void {
  const exists = getDatabase().exec('SELECT id FROM novelai_image_collection WHERE id=?', [input.collectionId])[0]?.values?.length
  if (!exists) throw new NovelaiImageError('NOT_FOUND', 'collection not found')
  const sort = Number(getDatabase().exec('SELECT coalesce(max(sort),-1)+1 FROM novelai_image_collection_member WHERE collection_id=?', [input.collectionId])[0]?.values?.[0]?.[0] ?? 0)
  getDatabase().run(
    'INSERT OR IGNORE INTO novelai_image_collection_member (id,collection_id,image_id,sort,created_at) VALUES (?,?,?,?,?)',
    [id('nai_colm'), input.collectionId, String(input.imageId), sort, now()],
  )
  saveDatabase()
}

export function removeImageFromCollection(input: { collectionId: string; imageId: string }): void {
  getDatabase().run('DELETE FROM novelai_image_collection_member WHERE collection_id=? AND image_id=?', [input.collectionId, String(input.imageId)])
  saveDatabase()
}

export function listCollectionImages(collectionId: string): string[] {
  const rows = getDatabase().exec('SELECT image_id FROM novelai_image_collection_member WHERE collection_id=? ORDER BY sort ASC, created_at ASC', [collectionId])[0]?.values ?? []
  return rows.map((row) => String(row[0]))
}

/**
 * 只删除账本行，不碰任何文件。
 * 用在「已经从 P1 受保护路径永久删除成功」之后收尾——顺序不能反：
 * 先让 P1 校验并通过删除，再来把回收站账本清掉。
 */
export function forgetImageTrashEntry(ledgerId: string): void {
  getDatabase().run('DELETE FROM novelai_image_trash_ledger WHERE id=?', [ledgerId])
  saveDatabase()
}
