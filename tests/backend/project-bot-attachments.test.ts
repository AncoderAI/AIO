import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { ProjectAttachments, projectFiles, stageProjectFiles } from '../../research/tauri-spike/project-bot/attachments'

it('keeps references local to one project turn and requires an explicit choice', () => {
  const file = { name: 'trace.txt', data: 'YWJj' }
  const turn = new ProjectAttachments([], [file])
  const id = JSON.parse(turn.instructions.slice(turn.instructions.indexOf('[{')))[0].id
  expect(turn.select([id])).toEqual({ projectFiles: [file] })
  expect(turn.select([])).toEqual({})
  expect(() => turn.select()).toThrow(/Explicitly select/)
  expect(() => new ProjectAttachments([], [file]).select([id])).toThrow(/unavailable/)
  expect(new ProjectAttachments().select()).toEqual({})
})

it('rejects local paths, missing bytes, invalid base64 and oversized input', () => {
  for (const file of [{ name: '../secret', data: 'QQ==' }, { name: 'missing' },
    { name: 'bad', data: '!' }, { name: 'large', data: Buffer.alloc(1024 * 1024 + 1).toString('base64') }]) {
    expect(() => projectFiles([file])).toThrow()
  }
})

it('isolates duplicate filenames and removes the staged copies on close', async () => {
  const staged = await stageProjectFiles([{ name: 'a', data: 'AA==' }, { name: 'a', data: '/w==' }])
  const paths = JSON.parse(staged.instructions.slice(staged.instructions.indexOf('[{'))).map((row: { path: string }) => row.path)
  try {
    expect(await readFile(paths[0])).toEqual(Buffer.from([0]))
    expect(await readFile(paths[1])).toEqual(Buffer.from([255]))
  } finally {
    await staged.dispose()
  }
  await expect(readFile(paths[0])).rejects.toMatchObject({ code: 'ENOENT' })
})
