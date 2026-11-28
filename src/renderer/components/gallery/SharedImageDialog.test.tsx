// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SharedImageDialog } from './SharedImageDialog'

const references = {
  imageId: '42',
  shared: true,
  works: [
    { workId: 'w1', workName: '作品 A', versions: [{ versionId: 'v1', number: 1 }, { versionId: 'v2', number: 3 }] },
    { workId: 'w2', workName: '作品 B', versions: [{ versionId: 'v3', number: 2 }] },
  ],
}

type DetachInput = { imageId: string; scope: 'work' | 'gallery'; workId?: string; expectedRevision?: number; reason?: string }
const api = {
  references: vi.fn(async (_imageId: string) => references),
  detach: vi.fn(async (_input: DetachInput) => ({ imageId: '42', scope: 'work' as const, detached: 2, remaining: 1, ledgerId: null })),
}

beforeEach(() => {
  cleanup()
  api.references.mockClear()
  api.detach.mockClear()
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { novelai: { images: api } },
  })
})

describe('shared image dialog', () => {
  it('lists every referencing work with its version numbers', async () => {
    render(<SharedImageDialog imageId="42" open onClose={() => {}} />)
    expect(await screen.findByText(/共 3 处引用，来自 2 个作品/)).toBeTruthy()
    // 作品名同时出现在引用列表和「选择作品」下拉里，两处都应存在
    expect(screen.getAllByText('作品 A').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText(/版本 r1、r3/)).toBeTruthy()
    expect(screen.getAllByText('作品 B').length).toBeGreaterThanOrEqual(2)
  })

  it('explains that only links are removed, never the file', async () => {
    render(<SharedImageDialog imageId="42" open onClose={() => {}} />)
    await screen.findByText(/共 3 处引用/)
    expect(screen.getByText(/不会删除图片文件/)).toBeTruthy()
  })

  it('detaches from the selected work only', async () => {
    const onDone = vi.fn()
    render(<SharedImageDialog imageId="42" open onClose={() => {}} onDone={onDone} />)
    await screen.findByText(/共 3 处引用/)
    fireEvent.change(screen.getByLabelText('选择作品'), { target: { value: 'w2' } })
    fireEvent.click(screen.getByText('解除'))
    await waitFor(() => expect(api.detach).toHaveBeenCalledTimes(1))
    expect(api.detach.mock.calls[0]?.[0]).toMatchObject({ imageId: '42', scope: 'work', workId: 'w2' })
    await waitFor(() => expect(onDone).toHaveBeenCalledWith({ action: 'detach-work', detached: 2 }))
  })

  it('records a gallery trash entry when moving the whole image to the recycle bin', async () => {
    const onDone = vi.fn()
    render(<SharedImageDialog imageId="42" open onClose={() => {}} onDone={onDone} />)
    await screen.findByText(/共 3 处引用/)
    fireEvent.click(screen.getByText('移入回收站'))
    await waitFor(() => expect(api.detach).toHaveBeenCalledTimes(1))
    expect(api.detach.mock.calls[0]?.[0]).toMatchObject({ imageId: '42', scope: 'gallery' })
    expect(api.detach.mock.calls[0]?.[0]?.workId).toBeUndefined()
    await waitFor(() => expect(onDone).toHaveBeenCalledWith({ action: 'gallery', detached: 2 }))
  })

  it('surfaces a refusal instead of closing the dialog', async () => {
    api.detach.mockRejectedValueOnce(new Error('REVISION_CONFLICT: work changed since revision 3'))
    const onClose = vi.fn()
    render(<SharedImageDialog imageId="42" open onClose={onClose} />)
    await screen.findByText(/共 3 处引用/)
    fireEvent.click(screen.getByText('移入回收站'))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
  })
})
