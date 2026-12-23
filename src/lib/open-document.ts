const documentExtensions = new Set(['md', 'markdown', 'html', 'htm', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'pdf'])

export function canOpenDocument(path: string): boolean {
  const nameStart = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1
  const extensionStart = path.lastIndexOf('.')
  return extensionStart > nameStart && documentExtensions.has(path.slice(extensionStart + 1).toLowerCase())
}
