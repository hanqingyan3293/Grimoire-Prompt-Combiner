import { describe, expect, it } from 'vitest'
import { createNovelaiDocument } from '../../../shared/novelai-document'
import { AUTO_CHECKPOINT_DELAY_MS, documentSignature, shouldAutoCheckpoint } from './auto-checkpoint'

const base = createNovelaiDocument({ primary: 'masterpiece, 1girl' })
const baseInput = {
  readOnly: false,
  busy: false,
  leaseReady: true,
  draft: 'masterpiece, 1girl',
  document: base,
  headSnapshot: 'masterpiece, 1girl',
  headDocument: base,
}

describe('auto checkpoint decision', () => {
  it('uses an 800ms quiet window', () => {
    expect(AUTO_CHECKPOINT_DELAY_MS).toBe(800)
  })

  it('skips when nothing changed, so pausing cannot spam versions', () => {
    expect(shouldAutoCheckpoint(baseInput)).toEqual({ create: false, reason: 'unchanged' })
  })

  it('creates when the main prompt differs from the head', () => {
    expect(shouldAutoCheckpoint({ ...baseInput, draft: 'masterpiece, 1girl, smile' })).toEqual({ create: true, reason: 'content-changed' })
  })

  it('creates when only the non-primary document changed', () => {
    const edited = { ...base, negative: 'lowres' }
    expect(shouldAutoCheckpoint({ ...baseInput, document: edited })).toEqual({ create: true, reason: 'content-changed' })
  })

  it('treats character edits as content changes', () => {
    const withCharacter = { ...base, characters: [{ id: 'c1', name: '少女 A', positive: 'silver hair', negative: '' }] }
    expect(shouldAutoCheckpoint({ ...baseInput, document: withCharacter })).toEqual({ create: true, reason: 'content-changed' })
  })

  it('never writes without a lease, when read-only, or while busy', () => {
    expect(shouldAutoCheckpoint({ ...baseInput, leaseReady: false, draft: 'changed' })).toEqual({ create: false, reason: 'no-lease' })
    expect(shouldAutoCheckpoint({ ...baseInput, readOnly: true, draft: 'changed' })).toEqual({ create: false, reason: 'read-only' })
    expect(shouldAutoCheckpoint({ ...baseInput, busy: true, draft: 'changed' })).toEqual({ create: false, reason: 'busy' })
  })

  it('skips when the selected version is not the branch tip', () => {
    expect(shouldAutoCheckpoint({ ...baseInput, draft: 'changed', headIsTip: false })).toEqual({ create: false, reason: 'not-tip' })
  })

  it('refuses empty drafts and missing heads', () => {
    expect(shouldAutoCheckpoint({ ...baseInput, draft: '   ' })).toEqual({ create: false, reason: 'empty-draft' })
    expect(shouldAutoCheckpoint({ ...baseInput, headSnapshot: null })).toEqual({ create: false, reason: 'no-head' })
  })

  it('compares documents without caring about key order', () => {
    const left = { ...base, metadataUnknown: { a: '1', b: '2' } }
    const right = { ...base, metadataUnknown: { b: '2', a: '1' } }
    expect(documentSignature(left)).toBe(documentSignature(right))
  })
})
