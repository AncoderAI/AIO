export type RemoteMode = 'loopback' | 'ssh' | 'lan'

export interface RemoteBot {
  id: string
  title: string
}

export interface RemoteMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface RemoteDevice {
  id: string
  name: string
  expiresAt: number
  canSend: boolean
}

export interface RemoteStatus {
  running: boolean
  cwd: string
  mode: RemoteMode
  url: string
  devices: RemoteDevice[]
  pairing?: { code: string; expiresAt: number; canSend: boolean }
}

export interface RemoteStart {
  cwd: string
  mode: RemoteMode
  port: number
  host?: string
  certPath?: string
  keyPath?: string
}
