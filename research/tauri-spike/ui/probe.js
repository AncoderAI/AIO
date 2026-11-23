const result = document.querySelector('#result')

function bind(id, command, args) {
  document.querySelector(id).addEventListener('click', async () => {
    result.textContent = '运行中…'
    try {
      const response = await window.__TAURI__.core.invoke(command, args)
      result.textContent = response ? JSON.stringify(response) : '完成'
    } catch (error) {
      result.textContent = String(error)
    }
  })
}

bind('#sidecar', 'check_sidecar')
bind('#pty', 'check_pty')
bind('#show', 'set_preview', { visible: true })
bind('#hide', 'set_preview', { visible: false })
