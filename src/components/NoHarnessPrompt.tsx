import { Modal } from './ui'

export function NoHarnessPrompt({ onClose, onOpenHarnessSettings }: { onClose(): void; onOpenHarnessSettings(): void }) {
  return (
    <Modal
      title="OMP not detected"
      onClose={onClose}
      footer={<button type="button" className="button button--primary" onClick={onOpenHarnessSettings}>Take me there</button>}
    >
      <p>AncoderWork couldn’t find OMP (oh-my-pi). Install it to get started.</p>
      <p>If you believe this is a mistake, or know where OMP is installed, configure its executable path in Harness settings. You can also refresh detection there after installing it.</p>
    </Modal>
  )
}
