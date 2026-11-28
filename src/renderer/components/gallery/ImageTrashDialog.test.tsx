// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ImageTrashDialog } from './ImageTrashDialog'

const entries = [
  { id: 'l1', imageId: '42', scope: 'gallery' as const, workId: null, removed: 2, reason: '图库回收站', createdAt: '2026-11-28T10:00:00.000Z', restoredAt: null },
  { id: 'l2', imageId: '43', scope: 'work' as const, workId: 'w1', removed: 1, reason: '解除单个作品引用', createdAt: '2026-11-28T09:00:00.000Z', restoredAt: '2026-11-28T09:30:00.000Z' },
]

const api = {
  trashList: vi.fn(async () => entries),
  trashRestore: vi.fn(async (_id: string) => ({ restored: 2 })),
  trashForget: vi.fn(async (_id: string) => true),
  delete: vi.fn(async (_id: number) => true),
}

beforeEach(() => {
  cleanup()
  for (const fn of Object.values(api)) fn.mockClear()
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { novelai: { images: api }, images: { delete: api.delete } },
  })
})

describe('image trash dialog', () => {
  it('lists ledger entries and marks restored ones', async () => {
    render(<ImageTrashDialog open onClose={() => {}} />)
    expect(await screen.findByText('#42')).toBeTruthy()
    expect(screen.getByText('#43')).toBeTruthy()
    expect(screen.getByText('已还原')).toBeTruthy()
    expect(screen.getByText('整图回收')).toBeTruthy()
    expect(screen.getByText('单作品解除')).toBeTruthy()
  })

  it('restores a ledger entry', async () => {
    render(<ImageTrashDialog open onClose={() => {}} />)
    await screen.findByText('#42')
    fireEvent.click(screen.getAllByText('还原')[0])
    await waitFor(() => expect(api.trashRestore).toHaveBeenCalledWith('l1'))
  })

  it('purges through the protected image delete first, then forgets the ledger row', async () => {
    render(<ImageTrashDialog open onClose={() => {}} />)
    await screen.findByText('#42')
    fireEvent.click(screen.getAllByText('永久删除')[0])
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith(42))
    await waitFor(() => expect(api.trashForget).toHaveBeenCalledWith('l1'))
  })

  it('keeps the entry when the protected delete refuses (still referenced)', async () => {
    api.delete.mockRejectedValueOnce(new Error('ASSET_IN_USE: image is referenced by 2 version(s)'))
    render(<ImageTrashDialog open onClose={() => {}} />)
    await screen.findByText('#42')
    fireEvent.click(screen.getAllByText('永久删除')[0])
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(api.trashForget).not.toHaveBeenCalled()
    expect(screen.getByText(/仍被版本引用/)).toBeTruthy()
  })

  it('does not allow acting on already-restored rows', async () => {
    render(<ImageTrashDialog open onClose={() => {}} />)
    await screen.findByText('#43')
    const restoreButtons = screen.getAllByText('还原')
    // 第二条（已还原）的按钮必须是 disabled
    expect((restoreButtons[1] as HTMLButtonElement).disabled).toBe(true)
  })
})
