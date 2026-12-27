import { ChevronRight, Monitor, Terminal } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import type { PrimeWorkApi } from '@/types/api'
import { AcpPanel } from './AcpPanel'
import { RemotePanel } from './RemotePanel'
import './ProjectTools.css'

interface Props {
  api: NonNullable<PrimeWorkApi['projectTools']>
  projectId: string
  cwd: string
}

export function ProjectTools({ api, projectId, cwd }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [tool, setTool] = useState<'acp' | 'remote' | null>(null)
  const request = useCallback((action: string, payload: unknown) => {
    if (!tool) return Promise.reject(new Error('请选择项目工具'))
    return api.request(projectId, cwd, tool, action, payload)
  }, [api, projectId, cwd, tool])
  function open(next: 'acp' | 'remote') {
    setTool(next)
    dialog.current?.showModal()
  }
  return (
    <div className="project-tools">
      <button type="button" onClick={() => open('acp')}><Terminal size={16} />ACP Agent<ChevronRight size={14} /></button>
      <button type="button" onClick={() => open('remote')}><Monitor size={16} />远程工作台<ChevronRight size={14} /></button>
      <dialog ref={dialog} aria-label={tool === 'acp' ? 'ACP Agent' : '远程工作台'} onClose={() => setTool(null)}>
        <header>
          <strong title={cwd}>{cwd}</strong>
          <button type="button" onClick={() => dialog.current?.close()}>关闭面板</button>
        </header>
        {tool === 'acp' && <AcpPanel cwd={cwd} request={request} />}
        {tool === 'remote' && <RemotePanel cwd={cwd} request={request} />}
      </dialog>
    </div>
  )
}
