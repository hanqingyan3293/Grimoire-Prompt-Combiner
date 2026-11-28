// 数据页的「数据位置」区块：显示当前根、切换、便携开关、恢复默认。
//
// 文案必须说清两件事：改完要重启；切换是复制不是移动，源目录会原样保留。
import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, FolderCog, HardDrive, RefreshCw } from 'lucide-react'
import { Button } from '../ui/Button'
import { formatStorageBytes } from '../../../shared/storage-types'

type DataRootInfo = {
  mode: 'default' | 'portable' | 'custom'
  root: string
  profileDir: string
  bootFile: string
  portableMarker: string
  defaultRoot: string
  boot: { dataRoot?: string } | null
  portableAvailable: boolean
}

const MODE_LABELS: Record<DataRootInfo['mode'], string> = {
  default: '系统默认位置',
  portable: '便携模式（exe 目录）',
  custom: '自定义位置',
}

export function StorageDataRootSection({ onChanged }: { onChanged?: () => void }) {
  const [info, setInfo] = useState<DataRootInfo | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<{ tone: 'success' | 'danger' | 'info'; text: string } | null>(null)

  const load = useCallback(async () => {
    const api = window.api?.storage
    if (!api?.dataRootInfo) return
    try {
      setInfo(await api.dataRootInfo())
    } catch (error) {
      setMessage({ tone: 'danger', text: error instanceof Error ? error.message : '读取数据位置失败' })
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const run = async (kind: 'switch' | 'portable' | 'reset') => {
    const api = window.api?.storage
    if (!api) return
    setBusy(kind)
    try {
      if (kind === 'switch') {
        const result = await api.dataRootSwitch()
        if (!result) { setBusy(null); return }
        setMessage({
          tone: 'success',
          text: `已复制 ${result.copiedFiles} 个文件（${formatStorageBytes(result.copiedBytes)}）到 ${result.root}${result.skipped.length ? `，跳过 ${result.skipped.length} 个` : ''}。重启后生效，原目录仍保留。`,
        })
      } else if (kind === 'portable') {
        const enabled = info?.mode !== 'portable'
        await api.dataRootPortable(enabled)
        setMessage({ tone: 'success', text: enabled ? '已开启便携模式：重启后数据会放在 exe 同目录的 data 下。' : '已关闭便携模式：重启后回到默认/自定义位置。' })
      } else {
        await api.dataRootReset()
        setMessage({ tone: 'success', text: '已取消自定义位置，重启后回到系统默认位置（原目录不会被删除）。' })
      }
      await load()
      onChanged?.()
    } catch (error) {
      setMessage({ tone: 'danger', text: error instanceof Error ? error.message : '操作失败' })
    } finally {
      setBusy(null)
    }
  }

  if (!info) return null

  return (
    <section className="ui-list-card ui-list-card-no-hover space-y-2 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <FolderCog size={16} className="text-[var(--color-accent-text)]" aria-hidden="true" />
        <span className="text-sm font-semibold text-[var(--color-text-primary)]">数据位置</span>
        <span className="ui-badge text-[10px]">{MODE_LABELS[info.mode]}</span>
        <Button size="sm" variant="ghost" icon={RefreshCw} className="ml-auto" onClick={() => void load()} disabled={busy !== null}>刷新</Button>
      </div>

      <div className="space-y-1 text-[11px]">
        <div className="flex min-w-0 items-center gap-2">
          <HardDrive size={12} className="shrink-0 text-[var(--color-text-secondary)]" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-all font-mono text-[10px]" title={info.root}>{info.root}</span>
        </div>
        <div className="text-[10px] text-[var(--color-text-secondary)]">
          缓存与浏览器存储：<span className="break-all font-mono">{info.profileDir}</span>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="ghost" icon={FolderCog} onClick={() => void run('switch')} disabled={busy !== null}>
          {busy === 'switch' ? '复制中' : '切换到其他目录'}
        </Button>
        {info.portableAvailable && (
          <Button size="sm" variant="ghost" onClick={() => void run('portable')} disabled={busy !== null}>
            {info.mode === 'portable' ? '关闭便携模式' : '开启便携模式'}
          </Button>
        )}
        {info.mode === 'custom' && (
          <Button size="sm" variant="ghost" onClick={() => void run('reset')} disabled={busy !== null}>恢复默认位置</Button>
        )}
      </div>

      <p className="text-[10px] leading-4 text-[var(--color-text-secondary)]">
        切换是「复制 + 改配置」，重启后生效，原目录会原样保留；确认新位置可用后可自行删除旧目录。
      </p>

      {message && (
        <div className={`ui-inline-note ui-inline-note-${message.tone === 'success' ? 'success' : message.tone === 'danger' ? 'danger' : 'info'} text-[11px]`} role={message.tone === 'danger' ? 'alert' : 'status'}>
          {message.tone === 'success' ? <CheckCircle2 size={14} aria-hidden="true" /> : <AlertTriangle size={14} aria-hidden="true" />}
          <span className="min-w-0 flex-1 break-all">{message.text}</span>
        </div>
      )}
    </section>
  )
}
