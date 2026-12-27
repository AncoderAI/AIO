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
let token = '', timer, revision = 0, lastRows = '', lastBots = ''
async function post(path, payload) {
  const headers = {'Content-Type':'application/json'}
  if (token) headers.Authorization = 'Bearer ' + token
  const response = await fetch(path, {method:'POST',headers,body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.timeout(20000)})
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
    const result = await post('/pair',{name:el('name').value.trim(),code:el('code').value.trim()})
    token = result.token
    el('code').value = ''
    el('pair').hidden = true
    el('chat').hidden = false
    el('project').textContent = result.project + (result.canSend ? ' · 可发送' : ' · 只读')
    el('compose').hidden = !result.canSend
    refresh()
  } catch {
    statusLine.textContent = '配对失败，请检查网络、设备名和配对码。'
  } finally { button.disabled = false }
}
async function refresh() {
  clearTimeout(timer)
  const current = ++revision
  try {
    const list = await post('/bots',{})
    if (current !== revision) return
    if (JSON.stringify(list) !== lastBots) {
      const selected = bots.value
      bots.replaceChildren(...list.map(bot => new Option(bot.title || bot.id,bot.id)))
      if (list.some(bot => bot.id === selected)) bots.value = selected
      else if (selected) { bots.value = ''; input.value = ''; log.replaceChildren(); lastRows = '' }
      lastBots = JSON.stringify(list)
    }
    el('compose').querySelector('button').disabled = !bots.value || input.disabled
    if (!bots.value) { statusLine.textContent = list.length ? '请选择 Bot' : '项目中暂无 Bot'; return }
    const rows = await post('/messages',{botId:bots.value})
    if (current !== revision) return
    if (JSON.stringify(rows) !== lastRows) {
      const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 60
      log.replaceChildren(...rows.map(row => {
        const item = document.createElement('article')
        item.className = row.role
        item.textContent = (row.role === 'user' ? '用户' : 'Bot') + ' · ' + row.text
        return item
      }))
      if (follow) log.scrollTop = log.scrollHeight
      lastRows = JSON.stringify(rows)
    }
    statusLine.textContent = rows.length ? '显示最近 100 条以内的消息' : '暂无消息'
  } catch {
    if (current === revision) statusLine.textContent = '读取失败，正在重试…'
  } finally {
    if (token && current === revision) timer = setTimeout(refresh,4000)
  }
}
bots.onchange = () => {
  input.value = ''
  el('receipt').textContent = ''
  log.replaceChildren()
  lastRows = ''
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
