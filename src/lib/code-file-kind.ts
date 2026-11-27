import type { CodeFileKind } from '../types/api'

const sourceNames = new Set(['dockerfile', 'makefile', 'cmakelists.txt', 'gemfile', 'rakefile'])
const sourceExtensions = /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|cs|css|scss|sass|less|go|html?|java|js|jsx|mjs|cjs|kt|kts|lua|m|mm|php|pl|pm|py|rb|rs|scala|sh|bash|zsh|fish|ps1|sql|swift|ts|tsx|vue|svelte|gradle|dart|r|ex|exs|erl|hrl|hs|sol|proto|graphql|gql)$/

export function codeFileKind(path: string): CodeFileKind | undefined {
  const name = (path.split(/[\\/]/).at(-1) ?? '').toLowerCase()
  if (/\.(?:md|markdown)$/.test(name)) return 'markdown'
  if (name.endsWith('.json')) return 'json'
  if (sourceNames.has(name) || sourceExtensions.test(name)) return 'source'
  return undefined
}
