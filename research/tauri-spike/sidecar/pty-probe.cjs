const { join } = require('node:path')
const { createInterface } = require('node:readline')
const { spawn } = require('node-pty')

const marker = 'ancoder-pty-probe'
const input = createInterface({ input: process.stdin })
input.once('line', (line) => {
  input.close()
  process.stdin.pause()
  try {
    const request = JSON.parse(line)
    if (request.id !== 1 || request.type !== 'handshake') throw new Error('Unexpected request')
    if (!process.env.SystemRoot) throw new Error('Missing SystemRoot')

    const executable = join(process.env.SystemRoot, 'System32', 'cmd.exe')
    const terminal = spawn(executable, ['/d', '/q'], { cwd: process.cwd(), cols: 80, rows: 24 })
    let output = ''
    let timedOut = false
    const deadline = setTimeout(() => {
      timedOut = true
      terminal.kill()
      setTimeout(() => process.exit(1), 1000)
    }, 5000)
    terminal.onData((data) => { output = (output + data).slice(-8192) })
    terminal.onExit(({ exitCode }) => {
      clearTimeout(deadline)
      if (timedOut || exitCode !== 0 || !output.includes(marker)) {
        process.stderr.write('Windows node-pty probe did not reach its expected output and exit\n',
          () => process.exit(1))
        return
      }
      process.stdout.write(JSON.stringify({
        id: request.id, protocol: 1, pty: { implementation: 'node-pty', columns: 100, exitCode },
      }) + '\n', () => process.exit(0))
    })
    terminal.resize(100, 24)
    terminal.write('set "ANCODER_PROBE=ancoder-pty-"\recho %ANCODER_PROBE%probe\rexit\r')
  } catch (error) {
    process.stderr.write(error.message + '\n', () => process.exit(1))
  }
})
