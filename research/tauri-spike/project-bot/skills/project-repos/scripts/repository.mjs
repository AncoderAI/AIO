import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'

try {
  const git = (...args) => execFileSync('git', ['--git-dir=.git', '--work-tree=.', ...args], {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
  const common = realpathSync(git('rev-parse', '--path-format=absolute', '--git-common-dir'))
  const branch = git('symbolic-ref', '--short', 'HEAD')
  console.log(JSON.stringify({ common, branch }))
} catch {
  console.log(JSON.stringify({ error: 'repository_unavailable' }))
  process.exitCode = 1
}
