// N3 第 2 项：共用图的「三选一」弹窗。
//
// 只在图片被多处引用时才需要它，所以文案必须回答三个问题：
//  1. 这张图现在被哪些作品用着？
//  2. 每个选项会动到谁？（只动关联，不动文件）
//  3. 能不能反悔？（图库回收站可还原，单纯解除不可还原关联）
//
// 刻意不提供「直接删除文件」：文件删除必须走 P1 的受保护路径（托管目录校验 + 引用检查），
// 这个弹窗只负责解除关联。

import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Archive, Link2Off, LoaderCircle } from 'lucide-react'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'

type ImageReferences = {
  imageId: string
  shared: boolean
  works: Array<{ workId: string; workName: string; versions: Array<{ versionId: string; number: number }> }>
}

export function SharedImageDialog({
  imageId,
  open,
  expectedRevisionByWork,
  onClose,
  onDone,
}: {
  imageId: string
  open: boolean
  /** 各作品的当前 revision（有则带上做 CAS；没有就交给服务端的租约检查）。 */
  expectedRevisionByWork?: Record<string, number>
  onClose: () => void
  onDone?: (result: { action: 'detach-work' | 'gallery'; detached: number }) => void
}) {
  const [references, setReferences] = useState<ImageReferences | null>(null)
  const [selectedWork, setSelectedWork] = useState<string>('')
  const [busy, setBusy] = useState<'load' | 'detach-work' | 'gallery' | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !imageId) return
    let disposed = false
    setBusy('load')
    setError(null)
    void window.api.novelai.images.references(imageId)
      .then((result) => {
        if (disposed) return
        setReferences(result)
        setSelectedWork(result.works[0]?.workId ?? '')
      })
      .catch((cause) => { if (!disposed) setError(cause instanceof Error ? cause.message : String(cause)) })
      .finally(() => { if (!disposed) setBusy(null) })
    return () => { disposed = true }
  }, [open, imageId])

  const total = useMemo(() => references?.works.reduce((sum, work) => sum + work.versions.length, 0) ?? 0, [references])

  const run = async (kind: 'detach-work' | 'gallery') => {
    if (!references) return
    setBusy(kind)
    setError(null)
    try {
      const result = await window.api.novelai.images.detach({
        imageId,
        scope: kind === 'gallery' ? 'gallery' : 'work',
        ...(kind === 'gallery' ? {} : { workId: selectedWork }),
        ...(expectedRevisionByWork?.[kind === 'gallery' ? selectedWork : selectedWork] !== undefined
          ? { expectedRevision: expectedRevisionByWork[selectedWork] }
          : {}),
        reason: kind === 'gallery' ? '图库回收站' : '解除单个作品引用',
      })
      onDone?.({ action: kind, detached: result.detached })
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Modal title="这张图被多个地方使用" open={open} onClose={onClose} maxWidth="max-w-lg">
      {busy === 'load' ? (
        <div className="flex items-center gap-2 text-xs text-[var(--color-text-secondary)]" role="status">
          <LoaderCircle size={14} className="ui-spin" aria-hidden="true" />正在查询引用
        </div>
      ) : (
        <div className="space-y-3 text-sm">
          {references && (
            <div className="space-y-1 rounded-[var(--radius-md)] border border-[var(--color-border)] p-2 text-xs">
              <div className="text-[var(--color-text-primary)]">共 {total} 处引用，来自 {references.works.length} 个作品</div>
              {references.works.map((work) => (
                <div key={work.workId} className="flex items-center gap-2 text-[10px] text-[var(--color-text-secondary)]">
                  <span className="min-w-0 flex-1 truncate" title={work.workName}>{work.workName}</span>
                  <span className="shrink-0">版本 {work.versions.map((version) => 'r' + version.number).join('、')}</span>
                </div>
              ))}
            </div>
          )}

          <p className="text-xs text-[var(--color-text-secondary)]">
            这里只会解除「版本引用这张图」的关系，<strong className="text-[var(--color-text-primary)]">不会删除图片文件</strong>。
            文件删除仍由「图库删除」的引用检查把关。
          </p>

          <div className="space-y-2">
            <div className="rounded-[var(--radius-md)] border border-[var(--color-border)] p-2">
              <div className="flex items-center gap-2">
                <Link2Off size={14} aria-hidden="true" />
                <span className="text-xs font-medium">只从这个作品解除</span>
              </div>
              <div className="mt-1 text-[10px] text-[var(--color-text-secondary)]">其它作品的引用原样保留；这个操作不可撤销。</div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <select
                  className="ui-field min-w-[10rem] flex-1 text-xs"
                  aria-label="选择作品"
                  value={selectedWork}
                  onChange={(event) => setSelectedWork(event.target.value)}
                >
                  {references?.works.map((work) => <option key={work.workId} value={work.workId}>{work.workName}</option>)}
                </select>
                <Button size="sm" variant="ghost" onClick={() => void run('detach-work')} disabled={busy !== null || !selectedWork}>
                  {busy === 'detach-work' ? '解除中' : '解除'}
                </Button>
              </div>
            </div>

            <div className="rounded-[var(--radius-md)] border border-[var(--color-border)] p-2">
              <div className="flex items-center gap-2">
                <Archive size={14} aria-hidden="true" />
                <span className="text-xs font-medium">移入图库回收站</span>
              </div>
              <div className="mt-1 text-[10px] text-[var(--color-text-secondary)]">解除所有作品的引用，并记入回收站账本；之后可以还原。</div>
              <div className="mt-2 flex justify-end">
                <Button size="sm" variant="ghost" onClick={() => void run('gallery')} disabled={busy !== null}>
                  {busy === 'gallery' ? '移入中' : '移入回收站'}
                </Button>
              </div>
            </div>
          </div>

          {error && (
            <div className="ui-inline-note ui-inline-note-danger text-[11px]" role="alert">
              <AlertTriangle size={14} aria-hidden="true" /><span className="min-w-0 flex-1 break-all">{error}</span>
            </div>
          )}

          <div className="flex justify-end">
            <Button size="sm" variant="ghost" onClick={onClose} disabled={busy !== null}>取消</Button>
          </div>
        </div>
      )}
    </Modal>
  )
}
