type Notice = string | false | null | undefined

function hasText(text: Notice): text is string {
  return typeof text === 'string' && text.trim().length > 0
}

export function ComposerNotice({ errors = [], hints = [], errorClass, hintClass }: {
  errors?: Notice[]
  hints?: Notice[]
  errorClass: string
  hintClass: string
}) {
  const messages = [...new Set([...errors, ...hints].filter(hasText))]
  if (!messages.length) return null
  const alert = errors.some(hasText)
  return <p className={`composer-notice ${alert ? errorClass : hintClass}`} role={alert ? 'alert' : 'status'} title={messages.join('\n')}>
    {messages.map((text) => text.replace(/\s+/g, ' ').trim()).join(' · ')}
  </p>
}
