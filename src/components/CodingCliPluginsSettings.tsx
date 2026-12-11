import { Bot, Download, FolderOpen, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { CodingCliPluginAction, CodingCliPluginStatus, TerminalAgent } from '@/types/api'
import { errorMessage } from '@/lib/errors'
import { useI18n } from '@/lib/i18n'

interface CodingCliPluginsSettingsProps {
  plugins: readonly CodingCliPluginStatus[]
  onChange(id: CodingCliPluginStatus['id'], action: CodingCliPluginAction): Promise<void>
  onRefresh?(): Promise<void>
  onInstallCli?(id: TerminalAgent): Promise<CodingCliPluginStatus | undefined>
  installingCliId?: TerminalAgent
  onSetExecutable?(id: TerminalAgent, path: string | null): Promise<void>
  onChooseExecutable?(): Promise<string | null>
  executableConfiguration?: boolean
}

export function CodingCliPluginsSettings({ plugins, onChange, onRefresh, onInstallCli, installingCliId, onSetExecutable, onChooseExecutable, executableConfiguration = false }: CodingCliPluginsSettingsProps) {
  const { locale } = useI18n()
  const copy = locale === 'zh-CN'
    ? {
      title: '编程智能体插件', description: '安装并启用后，智能体会出现在对话框和终端菜单中。',
      install: '安装', installCli: '一键安装 Agent', installingCli: '正在安装…', installedCli: '安装完成，已重新检测。首次使用时请按 Agent 提示登录。', uninstall: '卸载', enable: '启用', disable: '禁用', refresh: '重新检测', refreshing: '检测中…',
      ready: '已就绪', disabled: '已禁用', missing: '未检测到 CLI，请将它加入 PATH 或配置可执行文件路径。', installUndetected: '安装程序已运行，但 AIO 仍未检测到 CLI。请重新打开 AIO 后点击「重新检测」。',
      incompatible: '插件与当前 AIO 版本不兼容。', available: 'CLI 已检测', notInstalled: '未安装插件',
      executablePath: '可执行文件路径', choose: '选择文件', save: '保存路径', automatic: '恢复自动检测',
      invalidPath: '配置的可执行文件路径无效。', cannotRun: '找到了 CLI，但运行版本检查失败。',
      scriptOnly: '仅检测到启动脚本，请选择原生 claude.exe。', overrideInvalid: '环境变量配置的路径无效，已继续自动检测。',
      source: '来源', cliVersion: 'CLI 版本',
    }
    : {
      title: 'Coding agent plugins', description: 'Installed and enabled agents appear in the composer and terminal menus.',
      install: 'Install', installCli: 'Install agent', installingCli: 'Installing…', installedCli: 'Installation finished and detection was refreshed. Follow the agent’s sign-in prompts on first use.', uninstall: 'Uninstall', enable: 'Enable', disable: 'Disable', refresh: 'Detect again', refreshing: 'Detecting…',
      ready: 'Ready', disabled: 'Disabled', missing: 'CLI was not detected. Add it to PATH or configure its executable path.', installUndetected: 'The installer finished, but AIO still could not detect the CLI. Reopen AIO, then use Detect again.',
      incompatible: 'Plugin is incompatible with this AIO version.', available: 'CLI detected', notInstalled: 'Plugin not installed',
      executablePath: 'Executable path', choose: 'Choose file', save: 'Save path', automatic: 'Use automatic detection',
      invalidPath: 'The configured executable path is invalid.', cannotRun: 'The CLI was found but its version check failed.',
      scriptOnly: 'Only a launcher script was found. Select the native claude.exe.', overrideInvalid: 'The environment override is invalid. Automatic detection continued.',
      source: 'Source', cliVersion: 'CLI version',
    }
  const [busy, setBusy] = useState<string>()
  const [failure, setFailure] = useState('')
  const [success, setSuccess] = useState('')
  const [paths, setPaths] = useState<Record<string, string>>({})
  const controlsBusy = Boolean(busy || installingCliId)
  const sourceLabel = (source: CodingCliPluginStatus['executableSource']): string => {
    const labels = locale === 'zh-CN'
      ? { configured: '手动配置', environment: '环境变量', path: '进程 PATH', 'windows-path': 'Windows PATH', native: '原生安装', winget: 'WinGet', npm: 'npm' }
      : { configured: 'Manual configuration', environment: 'Environment variable', path: 'Process PATH', 'windows-path': 'Windows PATH', native: 'Native installation', winget: 'WinGet', npm: 'npm' }
    return source ? labels[source] : ''
  }

  useEffect(() => {
    setPaths((current) => Object.fromEntries(plugins.map((plugin) => [
      plugin.id,
      current[plugin.id] === undefined ? plugin.executablePath ?? '' : current[plugin.id],
    ])))
  }, [plugins])

  const mutate = async (id: CodingCliPluginStatus['id'], action: CodingCliPluginAction) => {
    if (controlsBusy) return
    setBusy(`${id}:${action}`)
    setFailure('')
    setSuccess('')
    try { await onChange(id, action) }
    catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(undefined) }
  }
  const refresh = async () => {
    if (!onRefresh || controlsBusy) return
    setBusy('refresh')
    setFailure('')
    setSuccess('')
    try { await onRefresh() }
    catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(undefined) }
  }
  const installCli = async (id: TerminalAgent) => {
    if (!onInstallCli || controlsBusy) return
    setBusy(`${id}:install-cli`)
    setFailure('')
    setSuccess('')
    try {
      const installed = await onInstallCli(id)
      if (installed && !installed.available) setFailure(copy.installUndetected)
      else setSuccess(copy.installedCli)
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(undefined) }
  }
  const configureExecutable = async (id: TerminalAgent, path: string | null) => {
    if (!onSetExecutable || controlsBusy) return
    setBusy(`${id}:executable`)
    setFailure('')
    try { await onSetExecutable(id, path) }
    catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(undefined) }
  }
  const chooseExecutable = async (id: TerminalAgent) => {
    if (!onChooseExecutable || controlsBusy) return
    setBusy(`${id}:choose`)
    setFailure('')
    try {
      const path = await onChooseExecutable()
      if (path) {
        setPaths((current) => ({ ...current, [id]: path }))
        await onSetExecutable?.(id, path)
      }
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(undefined) }
  }

  return <section className="settings-group" aria-labelledby="coding-cli-plugins-heading">
    <div className="settings-group__heading">
      <h2 id="coding-cli-plugins-heading">{copy.title}</h2>
      {onRefresh ? <button type="button" className="button button--compact" disabled={controlsBusy} onClick={() => { void refresh() }}>
        <RefreshCw className={busy === 'refresh' ? 'spin' : ''} size={13} /> {busy === 'refresh' ? copy.refreshing : copy.refresh}
      </button> : null}
    </div>
    <p className="settings-group__description">{copy.description}</p>
    {failure ? <p className="settings-error" role="alert">{failure}</p> : null}
    {success ? <p className="settings-status" role="status">{success}</p> : null}
    {plugins.map((plugin) => {
      const issue = plugin.executableIssue === 'invalid-path' ? copy.invalidPath
        : plugin.executableIssue === 'cannot-run' ? copy.cannotRun
          : plugin.executableIssue === 'script-only' ? copy.scriptOnly
            : plugin.executableIssue === 'override-invalid' ? copy.overrideInvalid : undefined
      const status = !plugin.installed ? copy.notInstalled
        : !plugin.compatible ? copy.incompatible
          : !plugin.enabled ? copy.disabled
            : !plugin.available ? issue ?? copy.missing
              : plugin.ready ? copy.ready : copy.available
      const claudeId = plugin.id === 'claude' ? plugin.id : undefined
      const path = paths[plugin.id] ?? ''
      const configured = plugin.executableSource === 'configured' || plugin.executableIssue === 'invalid-path'
      const canInstallCli = Boolean(onInstallCli && plugin.compatible && !plugin.available)
      return <div className={`runtime-card${claudeId && executableConfiguration && onSetExecutable ? ' runtime-card--configurable' : ''}`} key={plugin.id}>
        <span className={plugin.ready ? 'is-online' : ''}><Bot size={17} /></span>
        <div><strong>{plugin.name}</strong><small>{status}</small>
          {plugin.executablePath ? <small title={plugin.executablePath}>{plugin.executablePath}</small> : null}
          {plugin.executableVersion || plugin.executableSource ? <small>{[
            plugin.executableVersion ? `${copy.cliVersion}: ${plugin.executableVersion}` : '',
            plugin.executableSource ? `${copy.source}: ${sourceLabel(plugin.executableSource)}` : '',
          ].filter(Boolean).join(' · ')}</small> : null}
        </div>
        <code>v{plugin.version}</code>
        {canInstallCli ? <button type="button" className="button button--compact button--primary"
          disabled={controlsBusy} onClick={() => { void installCli(plugin.id) }}>
          {installingCliId === plugin.id || busy === `${plugin.id}:install-cli`
            ? <><RefreshCw className="spin" size={13} /> {copy.installingCli}</>
            : <><Download size={13} /> {copy.installCli}</>}
        </button> : null}
        {!plugin.installed && !canInstallCli
          ? <button type="button" className="button button--compact" disabled={controlsBusy} onClick={() => { void mutate(plugin.id, 'install') }}>{copy.install}</button>
          : plugin.installed ? <>
            <button type="button" className="button button--compact" disabled={controlsBusy} onClick={() => { void mutate(plugin.id, plugin.enabled ? 'disable' : 'enable') }}>{plugin.enabled ? copy.disable : copy.enable}</button>
            <button type="button" className="button button--compact" disabled={controlsBusy} onClick={() => { void mutate(plugin.id, 'uninstall') }}>{copy.uninstall}</button>
          </> : null}
        {claudeId && executableConfiguration && onSetExecutable ? <div className="runtime-card__executable">
          <label><span>{copy.executablePath}</span><input value={path} disabled={controlsBusy} onChange={(event) => {
            setPaths((current) => ({ ...current, [plugin.id]: event.target.value }))
          }} onKeyDown={(event) => {
            if (event.key === 'Enter' && path.trim()) { event.preventDefault(); void configureExecutable(claudeId, path.trim()) }
          }} /></label>
          {onChooseExecutable ? <button type="button" className="button button--compact" disabled={controlsBusy} onClick={() => { void chooseExecutable(claudeId) }}>
            <FolderOpen size={13} /> {copy.choose}
          </button> : null}
          <button type="button" className="button button--compact" disabled={controlsBusy || !path.trim()} onClick={() => { void configureExecutable(claudeId, path.trim()) }}>{copy.save}</button>
          <button type="button" className="button button--compact" disabled={controlsBusy || !configured} onClick={() => {
            setPaths((current) => ({ ...current, [plugin.id]: '' }))
            void configureExecutable(claudeId, null)
          }}>{copy.automatic}</button>
        </div> : null}
      </div>
    })}
  </section>
}
