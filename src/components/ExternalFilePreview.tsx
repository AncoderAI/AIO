import { useCallback, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { Modal } from './ui'

interface Preview {
  path: string
  text?: string
  failed?: boolean
}

export function useExternalFilePreview(read?: (path: string) => Promise<string>) {
  const [file, setFile] = useState<Preview>()
  const close = useCallback(() => setFile(undefined), [])
  const showPreview = useCallback(async (path: string) => {
    const pending = { path }
    setFile(pending)
    try {
      const text = await read?.(path)
      setFile((current) => current === pending ? { path, text, failed: typeof text !== 'string' } : current)
    } catch {
      setFile((current) => current === pending ? { path, failed: true } : current)
    }
  }, [read])

  return { preview: file ? <ExternalFilePreview file={file} close={close} /> : null, showPreview }
}

function ExternalFilePreview({ file, close }: { file: Preview; close(): void }) {
  const { t } = useI18n()
  return <Modal title={t('transcript.readOnlyPreview')} onClose={close}>
    <div className="prose">
      <p style={{ overflowWrap: 'anywhere' }}>{file.path}</p>
      {file.failed ? <p role="alert">{t('transcript.previewFailed')}</p>
        : file.text === undefined ? <p role="status">{t('common.loading')}</p>
          : <pre tabIndex={0} style={{ maxHeight: '60vh', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{file.text}</pre>}
    </div>
  </Modal>
}
