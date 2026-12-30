export const page = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AIO · 远程工作台</title><link rel="stylesheet" href="/app.css">
<script defer src="/app.js"></script></head>
<body><main><header><strong>AIO · 远程工作台</strong><span id="project"></span></header>
<form id="pair"><h1>连接项目</h1>
<label>设备名称<input id="name" required maxlength="64" placeholder="例如 我的手机"></label>
<label>一次性配对码<input id="code" required autocomplete="off" spellcheck="false" autocapitalize="none"></label>
<button>配对</button></form>
<section id="chat" hidden><label>项目 Bot<select id="bots"></select></label>
<div id="messages" role="log"></div><form id="compose" hidden>
<textarea aria-label="消息" maxlength="16000" required placeholder="输入消息"></textarea>
<button>发送</button></form><p id="receipt" role="status"></p></section>
<p id="status" role="status"></p></main></body></html>`

export const browserStyle = `
:root {color-scheme:light dark;font:16px/1.55 system-ui,sans-serif}
body {margin:0} main {max-width:44rem;margin:auto;padding:1rem}
header {display:flex;justify-content:space-between;gap:1rem;border-bottom:1px solid #8886;padding-bottom:1rem}
#pair {max-width:24rem;margin:10vh auto} h1 {font-size:1.45rem}
label {display:block;margin:1rem 0}
input,select,textarea,button {font:inherit;border:1px solid #8888;border-radius:.6rem;padding:.65rem}
input,select,textarea {box-sizing:border-box;display:block;width:100%;margin-top:.35rem}
button {background:#185acc;color:white;cursor:pointer;padding-inline:1.5rem}
button:disabled {opacity:.55} #messages {height:48dvh;overflow:auto}
article {white-space:pre-wrap;overflow-wrap:anywhere;background:#8882;padding:.8rem;border-radius:.7rem;margin:0 8% .75rem 0}
article.user {margin:0 0 .75rem 8%;background:#417eff26}
#compose:not([hidden]) {display:flex;gap:.5rem;margin-top:.8rem}
textarea {margin:0;resize:vertical} #status,#receipt {font-size:.9rem;opacity:.85}
`

// Keep the bearer token in this document only. A reload requires fresh pairing.
export const browserScript = `
'use strict'
const el = id => document.getElementById(id)
const bots = el('bots'), log = el('messages'), statusLine = el('status')
const input = document.querySelector('textarea')
let token = '', timer, reader, revision = 0, lastRows = [], lastBots = ''
async function post(path, payload, signal = AbortSignal.timeout(20000)) {
  const headers = {'Content-Type':'application/json'}
  if (token) headers.Authorization = 'Bearer ' + token
  const response = await fetch(path, {method:'POST',headers,body:JSON.stringify(payload),redirect:'error',signal})
  if (signal.aborted) throw Error('Request aborted')
  if (response.status === 401 && token) {
    token = ''
    location.reload()
  }
  if (!response.ok) throw Error(String(response.status))
  return response.json()
}
el('pair').onsubmit = async event => {
  event.preventDefault()
  const button = event.target.querySelector('button')
  button.disabled = true
  try {
    const result = await post('/pair',{name:el('name').value.trim(),code:el('code').value.trim(),confirmOnRead:true})
    token = result.token
    el('code').value = ''
    el('pair').hidden = true
    el('chat').hidden = false
    el('project').textContent = result.project + (result.canSend ? ' · 可发送' : ' · 只读')
    el('compose').hidden = !result.canSend
    refresh()
  } catch {
    statusLine.textContent = '配对失败，请检查网络、设备名和配对码，必要时可在桌面端申请新配对码。'
  } finally { button.disabled = false }
}
// The first /bots read confirms a short-lived pairing even if the phone just locked.
let confirmed = false
function paused() {
  return confirmed && document.visibilityState === 'hidden'
}
function cancelRead() {
  clearTimeout(timer)
  revision++
  reader?.abort()
}
function recover() {
  if (!token || document.visibilityState !== 'visible') return
  cancelRead()
  timer = setTimeout(refresh, 80)
}
window.addEventListener('online', recover)
window.addEventListener('pageshow', recover)
document.addEventListener('visibilitychange', recover)
function renderMessages(rows) {
  const same = (a, b) => a.role === b.role && a.text === b.text
  let keep = 0, drop = 0
  while (keep < rows.length && keep < lastRows.length && same(lastRows[keep], rows[keep])) keep++
  if (keep === rows.length && keep === lastRows.length) return
  // A full history window can slide. Prefer the longest exact suffix over a short repeated prefix.
  if (rows.length === 100 && lastRows.length) {
    for (let start = 1; start < lastRows.length - keep; start++) {
      if (!same(lastRows[start], rows[0])) continue
      if (!lastRows.slice(start).every((row, i) => same(row, rows[i]))) continue
      drop = start
      keep = lastRows.length - start
      break
    }
  }
  const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 60
  const anchor = !follow && drop ? log.children[drop] : null
  const top = anchor?.getBoundingClientRect().top
  while (drop-- > 0) log.firstElementChild.remove()
  while (log.childElementCount > keep) log.lastElementChild.remove()
  log.append(...rows.slice(keep).map(row => {
    const item = document.createElement('article')
    item.className = row.role
    item.textContent = (row.role === 'user' ? '用户' : 'Bot') + ' · ' + row.text
    return item
  }))
  if (follow) log.scrollTop = log.scrollHeight
  else if (anchor) {
    const shift = anchor.getBoundingClientRect().top - top
    if (shift) log.scrollTop += shift
  }
  lastRows = rows
}
async function refresh() {
  cancelRead()
  if (!token || paused()) return
  const current = revision
  const controller = new AbortController()
  reader = controller
  const read = async (path, payload) => {
    const timeout = setTimeout(() => controller.abort(), 20000)
    try {
      return await post(path, payload, controller.signal)
    } finally {
      clearTimeout(timeout)
    }
  }
  try {
    const list = await read('/bots',{})
    if (current !== revision) return
    confirmed = true
    if (paused()) return
    if (JSON.stringify(list) !== lastBots) {
      const selected = bots.value
      bots.replaceChildren(...list.map(bot => new Option(bot.title || bot.id,bot.id)))
      if (list.some(bot => bot.id === selected)) bots.value = selected
      else if (selected) { bots.value = ''; input.value = ''; log.replaceChildren(); lastRows = [] }
      lastBots = JSON.stringify(list)
    }
    el('compose').querySelector('button').disabled = !bots.value || input.disabled
    if (!bots.value) { statusLine.textContent = list.length ? '请选择 Bot' : '项目中暂无 Bot'; return }
    const rows = await read('/messages',{botId:bots.value})
    if (current !== revision) return
    if (paused()) return
    renderMessages(rows)
    statusLine.textContent = rows.length ? '显示最近 100 条以内的消息' : '暂无消息'
  } catch {
    if (current === revision) statusLine.textContent = '读取失败，正在重试…'
  } finally {
    if (token && current === revision && !paused()) timer = setTimeout(refresh,4000)
  }
}
bots.onchange = () => {
  input.value = ''
  el('receipt').textContent = ''
  log.replaceChildren()
  lastRows = []
  refresh()
}
el('compose').onsubmit = async event => {
  event.preventDefault()
  if (input.disabled || !bots.value || !input.value.trim()) return
  input.disabled = bots.disabled = event.target.querySelector('button').disabled = true
  el('receipt').textContent = '正在发送…'
  try {
    await post('/send',{botId:bots.value,text:input.value})
    input.value = ''
    el('receipt').textContent = '已发送'
  } catch {
    el('receipt').textContent = '未确认送达，请核对消息后再试。'
  } finally {
    input.disabled = bots.disabled = false
    refresh()
  }
}
`
