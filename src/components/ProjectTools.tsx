import { ChevronRight, MessagesSquare, Monitor, Terminal } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { FeishuSettings } from '@/pages/settings/FeishuSettings'
import type { PrimeWorkApi } from '@/types/api'
import { AcpPanel } from './AcpPanel'
import { RemotePanel } from './RemotePanel'
import { ScheduledTasksSection } from './ScheduledTasksSection'
import './ProjectTools.css'

type Tool = 'acp' | 'remote' | 'feishu'

interface Props {
  api: NonNullable<PrimeWorkApi['projectTools']>
  scheduledTasks?: PrimeWorkApi['scheduledTasks']
  projectId: string
  cwd: string
}

export function ProjectTools({ api, scheduledTasks, projectId, cwd }: Props) {
  const { t } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const [tool, setTool] = useState<Tool | null>(null)
  const request = useCallback((action: string, payload: unknown) => {
    if (!tool || tool === 'feishu') return Promise.reject(new Error('请选择项目工具'))
    return api.request(projectId, cwd, tool, action, payload)
  }, [api, projectId, cwd, tool])
  function open(next: Tool) {
    setTool(next)
    dialog.current?.showModal()
  }
  return (
    <div className="project-tools">
      <button type="button" onClick={() => open('acp')}><Terminal size={16} />ACP Agent<ChevronRight size={14} /></button>
      <button type="button" onClick={() => open('remote')}><Monitor size={16} />远程工作台<ChevronRight size={14} /></button>
      {window.prime?.feishu && <button type="button" aria-haspopup="dialog" onClick={() => open('feishu')}><MessagesSquare size={16} />{t('settings.feishu')}<ChevronRight size={14} /></button>}
      <ScheduledTasksSection api={scheduledTasks} />
      <dialog ref={dialog} aria-label={tool === 'feishu' ? t('settings.feishu') : tool === 'acp' ? 'ACP Agent' : '远程工作台'} onClose={() => setTool(null)}>
        <header>
          {tool !== 'feishu' && <strong title={cwd}>{cwd}</strong>}
          <button type="button" onClick={() => dialog.current?.close()}>{t('common.close')}</button>
        </header>
        {tool === 'acp' && <AcpPanel cwd={cwd} request={request} />}
        {tool === 'remote' && <RemotePanel cwd={cwd} request={request} />}
        {tool === 'feishu' && <div className="settings-content"><FeishuSettings /></div>}
      </dialog>
    </div>
  )
}
