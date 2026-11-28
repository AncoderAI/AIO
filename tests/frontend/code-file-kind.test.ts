import { describe, expect, it } from 'vitest'

import { codeFileKind } from '../../src/lib/code-file-kind'

describe('repository text file kinds', () => {
  it.each([
    '.gitignore', '.env.example', '.editorconfig', 'LICENSE', 'Dockerfile',
    'CMakeLists.txt', 'Cargo.lock', 'go.mod', 'pnpm-lock.yaml', 'pyproject.toml',
    'pom.xml', 'App.csproj', 'main.s', 'deploy.hcl', 'settings.jsonc', 'events.jsonl',
    'patch.diff', 'data.csv', 'some-new-format.custom',
  ])('offers a text view for %s', (name) => {
    expect(codeFileKind(name)).toBe('source')
  })

  it('preserves Markdown and JSON preview modes', () => {
    expect(codeFileKind('docs/README.MD')).toBe('markdown')
    expect(codeFileKind('C:\\project\\settings.JSON')).toBe('json')
  })

  it.each(['diagram.svg', 'logo.PNG', 'archive.tar.gz', 'font.woff2', 'module.wasm', 'app.exe', 'database.sqlite', 'report.pdf'])(
    'excludes known non-text resource %s',
    (name) => expect(codeFileKind(name)).toBeUndefined(),
  )
})
