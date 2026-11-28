// N3 第 3 项：图库回收站（与「版本回收站」是两个不同的东西）。
//
// 版本回收站管的是「作品版本」，图库回收站管的是「共用图被解除后的引用账本」。
// 界面上必须分开：这个弹窗只处理图库账本，不做版本的事。
//
// 「永久删除」刻意**不自己删文件**：它调用 P1 的 `images.delete`（受保护路径 + 引用检查），
// 成功后才有资格把账本行清掉。顺序反了就会留下一条指向已删文件的账本。

import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, RotateCcw, Trash2 } from 'lucide-react'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'

type TrashEntry = { id: string; imageId: string; scope: 'work' | 'gallery'; workId: string | null; removed: number; reason: string; createdAt: string; restoredAt: string | null }

export function ImageTrashDialog({ open, onClose, onChanged }: { open: boolean; onClose: () => void; onChanged?: () => void }) {
  const [entries, setEntries] = useState<TrashEntry[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const list = await window.api.novelai.images.trashList()
      setEntries(list)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  useEffect(() => { if (open) void load() }, [open, load])

  const restore = async (entry: TrashEntry) => {
    setBusy(entry.id)
    setError(null)
    setMessage(null)
    try {
      const result = await window.api.novelai.images.trashRestore(entry.id)
      setMessage(`已还原 ${result.restored} 处引用`)
      await load()
      onChanged?.()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(null)
    }
  }

  const purge = async (entry: TrashEntry) => {
    setBusy(entry.id)
    setError(null)
    setMessage(null)
    try {
      // 先走 P1 的受保护删除：它会拒绝「仍被版本引用」的图片（包括回收站里的版本）。
      await window.api.images.delete(Number(entry.imageId))
      await window.api.novelai.images.trashForget(entry.id)
      setMessage('已永久删除该图片并清理账本')
      await load()
      onChanged?.()
    } catch (cause) {
      const text = cause instanceof Error ? cause.message : String(cause)
      setError(/ASSET_IN_USE|referenced/i.test(text) ? '这张图仍被版本引用（含回收站里的版本），先解除引用或还原后再删。' : text)
    } finally {
      setBusy(null)
    }
  }

  return (
    <Modal title="图库回收站" open={open} onClose={onClose} maxWidth="max-w-lg">
      <div className="space-y-3 text-sm">
        <p className="text-xs text-[var(--color-text-secondary)]">
          这里只记「共用图被解除引用」的账本，和作品里的<b>版本回收站</b>是两件事。
          还原会按原样重建关联；永久删除会走图库的引用检查。
        </p>

        {entries.length === 0 && <div className="ui-empty-state text-xs">回收站是空的</div>}

        <div className="max-h-72 space-y-2 overflow-auto">
          {entries.map((entry) => (
            <div key={entry.id} className="rounded-[var(--radius-md)] border border-[var(--color-border)] p-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-mono text-[10px] text-[var(--color-text-secondary)]">#{entry.imageId}</span>
                <span className="ui-badge text-[10px]">{entry.scope === 'gallery' ? '整图回收' : '单作品解除'}</span>
                <span className="text-[10px] text-[var(--color-text-secondary)]">{entry.removed} 处引用</span>
                {entry.restoredAt && <span className="ui-badge text-[10px]">已还原</span>}
                <span className="ml-auto text-[10px] text-[var(--color-text-secondary)]">{entry.createdAt.slice(0, 19).replace('T', ' ')}</span>
              </div>
              {entry.reason && <div className="mt-1 text-[10px] text-[var(--color-text-secondary)]">{entry.reason}</div>}
              <div className="mt-2 flex justify-end gap-2">
                <Button size="sm" variant="ghost" icon={RotateCcw} onClick={() => void restore(entry)} disabled={busy !== null || Boolean(entry.restoredAt)}>
                  {busy === entry.id ? '处理中' : '还原'}
                </Button>
                <Button size="sm" variant="ghost" icon={Trash2} onClick={() => void purge(entry)} disabled={busy !== null || Boolean(entry.restoredAt)}>
                  永久删除
                </Button>
              </div>
            </div>
          ))}
        </div>

        {message && <div className="ui-inline-note ui-inline-note-success text-[11px]" role="status">{message}</div>}
        {error && (
          <div className="ui-inline-note ui-inline-note-danger text-[11px]" role="alert">
            <AlertTriangle size={14} aria-hidden="true" /><span className="min-w-0 flex-1 break-all">{error}</span>
          </div>
        )}

        <div className="flex justify-end">
          <Button size="sm" variant="ghost" onClick={onClose}>关闭</Button>
        </div>
      </div>
    </Modal>
  )
}
