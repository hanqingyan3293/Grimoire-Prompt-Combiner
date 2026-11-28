// 数据根 IPC：查看位置 / 切换 / 便携开关 / 恢复默认。
//
// 切换一定要「复制 + 写配置 + 重启」，不删源目录：用户确认新位置能用之后再自己删旧的。
import { BrowserWindow, dialog, ipcMain, app } from 'electron'
import { IPC_CHANNELS } from '../../shared/types'
import {
  getDataRootInfo,
  currentBootConfig,
  resetDataRoot,
  switchDataRoot,
  togglePortable,
} from '../services/data-root-migration.service'

export function registerDataRootIPC(): void {
  ipcMain.handle(IPC_CHANNELS.STORAGE_DATA_ROOT_INFO, async () => ({
    ...getDataRootInfo(),
    boot: currentBootConfig(),
    portableAvailable: process.platform === 'win32' || process.platform === 'linux',
  }))

  ipcMain.handle(IPC_CHANNELS.STORAGE_DATA_ROOT_SWITCH, async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const automation = process.env.GRIMOIRE_DATA_ROOT_TARGET
    const picked = automation
      ? { canceled: false, filePaths: [automation] }
      : await (owner
        ? dialog.showOpenDialog(owner, { title: '选择新的数据位置', properties: ['openDirectory', 'createDirectory'] })
        : dialog.showOpenDialog({ title: '选择新的数据位置', properties: ['openDirectory', 'createDirectory'] }))
    if (picked.canceled || !picked.filePaths.length) return null
    return await switchDataRoot(picked.filePaths[0])
  })

  ipcMain.handle(IPC_CHANNELS.STORAGE_DATA_ROOT_RESET, async () => {
    resetDataRoot()
    return { restartRequired: true }
  })

  ipcMain.handle(IPC_CHANNELS.STORAGE_DATA_ROOT_PORTABLE, async (_event, enabled: unknown) => {
    togglePortable(Boolean(enabled))
    return { restartRequired: true }
  })

  // 让渲染层知道"当前进程用的是哪个 exe 目录"，切换后要提示重启
  ipcMain.handle(IPC_CHANNELS.STORAGE_DATA_ROOT_EXE_DIR, async () => require('path').dirname(app.getPath('exe')))
}
