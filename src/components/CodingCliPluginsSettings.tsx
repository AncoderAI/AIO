import { Bot, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import type { CodingCliPluginAction, CodingCliPluginStatus, TerminalAgent } from '@/types/api'
import { errorMessage } from '@/lib/errors'
import { useI18n } from '@/lib/i18n'

interface CodingCliPluginsSettingsProps {
  plugins: readonly CodingCliPluginStatus[]
  onChange(id: TerminalAgent, action: CodingCliPluginAction): Promise<void>
  onRefresh?(): Promise<void>
}

export function CodingCliPluginsSettings({ plugins, onChange, onRefresh }: CodingCliPluginsSettingsProps) {
  const { locale } = useI18n()
  const copy = locale === 'zh-CN'
    ? {
      title: '编程智能体插件', description: '安装并启用后，智能体会出现在对话框和终端菜单中。',
      install: '安装', uninstall: '卸载', enable: '启用', disable: '禁用', refresh: '重新检测', refreshing: '检测中…',
      ready: '已就绪', disabled: '已禁用', missing: '未检测到 CLI，请将它加入 PATH 或配置可执行文件路径。',
      incompatible: '插件与当前 AIO 版本不兼容。', available: 'CLI 已检测', notInstalled: '未安装插件',
    }
    : {
      title: 'Coding agent plugins', description: 'Installed and enabled agents appear in the composer and terminal menus.',
      install: 'Install', uninstall: 'Uninstall', enable: 'Enable', disable: 'Disable', refresh: 'Detect again', refreshing: 'Detecting…',
      ready: 'Ready', disabled: 'Disabled', missing: 'CLI was not detected. Add it to PATH or configure its executable path.',
      incompatible: 'Plugin is incompatible with this AIO version.', available: 'CLI detected', notInstalled: 'Plugin not installed',
    }
  const [busy, setBusy] = useState<string>()
  const [failure, setFailure] = useState('')

  const mutate = async (id: TerminalAgent, action: CodingCliPluginAction) => {
    if (busy) return
    setBusy(`${id}:${action}`)
    setFailure('')
    try { await onChange(id, action) }
    catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(undefined) }
  }
  const refresh = async () => {
    if (!onRefresh || busy) return
    setBusy('refresh')
    setFailure('')
    try { await onRefresh() }
    catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(undefined) }
  }

  return <section className="settings-group" aria-labelledby="coding-cli-plugins-heading">
    <div className="settings-group__heading">
      <h2 id="coding-cli-plugins-heading">{copy.title}</h2>
      {onRefresh ? <button type="button" className="button button--compact" disabled={Boolean(busy)} onClick={() => { void refresh() }}>
        <RefreshCw className={busy === 'refresh' ? 'spin' : ''} size={13} /> {busy === 'refresh' ? copy.refreshing : copy.refresh}
      </button> : null}
    </div>
    <p className="settings-group__description">{copy.description}</p>
    {failure ? <p className="settings-error" role="alert">{failure}</p> : null}
    {plugins.map((plugin) => {
      const status = !plugin.installed ? copy.notInstalled
        : !plugin.compatible ? copy.incompatible
          : !plugin.enabled ? copy.disabled
            : !plugin.available ? copy.missing
              : plugin.ready ? copy.ready : copy.available
      return <div className="runtime-card" key={plugin.id}>
        <span className={plugin.ready ? 'is-online' : ''}><Bot size={17} /></span>
        <div><strong>{plugin.name}</strong><small>{status}</small></div>
        <code>v{plugin.version}</code>
        {!plugin.installed
          ? <button type="button" className="button button--compact" disabled={Boolean(busy)} onClick={() => { void mutate(plugin.id, 'install') }}>{copy.install}</button>
          : <>
            <button type="button" className="button button--compact" disabled={Boolean(busy)} onClick={() => { void mutate(plugin.id, plugin.enabled ? 'disable' : 'enable') }}>{plugin.enabled ? copy.disable : copy.enable}</button>
            <button type="button" className="button button--compact" disabled={Boolean(busy)} onClick={() => { void mutate(plugin.id, 'uninstall') }}>{copy.uninstall}</button>
          </>}
      </div>
    })}
  </section>
}
