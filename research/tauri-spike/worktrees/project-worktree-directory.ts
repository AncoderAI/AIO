import { lstat, mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'

export async function projectWorktreeDirectory(repositoryPath: string): Promise<string> {
  const repository = await realpath(repositoryPath)
  const parent = dirname(repository)
  if (parent === repository) throw new Error('A repository at the volume root has no sibling worktree directory')
  const directory = join(parent, `${basename(repository)}.worktrees`)
  await mkdir(directory, { recursive: true })
  const [destination, source] = await Promise.all([lstat(directory), lstat(repository)])
  if (!destination.isDirectory() || relative(directory, await realpath(directory)) !== '' || destination.dev !== source.dev) {
    throw new Error('The project worktree directory must be a sibling on the same volume')
  }
  return directory
}
