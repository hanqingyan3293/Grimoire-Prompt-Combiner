import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let testRoot = ''

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'exe' ? path.join(testRoot, 'Grimoire.exe') : testRoot),
  },
}))

import { closeDatabase, initDatabase } from '../database'
import { createNovelaiVersion, createNovelaiWork, getNovelaiVersion, getNovelaiWork, linkNovelaiVersionImage, listNovelaiVersionImages, softDeleteNovelaiVersion } from './novelai-version.service'
import { assertNovelaiImageRemovable } from './novelai-asset.service'
import {
  addImageToCollection,
  createImageCollection,
  detachImage,
  isSharedImage,
  listCollectionImages,
  listImageReferences,
  listImageTrash,
  restoreImageFromTrash,
} from './novelai-image.service'

beforeEach(async () => {
  testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-nai-image-'))
  await initDatabase()
})

afterEach(() => {
  closeDatabase()
  fs.rmSync(testRoot, { recursive: true, force: true })
})

/** 两个作品各引用同一张图 → 典型共用图。 */
function sharedImageFixture() {
  const a = createNovelaiWork({ name: '作品 A', snapshot: 'a' })
  const b = createNovelaiWork({ name: '作品 B', snapshot: 'b' })
  linkNovelaiVersionImage({ versionId: a.root.id, imageId: 'img_shared' })
  linkNovelaiVersionImage({ versionId: b.root.id, imageId: 'img_shared' })
  return { a, b }
}

describe('shared image references (N3)', () => {
  it('detects a shared image across works', () => {
    const { a, b } = sharedImageFixture()
    expect(isSharedImage('img_shared')).toBe(true)
    const references = listImageReferences('img_shared')
    expect(references.map((reference) => reference.workId).sort()).toEqual([a.work.id, b.work.id].sort())
  })

  it('scope=work only detaches this work and leaves the other work untouched', () => {
    const { a, b } = sharedImageFixture()
    const result = detachImage({ imageId: 'img_shared', scope: 'work', workId: a.work.id, expectedRevision: getNovelaiWork(a.work.id)!.revision })
    expect(result.detached).toBe(1)
    expect(result.remaining).toBe(1)
    const remaining = listImageReferences('img_shared')
    expect(remaining).toHaveLength(1)
    expect(remaining[0].workId).toBe(b.work.id)
    // 只动关联：没有写图库回收站账本
    expect(listImageTrash()).toHaveLength(0)
    // 受影响的 work 的 revision 增加，别的 work 不变
    expect(getNovelaiWork(a.work.id)!.revision).toBeGreaterThan(1)
  })

  it('scope=gallery detaches everywhere, records a ledger row and can be restored exactly', () => {
    sharedImageFixture()
    const result = detachImage({ imageId: 'img_shared', scope: 'gallery', reason: '共用图回收' })
    expect(result.detached).toBe(2)
    expect(result.remaining).toBe(0)
    expect(listImageReferences('img_shared')).toHaveLength(0)
    const trash = listImageTrash()
    expect(trash).toHaveLength(1)
    expect(trash[0].removed).toBe(2)
    expect(trash[0].scope).toBe('gallery')

    const restored = restoreImageFromTrash(trash[0].id)
    expect(restored.restored).toBe(2)
    expect(listImageReferences('img_shared')).toHaveLength(2)
    expect(listImageTrash()[0].restoredAt).not.toBeNull()
  })

  it('refuses a stale revision so a concurrent add cannot be wiped out', () => {
    const { a } = sharedImageFixture()
    const stale = getNovelaiWork(a.work.id)!.revision - 1
    expect(() => detachImage({ imageId: 'img_shared', scope: 'work', workId: a.work.id, expectedRevision: stale })).toThrow(/REVISION_CONFLICT/)
    expect(listImageReferences('img_shared')).toHaveLength(2)
  })

  it('keeps seed/variant/sort when restoring', () => {
    const { a } = sharedImageFixture()
    // 追加一条带元数据的引用
    const next = createNovelaiVersion({ workId: a.work.id, parentVersionId: a.root.id, snapshot: 'a2', source: 'user', operation: 'edit', expectedRevision: getNovelaiWork(a.work.id)!.revision })
    linkNovelaiVersionImage({ versionId: next.version.id, imageId: 'img_shared', seed: 4242, variant: 'v2' })
    detachImage({ imageId: 'img_shared', scope: 'gallery' })
    const trash = listImageTrash()[0]
    restoreImageFromTrash(trash.id)
    const links = listNovelaiVersionImages(next.version.id)
    expect(links[0].seed).toBe(4242)
    expect(links[0].variant).toBe('v2')
    expect(getNovelaiVersion(next.version.id)).not.toBeNull()
  })

  it('throws when nothing is referenced instead of writing an empty ledger row', () => {
    expect(() => detachImage({ imageId: 'img_unknown', scope: 'gallery' })).toThrow(/not referenced/)
    expect(listImageTrash()).toHaveLength(0)
  })
})

describe('purge protection (N3 item 3)', () => {
  it('a soft-deleted version still protects the image from permanent deletion', () => {
    const created = createNovelaiWork({ name: '回收站引用', snapshot: 'a' })
    const work = created.work
    linkNovelaiVersionImage({ versionId: created.root.id, imageId: 'img_keep' })
    // 先把版本软删：链接仍然存在，因此图片依然不可删
    softDeleteNovelaiVersion({ workId: work.id, versionId: created.root.id, mode: 'single', expectedRevision: getNovelaiWork(work.id)!.revision })
    expect(() => assertNovelaiImageRemovable('img_keep')).toThrow(/referenced/i)
    // 解除引用后才允许删除
    detachImage({ imageId: 'img_keep', scope: 'gallery' })
    expect(() => assertNovelaiImageRemovable('img_keep')).not.toThrow()
  })
})

describe('image collections (N3)', () => {
  it('creates a collection and keeps members unique', () => {
    const collection = createImageCollection({ name: '参考图' })
    addImageToCollection({ collectionId: collection.id, imageId: 'img_1' })
    addImageToCollection({ collectionId: collection.id, imageId: 'img_1' })
    addImageToCollection({ collectionId: collection.id, imageId: 'img_2' })
    expect(listCollectionImages(collection.id)).toEqual(['img_1', 'img_2'])
  })
})
