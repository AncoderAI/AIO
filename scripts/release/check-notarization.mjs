#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { withoutReleaseCredentials } from './lib.mjs'

// A read-only request through the same native TLS/authentication stack used by
// electron-builder. curl succeeding alone does not establish notarytool health.
export function checkNotarization(env = process.env, run = spawnSync) {
  for (const name of ['APPLE_ID', 'APPLE_TEAM_ID', 'APPLE_APP_SPECIFIC_PASSWORD']) {
    if (!env[name]?.trim()) throw new Error(`Apple 公证预检缺少 ${name}`)
  }
  const result = run('xcrun', ['notarytool', 'history', '--apple-id', env.APPLE_ID, '--team-id', env.APPLE_TEAM_ID, '--password', env.APPLE_APP_SPECIFIC_PASSWORD, '--output-format', 'json'], {
    encoding: 'utf8',
    timeout: 45_000,
    killSignal: 'SIGKILL',
    env: withoutReleaseCredentials(env),
    maxBuffer: 4 * 1024 * 1024,
  })
  if (!result.error && result.status === 0) return

  // Never echo raw output or spawn errors: they may contain credential argv.
  const details = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
  if (/NSURLErrorDomain Code=-1202|certificate.*invalid|SSL|TLS/i.test(details)) {
    throw new Error('Apple 公证服务器 TLS 证书校验失败。请检查代理/VPN 路由、系统时间或稍后重试；不要关闭证书校验。')
  }
  if (/\b401\b|\b403\b|Invalid credentials/i.test(details)) {
    throw new Error('Apple 公证认证失败，请检查 Apple ID、团队 ID 和钥匙串中的 App 专用密码。')
  }
  throw new Error('Apple 公证连接预检失败或超时（45 秒），请检查网络和 Xcode 命令行工具后重试。')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    checkNotarization()
    console.log('Apple 公证连接及账号验证通过（只读取历史记录，未上传产物）。')
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
