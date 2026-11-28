// 自动检查点：编辑事务静默 800ms 后落一个版本，但「非每键一版」。
//
// 决策逻辑单独放在这里，是因为它要能被单测钉住：什么时候该产出检查点、什么时候必须什么都不做。
// 面板只负责计时与调用，不重复判断。
//
// 关键取舍：
//  * 只比「内容」不比「时间」：内容没变就不产版，避免空版刷历史。
//  * 只比当前分支头：head 是基准，只要 snapshot 或 document 与 head 不同就算有变化。
//  * 任一前置条件不满足（只读/忙/无租约/草稿为空）就静默跳过——自动行为不该弹错。

import type { NovelaiDocument } from '../../../shared/novelai-document'

export const AUTO_CHECKPOINT_DELAY_MS = 800

export interface AutoCheckpointInput {
  readonly readOnly: boolean
  readonly busy: boolean
  readonly leaseReady: boolean
  readonly draft: string
  readonly document: NovelaiDocument | null
  readonly headSnapshot: string | null
  /** 当前选中的版本是否就是分支头；浏览历史时不该自动产版。 */
  readonly headIsTip?: boolean
  readonly headDocument: NovelaiDocument | null
}

export type AutoCheckpointDecision = { readonly create: true; readonly reason: 'content-changed' } | { readonly create: false; readonly reason: string }

/** 归一化后比较：字段顺序无关、undefined 与缺省等价。 */
export function documentSignature(document: NovelaiDocument | null): string {
  if (!document) return 'null'
  const normalized = {
    primary: document.primary ?? '',
    negative: document.negative ?? '',
    characters: (document.characters ?? []).map((character) => ({ id: character.id, name: character.name, positive: character.positive ?? '', negative: character.negative ?? '' })),
    randomPools: (document.randomPools ?? []).map((pool) => ({ id: pool.id, name: pool.name, options: [...(pool.options ?? [])] })),
    quality: { enabled: Boolean(document.quality?.enabled), tokens: [...(document.quality?.tokens ?? [])] },
    generation: Object.fromEntries(Object.entries(document.generation ?? {}).sort(([left], [right]) => left.localeCompare(right))),
    metadataUnknown: Object.fromEntries(Object.entries(document.metadataUnknown ?? {}).sort(([left], [right]) => left.localeCompare(right))),
  }
  return JSON.stringify(normalized)
}

export function shouldAutoCheckpoint(input: AutoCheckpointInput): AutoCheckpointDecision {
  if (input.readOnly) return { create: false, reason: 'read-only' }
  if (input.busy) return { create: false, reason: 'busy' }
  if (!input.leaseReady) return { create: false, reason: 'no-lease' }
  if (!input.draft.trim()) return { create: false, reason: 'empty-draft' }
  if (input.headSnapshot === null) return { create: false, reason: 'no-head' }
  if (input.headIsTip === false) return { create: false, reason: 'not-tip' }

  const snapshotChanged = input.draft !== input.headSnapshot
  const documentChanged = documentSignature(input.document) !== documentSignature(input.headDocument)
  if (!snapshotChanged && !documentChanged) return { create: false, reason: 'unchanged' }
  return { create: true, reason: 'content-changed' }
}
