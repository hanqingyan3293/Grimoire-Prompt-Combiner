import crypto from 'node:crypto'

import { getDatabase, saveDatabase } from '../database'
import { novelaiDocumentSignature, validateNovelaiDocument, type NovelaiDocument } from '../../shared/novelai-document'
import { novelaiEditSessions, type NovelaiEditOwner } from './novelai-edit-session.service'
import { logEvent } from './logger.service'

// NovelAI prompt work/version repository (M6.2). Shape follows the reference tool's model, code
// is ours. Invariants enforced here rather than in the UI:
//  * `parent_id` and `branch_id` always belong to the same work;
//  * `snapshot` (raw prompt text) is the only authority;
//  * every mutation takes an `expectedRevision` so two editors cannot silently overwrite;
//  * an unchanged snapshot does not create an empty version;
//  * a new version whose parent already has children starts its own branch.
export type NovelaiVersionSource = 'user' | 'agent'

export interface NovelaiWork {
  id: string
  name: string
  originSnapshot: string | null
  saved: boolean
  lastVersionId: string | null
  revision: number
  createdAt: string
  lastUsedAt: string
}

export interface NovelaiVersion {
  id: string
  workId: string
  parentId: string | null
  number: number
  branchId: string
  branchNumber: number
  snapshot: string
  /** N1 文档的非主 raw 部分；旧版本（schema<43 写入的）为 null，不推断。 */
  document: NovelaiDocument | null
  source: NovelaiVersionSource
  operation: string
  createdAt: string
  deletedAt: string | null
}

export class NovelaiVersionError extends Error {
  constructor(readonly code: 'WORK_NOT_FOUND' | 'VERSION_NOT_FOUND' | 'CROSS_WORK_PARENT' | 'REVISION_CONFLICT' | 'INVALID_INPUT', message: string) {
    super(code + ': ' + message)
    this.name = 'NovelaiVersionError'
  }
}

/**
 * 回滚失败必须留痕：如果 ROLLBACK 本身失败，事务可能仍挂着，后续写入会一直报「事务中」。
 * 空 catch 会被 G12 拦下，也确实该拦。
 */
function rollbackOrLog(db: ReturnType<typeof getDatabase>, context: string): void {
  try { db.exec('ROLLBACK') } catch (error) {
    logEvent('error', 'novelai', 'Rollback failed', { context: context + ': ' + (error instanceof Error ? error.message : String(error)), errorCode: 'NOVELAI_ROLLBACK_FAILED', retryable: true })
  }
}

const now = (): string => new Date().toISOString()
const id = (prefix: string): string => prefix + '_' + crypto.randomUUID().replaceAll('-', '').slice(0, 24)

function text(value: unknown, field: string, max = 200_000): string {
  if (typeof value !== 'string') throw new NovelaiVersionError('INVALID_INPUT', field + ' must be a string')
  if (value.length > max) throw new NovelaiVersionError('INVALID_INPUT', field + ' is too long')
  return value
}

/**
 * 版本里只存非主 raw：primary 强制清空，读的时候用 snapshot 还原。
 * 这样「主提示词有几份真相」这个问题在数据层就不存在。
 */
function serializeVersionDocument(document: NovelaiDocument): string {
  const validated = validateNovelaiDocument({ ...document, primary: '' })
  if (!validated.ok) throw new NovelaiVersionError('INVALID_INPUT', 'document is invalid: ' + validated.diagnostics.map((d) => d.path + ' ' + d.message).join('; '))
  return JSON.stringify({ ...validated.document, primary: '' })
}

function parseVersionDocument(json: unknown, snapshot: string): NovelaiDocument | null {
  if (typeof json !== 'string' || !json) return null
  try {
    const parsed = JSON.parse(json) as NovelaiDocument
    const validated = validateNovelaiDocument({ ...parsed, primary: snapshot })
    return validated.ok ? validated.document : null
  } catch {
    // 坏 JSON 不让整个版本读不出来：document 记 null，snapshot 仍然可用。
    return null
  }
}

function rowToWork(row: unknown[]): NovelaiWork {
  return {
    id: String(row[0]),
    name: String(row[1]),
    originSnapshot: row[2] === null ? null : String(row[2]),
    saved: Number(row[3]) === 1,
    lastVersionId: row[4] === null ? null : String(row[4]),
    revision: Number(row[5]),
    createdAt: String(row[6]),
    lastUsedAt: String(row[7]),
  }
}

const WORK_COLUMNS = 'id,name,origin_snapshot,saved,last_version_id,revision,created_at,last_used_at'

export function getNovelaiWork(workId: string): NovelaiWork | null {
  const row = getDatabase().exec('SELECT ' + WORK_COLUMNS + ' FROM novelai_work WHERE id=?', [workId])[0]?.values?.[0]
  return row ? rowToWork(row) : null
}

export function listNovelaiWorks(): NovelaiWork[] {
  const rows = getDatabase().exec('SELECT ' + WORK_COLUMNS + ' FROM novelai_work ORDER BY last_used_at DESC, id ASC')[0]?.values ?? []
  return rows.map(rowToWork)
}

function rowToVersion(row: unknown[]): NovelaiVersion {
  return {
    id: String(row[0]),
    workId: String(row[1]),
    parentId: row[2] === null ? null : String(row[2]),
    number: Number(row[3]),
    branchId: String(row[4]),
    branchNumber: Number(row[5]),
    snapshot: String(row[6]),
    document: parseVersionDocument(row[11], String(row[6])),
    source: String(row[7]) === 'agent' ? 'agent' : 'user',
    operation: String(row[8]),
    createdAt: String(row[9]),
    deletedAt: row[10] === null || row[10] === undefined ? null : String(row[10]),
  }
}

const VERSION_COLUMNS = 'id,work_id,parent_id,number,branch_id,branch_number,snapshot,source,operation,created_at,deleted_at,document_json'

export function getNovelaiVersion(versionId: string): NovelaiVersion | null {
  const row = getDatabase().exec('SELECT ' + VERSION_COLUMNS + ' FROM novelai_version WHERE id=?', [versionId])[0]?.values?.[0]
  return row ? rowToVersion(row) : null
}

function insertVersion(input: { workId: string; parentId: string | null; number: number; branchId: string; branchNumber: number; snapshot: string; document?: NovelaiDocument | null; source: NovelaiVersionSource; operation: string; versionId?: string }): NovelaiVersion {
  const versionId = input.versionId || id('nai_v')
  getDatabase().run(
    'INSERT INTO novelai_version (id,work_id,parent_id,number,branch_id,branch_number,snapshot,document_json,source,operation,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [versionId, input.workId, input.parentId, input.number, input.branchId, input.branchNumber, input.snapshot, input.document ? serializeVersionDocument(input.document) : null, input.source, input.operation, now()],
  )
  return getNovelaiVersion(versionId)!
}

export function createNovelaiWork(input: { name: string; snapshot: string }): { work: NovelaiWork; root: NovelaiVersion } {
  const name = text(input.name, 'name', 120).trim()
  if (!name) throw new NovelaiVersionError('INVALID_INPUT', 'work name is required')
  const snapshot = text(input.snapshot, 'snapshot')
  const workId = id('nai_w')
  const versionId = id('nai_v')
  const created = now()
  const db = getDatabase()
  db.exec('BEGIN IMMEDIATE')
  try {
    db.run('INSERT INTO novelai_work (id,name,origin_snapshot,saved,last_version_id,revision,created_at,last_used_at) VALUES (?,?,?,0,?,1,?,?)', [workId, name, snapshot, versionId, created, created])
    const root = insertVersion({ workId, parentId: null, number: 1, branchId: versionId, branchNumber: 1, snapshot, source: 'user', operation: 'create', versionId })
    db.exec('COMMIT')
    saveDatabase()
    return { work: getNovelaiWork(workId)!, root }
  } catch (error) {
    rollbackOrLog(db, 'transaction')
    throw error
  }
}

function childCount(versionId: string): number {
  return Number(getDatabase().exec('SELECT count(*) FROM novelai_version WHERE parent_id=? AND deleted_at IS NULL', [versionId])[0]?.values?.[0]?.[0] ?? 0)
}

export interface NewVersionInput {
  workId: string
  parentVersionId: string
  snapshot: string
  source?: NovelaiVersionSource
  operation?: string
  expectedRevision: number
  owner?: NovelaiEditOwner
  /** N1 文档（非主 raw 会被存进 document_json）。 */
  document?: NovelaiDocument | null
}

export function createNovelaiVersion(input: NewVersionInput): { version: NovelaiVersion; branched: boolean; unchanged: boolean } {
  const work = getNovelaiWork(input.workId)
  if (!work) throw new NovelaiVersionError('WORK_NOT_FOUND', 'work not found')
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision !== work.revision) {
    throw new NovelaiVersionError('REVISION_CONFLICT', 'work changed since revision ' + input.expectedRevision)
  }
  novelaiEditSessions.assertWrite({ kind: 'work', id: work.id }, input.owner)
  const parent = getNovelaiVersion(input.parentVersionId)
  if (!parent) throw new NovelaiVersionError('VERSION_NOT_FOUND', 'parent version not found')
  if (parent.workId !== work.id) throw new NovelaiVersionError('CROSS_WORK_PARENT', 'parent version belongs to another work')
  if (parent.deletedAt) throw new NovelaiVersionError('VERSION_NOT_FOUND', 'parent version is in the recycle bin')
  const snapshot = text(input.snapshot, 'snapshot')
  // N2 第 3/4 项：raw 与 document **全同**才算没变化。只改负向/角色/参数也必须产版，
  // 否则这些编辑会被静默丢弃（旧实现只比 snapshot）。
  const nextDocument = input.document ?? null
  const documentChanged = novelaiDocumentSignature(nextDocument) !== novelaiDocumentSignature(parent.document ?? null)
  if (snapshot === parent.snapshot && !documentChanged) return { version: parent, branched: false, unchanged: true }
  const db = getDatabase()
  const nextNumber = Number(db.exec('SELECT coalesce(max(number),0)+1 FROM novelai_version WHERE work_id=?', [work.id])[0].values[0][0])
  const branched = childCount(parent.id) > 0
  const versionId = id('nai_v')
  const branchId = branched ? versionId : parent.branchId
  const branchNumber = branched ? parent.branchNumber + 1 : parent.branchNumber
  db.exec('BEGIN IMMEDIATE')
  try {
    const version = insertVersion({ workId: work.id, parentId: parent.id, number: nextNumber, branchId, branchNumber, snapshot, document: nextDocument, source: input.source === 'agent' ? 'agent' : 'user', operation: text(input.operation ?? '', 'operation', 200), versionId })
    db.run('UPDATE novelai_work SET last_version_id=?, last_used_at=?, revision=revision+1 WHERE id=?', [version.id, now(), work.id])
    db.exec('COMMIT')
    saveDatabase()
    return { version, branched, unchanged: false }
  } catch (error) {
    rollbackOrLog(db, 'transaction')
    throw error
  }
}

/**
 * The line a user sees for one branch: the path from the root down to that branch's newest
 * version, oldest first. A fork's own branch starts at the fork, so this deliberately walks
 * ancestors instead of filtering by `branch_id` — filtering would hide the shared history the
 * version bar is supposed to show.
 */
export function listNovelaiBranchLine(workId: string, branchId?: string): NovelaiVersion[] {
  const work = getNovelaiWork(workId)
  if (!work) throw new NovelaiVersionError('WORK_NOT_FOUND', 'work not found')
  const targetBranch = branchId || (work.lastVersionId ? getNovelaiVersion(work.lastVersionId)?.branchId : undefined)
  if (!targetBranch) return []
  const newest = getDatabase().exec('SELECT ' + VERSION_COLUMNS + ' FROM novelai_version WHERE work_id=? AND branch_id=? AND deleted_at IS NULL ORDER BY number DESC LIMIT 1', [workId, targetBranch])[0]?.values?.[0]
  if (!newest) return []
  const line: NovelaiVersion[] = []
  let cursor: NovelaiVersion | null = rowToVersion(newest)
  const guard = new Set<string>()
  while (cursor && !guard.has(cursor.id)) {
    guard.add(cursor.id)
    line.push(cursor)
    cursor = cursor.parentId ? getNovelaiVersion(cursor.parentId) : null
  }
  return line.reverse()
}

export interface NovelaiBranchSummary {
  readonly id: string
  readonly name: string | null
  /** Ordinal of the branch inside the work (`b1`, `b2`…), matching what the version chips show. */
  readonly branchNumber: number
  /** Version number of the row that started the branch. */
  readonly number: number
  readonly tipVersionId: string
  readonly tipNumber: number
  readonly size: number
}

/**
 * Branches of a work, newest tip first.
 *
 * The workbench used to show only the current line, so every branch but the active one was
 * invisible even though the model supports them. A branch is the version row that started it, which
 * is why `number` here is that row's version number.
 */
export function listNovelaiBranches(workId: string): NovelaiBranchSummary[] {
  const work = getNovelaiWork(workId)
  if (!work) throw new NovelaiVersionError('WORK_NOT_FOUND', 'work not found')
  const rows = getDatabase().exec(
    'SELECT branch_id, MAX(number) AS tip, COUNT(*) AS size FROM novelai_version WHERE work_id=? AND deleted_at IS NULL GROUP BY branch_id ORDER BY tip DESC',
    [workId],
  )[0]?.values ?? []
  return rows.map(row => {
    const branchId = String(row[0])
    const tipNumber = Number(row[1])
    const tip = getNovelaiVersion(branchId)
    return {
      id: branchId,
      name: getNovelaiBranchName(branchId),
      branchNumber: tip ? tip.branchNumber : 1,
      number: tip ? tip.number : tipNumber,
      tipVersionId: branchId,
      tipNumber,
      size: Number(row[2]),
    }
  })
}

export function setNovelaiBranchName(input: { workId: string; branchId: string; name: string; expectedRevision: number; owner?: NovelaiEditOwner }): void {
  const { workId, branchId, expectedRevision } = input
  novelaiEditSessions.assertWrite({ kind: 'work', id: workId }, input.owner)
  const work = getNovelaiWork(workId)
  if (!work) throw new NovelaiVersionError('WORK_NOT_FOUND', 'work not found')
  // 改名是真实写操作：必须带 revision，否则两个编辑器并发改名会「最后写入者赢」，
  // 而且不 bump revision 的话别人根本察觉不到分支名变了。
  if (!Number.isInteger(expectedRevision) || expectedRevision !== work.revision) {
    throw new NovelaiVersionError('REVISION_CONFLICT', 'work changed since revision ' + expectedRevision)
  }
  const branch = getNovelaiVersion(branchId)
  if (!branch || branch.workId !== workId) throw new NovelaiVersionError('VERSION_NOT_FOUND', 'branch not found in this work')
  const clean = text(input.name, 'name', 60).trim()
  if (!clean) throw new NovelaiVersionError('INVALID_INPUT', 'branch name is required')
  const db = getDatabase()
  db.exec('BEGIN IMMEDIATE')
  try {
    db.run('INSERT INTO novelai_branch_name (branch_id,work_id,name,created_at) VALUES (?,?,?,?) ON CONFLICT(branch_id) DO UPDATE SET name=excluded.name', [branchId, workId, clean, now()])
    db.run('UPDATE novelai_work SET revision=revision+1, last_used_at=? WHERE id=?', [now(), workId])
    db.exec('COMMIT')
    saveDatabase()
  } catch (error) {
    rollbackOrLog(db, 'transaction')
    throw error
  }
}

export function getNovelaiBranchName(branchId: string): string | null {
  const row = getDatabase().exec('SELECT name FROM novelai_branch_name WHERE branch_id=?', [branchId])[0]?.values?.[0]
  return row ? String(row[0]) : null
}

export function linkNovelaiVersionImage(input: { versionId: string; imageId: string; seed?: number | null; variant?: string; owner?: NovelaiEditOwner }): void {
  const version = getNovelaiVersion(input.versionId)
  if (!version) throw new NovelaiVersionError('VERSION_NOT_FOUND', 'version not found')
  novelaiEditSessions.assertWrite({ kind: 'work', id: version.workId }, input.owner)
  const imageId = text(input.imageId, 'imageId', 200)
  const sort = Number(getDatabase().exec('SELECT coalesce(max(sort),-1)+1 FROM novelai_version_image WHERE version_id=?', [version.id])[0].values[0][0])
  getDatabase().run('INSERT OR IGNORE INTO novelai_version_image (id,version_id,image_id,seed,variant,sort) VALUES (?,?,?,?,?,?)', [id('nai_vi'), version.id, imageId, input.seed ?? null, input.variant ?? '', sort])
  saveDatabase()
}

export function listNovelaiVersionImages(versionId: string): Array<{ id: string; versionId: string; imageId: string; seed: number | null; variant: string; sort: number }> {
  const rows = getDatabase().exec('SELECT id,version_id,image_id,seed,variant,sort FROM novelai_version_image WHERE version_id=? ORDER BY sort ASC, id ASC', [versionId])[0]?.values ?? []
  return rows.map(row => ({ id: String(row[0]), versionId: String(row[1]), imageId: String(row[2]), seed: row[3] === null ? null : Number(row[3]), variant: String(row[4]), sort: Number(row[5]) }))
}

/** 「这张图出现在哪些版本」— the reverse lookup the reference tool does not provide. */
export function listNovelaiVersionsByImage(imageId: string): NovelaiVersion[] {
  const rows = getDatabase().exec(
    'SELECT v.' + VERSION_COLUMNS.replace(/,/g, ',v.') + ' FROM novelai_version v JOIN novelai_version_image i ON i.version_id=v.id WHERE i.image_id=? ORDER BY v.created_at DESC',
    [imageId],
  )[0]?.values ?? []
  return rows.map(rowToVersion)
}
// ── Recycle bin and guarded deletion ────────────────────────────────────────
// Three separable operations, because conflating them is how users lose work:
//  * soft delete ONE version (only a leaf, so no orphaned children),
//  * soft delete a whole branch INCLUDING descendants (E7),
//  * permanent removal, refused while anything still references the row (F8).
export type NovelaiDeleteMode = 'single' | 'branch'

function descendantsOf(versionId: string): string[] {
  const rows = getDatabase().exec(
    'WITH RECURSIVE tree(id) AS (SELECT id FROM novelai_version WHERE parent_id=? UNION ALL SELECT v.id FROM novelai_version v JOIN tree t ON v.parent_id=t.id) SELECT id FROM tree',
    [versionId],
  )[0]?.values ?? []
  return rows.map(row => String(row[0]))
}

export function softDeleteNovelaiVersion(input: { workId: string; versionId: string; mode: NovelaiDeleteMode; expectedRevision: number; owner?: NovelaiEditOwner }): { deleted: string[] } {
  const work = getNovelaiWork(input.workId)
  if (!work) throw new NovelaiVersionError('WORK_NOT_FOUND', 'work not found')
  if (input.expectedRevision !== work.revision) throw new NovelaiVersionError('REVISION_CONFLICT', 'work changed since revision ' + input.expectedRevision)
  novelaiEditSessions.assertWrite({ kind: 'work', id: work.id }, input.owner)
  const version = getNovelaiVersion(input.versionId)
  if (!version || version.workId !== work.id || version.deletedAt) throw new NovelaiVersionError('VERSION_NOT_FOUND', 'version not found')
  const targets = input.mode === 'branch' ? [version.id, ...descendantsOf(version.id)] : [version.id]
  // A single delete must leave no orphaned child: either the whole branch goes, or the user picks a leaf.
  if (input.mode === 'single' && childCount(version.id) > 0) throw new NovelaiVersionError('INVALID_INPUT', 'version has children; delete the branch instead')
  const stamp = now()
  const db = getDatabase()
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const target of targets) db.run('UPDATE novelai_version SET deleted_at=? WHERE id=? AND deleted_at IS NULL', [stamp, target])
    if (input.mode === 'branch') db.run('DELETE FROM novelai_branch_name WHERE branch_id=?', [version.id])
    const remaining = getDatabase().exec('SELECT ' + VERSION_COLUMNS + ' FROM novelai_version WHERE work_id=? AND deleted_at IS NULL ORDER BY number DESC LIMIT 1', [work.id])[0]?.values?.[0]
    const nextLast = remaining ? String(remaining[0]) : null
    db.run('UPDATE novelai_work SET last_version_id=?, last_used_at=?, revision=revision+1 WHERE id=?', [nextLast, stamp, work.id])
    db.exec('COMMIT')
    saveDatabase()
    return { deleted: targets }
  } catch (error) {
    rollbackOrLog(db, 'transaction')
    throw error
  }
}

/** Restore a version and every deleted ancestor, so the line is never left with a hole. */
/**
 * Batch recycle-bin operations (M6).
 *
 * All-or-nothing: every id is validated before the first write, so a batch that names one foreign or
 * live version cannot leave the work half-deleted. The revision bumps once, which is what a single
 * user action deserves.
 */
export function softDeleteNovelaiVersions(input: { workId: string; versionIds: string[]; expectedRevision: number; owner?: NovelaiEditOwner }): { deleted: string[] } {
  const work = getNovelaiWork(input.workId)
  if (!work) throw new NovelaiVersionError('WORK_NOT_FOUND', 'work not found')
  if (input.expectedRevision !== work.revision) throw new NovelaiVersionError('REVISION_CONFLICT', 'work changed since revision ' + input.expectedRevision)
  novelaiEditSessions.assertWrite({ kind: 'work', id: work.id }, input.owner)
  const ids = [...new Set(input.versionIds.filter(id => typeof id === 'string' && id))]
  if (!ids.length) throw new NovelaiVersionError('INVALID_INPUT', 'no versions selected')
  const versions = ids.map(id => {
    const version = getNovelaiVersion(id)
    if (!version || version.workId !== work.id || version.deletedAt) throw new NovelaiVersionError('VERSION_NOT_FOUND', 'version not found: ' + id)
    return version
  })
  // Same invariant as the single delete, but a child that is ALSO in the batch is being deleted too, so
  // it must not block: selecting a tail and its parent together is a legitimate batch.
  const selected = new Set(ids)
  for (const version of versions) {
    const liveChildren = (getDatabase().exec('SELECT id FROM novelai_version WHERE parent_id=? AND deleted_at IS NULL', [version.id])[0]?.values ?? [])
      .map(row => String(row[0]))
      .filter(childId => !selected.has(childId))
    if (liveChildren.length > 0) throw new NovelaiVersionError('INVALID_INPUT', 'version has children: ' + version.id)
  }
  const stamp = now()
  const db = getDatabase()
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const id of ids) db.run('UPDATE novelai_version SET deleted_at=? WHERE id=? AND deleted_at IS NULL', [stamp, id])
    const remaining = db.exec('SELECT ' + VERSION_COLUMNS + ' FROM novelai_version WHERE work_id=? AND deleted_at IS NULL ORDER BY number DESC LIMIT 1', [work.id])[0]?.values?.[0]
    db.run('UPDATE novelai_work SET last_version_id=?, last_used_at=?, revision=revision+1 WHERE id=?', [remaining ? String(remaining[0]) : null, stamp, work.id])
    db.exec('COMMIT')
    saveDatabase()
    return { deleted: ids }
  } catch (error) {
    rollbackOrLog(db, 'transaction')
    throw error
  }
}

export function restoreNovelaiVersions(versionIds: string[], owner?: NovelaiEditOwner, expectedRevision?: number): NovelaiVersion[] {
  const ids = [...new Set(versionIds.filter(id => typeof id === 'string' && id))]
  if (!ids.length) throw new NovelaiVersionError('INVALID_INPUT', 'no versions selected')

  // 预检：全部存在、同一个 work；任何一个不合格都不动数据。
  const versions = ids.map(id => {
    const version = getNovelaiVersion(id)
    if (!version) throw new NovelaiVersionError('VERSION_NOT_FOUND', 'version not found: ' + id)
    return version
  })
  const workIds = new Set(versions.map(version => version.workId))
  if (workIds.size !== 1) throw new NovelaiVersionError('INVALID_INPUT', 'batch restore must stay within one work')
  const workId = versions[0].workId
  novelaiEditSessions.assertWrite({ kind: 'work', id: workId }, owner)
  const work = getNovelaiWork(workId)
  if (!work) throw new NovelaiVersionError('WORK_NOT_FOUND', 'work not found')
  if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision !== work.revision)) {
    throw new NovelaiVersionError('REVISION_CONFLICT', 'work changed since revision ' + expectedRevision)
  }

  // 还原一条被删版本时，它被一并软删的祖先也要回来（否则链断在半空）。
  const toRestore = new Set<string>()
  for (const version of versions) {
    let cursor: NovelaiVersion | null = version
    while (cursor) {
      if (cursor.deletedAt) toRestore.add(cursor.id)
      cursor = cursor.parentId ? getNovelaiVersion(cursor.parentId) : null
    }
  }

  const db = getDatabase()
  const stamp = now()
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const id of toRestore) db.run('UPDATE novelai_version SET deleted_at=NULL WHERE id=?', [id])
    db.run('UPDATE novelai_work SET last_version_id=?, last_used_at=?, revision=revision+1 WHERE id=?', [versions[0].id, stamp, workId])
    db.exec('COMMIT')
    saveDatabase()
  } catch (error) {
    rollbackOrLog(db, 'transaction')
    throw error
  }
  return ids.map(id => getNovelaiVersion(id)!)
}

/**
 * 批量永久删除：预检（存在 / 同 work / 已回收 / 无活动子节点）→ 单事务 → 一轮 revision。
 * 任一条不合格整批拒绝，不做「删了一半」。
 */
export function purgeNovelaiVersions(versionIds: string[], owner?: NovelaiEditOwner): { purged: string[] } {
  const ids = [...new Set(versionIds.filter(id => typeof id === 'string' && id))]
  if (!ids.length) throw new NovelaiVersionError('INVALID_INPUT', 'no versions selected')
  const versions = ids.map(id => {
    const version = getNovelaiVersion(id)
    if (!version) throw new NovelaiVersionError('VERSION_NOT_FOUND', 'version not found: ' + id)
    return version
  })
  const workIds = new Set(versions.map(version => version.workId))
  if (workIds.size !== 1) throw new NovelaiVersionError('INVALID_INPUT', 'batch purge must stay within one work')
  const workId = versions[0].workId
  novelaiEditSessions.assertWrite({ kind: 'work', id: workId }, owner)

  const selected = new Set(ids)
  for (const version of versions) {
    if (!version.deletedAt) throw new NovelaiVersionError('INVALID_INPUT', 'version must be in the recycle bin before purge: ' + version.id)
    const liveChildren = (getDatabase().exec('SELECT id FROM novelai_version WHERE parent_id=? AND deleted_at IS NULL', [version.id])[0]?.values ?? [])
      .map(row => String(row[0]))
      .filter(childId => !selected.has(childId))
    if (liveChildren.length > 0) throw new NovelaiVersionError('INVALID_INPUT', 'version still has live children: ' + version.id)
  }

  const db = getDatabase()
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const id of ids) {
      db.run('DELETE FROM novelai_version_image WHERE version_id=?', [id])
      db.run('DELETE FROM novelai_version WHERE id=?', [id])
    }
    db.run('UPDATE novelai_work SET last_used_at=?, revision=revision+1 WHERE id=?', [now(), workId])
    db.exec('COMMIT')
    saveDatabase()
  } catch (error) {
    rollbackOrLog(db, 'transaction')
    throw error
  }
  return { purged: ids }
}

export function restoreNovelaiVersion(versionId: string, owner?: NovelaiEditOwner, expectedRevision?: number): NovelaiVersion {
  const version = getNovelaiVersion(versionId)
  if (!version) throw new NovelaiVersionError('VERSION_NOT_FOUND', 'version not found')
  novelaiEditSessions.assertWrite({ kind: 'work', id: version.workId }, owner)
  const work = getNovelaiWork(version.workId)
  if (!work) throw new NovelaiVersionError('WORK_NOT_FOUND', 'work not found')
  // 与其它写入口一致：revision 不是最新就拒绝，避免用旧快照覆盖别人的新编辑。
  if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision !== work.revision)) {
    throw new NovelaiVersionError('REVISION_CONFLICT', 'work changed since revision ' + expectedRevision)
  }
  const db = getDatabase()
  const restored: string[] = []
  let cursor: NovelaiVersion | null = version
  while (cursor) {
    if (cursor.deletedAt) { db.run('UPDATE novelai_version SET deleted_at=NULL WHERE id=?', [cursor.id]); restored.push(cursor.id) }
    cursor = cursor.parentId ? getNovelaiVersion(cursor.parentId) : null
  }
  db.run('UPDATE novelai_work SET last_version_id=?, last_used_at=?, revision=revision+1 WHERE id=?', [version.id, now(), version.workId])
  saveDatabase()
  return getNovelaiVersion(version.id)!
}

/** Permanent removal. Refused while the version still has live children or the work is not empty. */
export function purgeNovelaiVersion(versionId: string, owner?: NovelaiEditOwner): void {
  const version = getNovelaiVersion(versionId)
  if (!version) throw new NovelaiVersionError('VERSION_NOT_FOUND', 'version not found')
  novelaiEditSessions.assertWrite({ kind: 'work', id: version.workId }, owner)
  // 永久删除只对「已在回收站」的版本开放：活动版本必须先软删，
  // 否则一次误点就再也回不来了（注释一直这么写，实现却漏了这条检查）。
  if (!version.deletedAt) throw new NovelaiVersionError('INVALID_INPUT', 'version must be in the recycle bin before purge')
  if (childCount(version.id) > 0) throw new NovelaiVersionError('INVALID_INPUT', 'version still has live children')
  const db = getDatabase()
  db.exec('BEGIN IMMEDIATE')
  try {
    db.run('DELETE FROM novelai_version_image WHERE version_id=?', [version.id])
    db.run('DELETE FROM novelai_version WHERE id=?', [version.id])
    db.exec('COMMIT')
    saveDatabase()
  } catch (error) {
    rollbackOrLog(db, 'transaction')
    throw error
  }
}

export function listNovelaiDeletedVersions(workId: string): NovelaiVersion[] {
  const rows = getDatabase().exec('SELECT ' + VERSION_COLUMNS + ' FROM novelai_version WHERE work_id=? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC, number DESC', [workId])[0]?.values ?? []
  return rows.map(rowToVersion)
}
