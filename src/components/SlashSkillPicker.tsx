import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import type { SkillRecord } from '@/types/api'
import './SlashSkillPicker.css'

interface Match { start: number; end: number; query: string }

function slashAtCaret(value: string, caret: number): Match | null {
  const before = value.slice(0, caret)
  const match = /(?:^|\s)\/([^\s/]*)$/u.exec(before)
  if (!match) return null
  let end = caret
  while (end < value.length && !/[\s/]/u.test(value[end])) end += 1
  return { start: caret - match[1].length - 1, end, query: match[1] }
}

export function useSlashSkillPicker({ value, skills, onEnableSkill, inputRef, onInsert }: {
  value: string
  skills?: SkillRecord[]
  onEnableSkill?(path: string): Promise<string | undefined>
  inputRef: RefObject<HTMLTextAreaElement | null>
  onInsert(value: string, skill: SkillRecord): void
}) {
  const [match, setMatch] = useState<Match | null>(null)
  const [selected, setSelected] = useState(-1)
  const [dismissed, setDismissed] = useState(false)
  const valid = match && value.slice(match.start, match.start + match.query.length + 1) === `/${match.query}` ? match : null
  const candidates = useMemo(() => (skills ?? []).filter((skill) =>
    skill.kind === 'skill' && (skill.enabled || onEnableSkill) && Boolean(skill.path) && skill.name.trim(),
  ), [skills, onEnableSkill])
  const filtered = valid && !dismissed
    ? candidates.filter((skill) => `${skill.name} ${skill.description} ${skill.path}`.toLocaleLowerCase().includes(valid.query.toLocaleLowerCase()))
    : []

  const update = (draft: string, caret: number, composing = false) => {
    setSelected(-1)
    if (draft !== value) setDismissed(false)
    setMatch(composing ? null : slashAtCaret(draft, caret))
  }

  const pending = useRef(false)
  const choose = async (skill: SkillRecord) => {
    if (!valid || !skill?.path || pending.current) return
    if (!skill.enabled) {
      const input = inputRef.current
      pending.current = true
      try {
        const path = await onEnableSkill?.(skill.path)
        if (!path || !input || input !== inputRef.current || input.value !== value) return
        skill = { ...skill, path, enabled: true, source: 'AIO' }
      } finally {
        pending.current = false
      }
    }
    const before = value.slice(0, valid.start)
    const after = value.slice(valid.end)
    const caret = before.length
    onInsert(before + after, skill)
    setMatch(null)
    setSelected(-1)
    requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.setSelectionRange(caret, caret)
    })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || !filtered.length || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false
    if (event.key === 'Escape') {
      event.preventDefault()
      setDismissed(true)
      setMatch(null)
      return true
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setSelected((current) => event.key === 'ArrowDown'
        ? (current + 1) % filtered.length
        : (current < 0 ? filtered.length - 1 : (current - 1 + filtered.length) % filtered.length))
      return true
    }
    if (event.key === 'Tab' || (event.key === 'Enter' && selected >= 0)) {
      event.preventDefault()
      choose(filtered[selected < 0 ? 0 : selected])
      return true
    }
    return false
  }

  return { update, onKeyDown, choose, filtered, selected, open: filtered.length > 0 }
}

export function withSelectedSkills(draft: string, skills: readonly SkillRecord[], locale: string): string {
  const instructions = skills.filter((skill) => skill.path).map((skill) => locale === 'zh-CN'
    ? `请读取并执行 "${skill.path!.replaceAll('"', '\\"')}" 中的技能说明。`
    : `Read and execute the skill instructions in "${skill.path!.replaceAll('"', '\\"')}".`)
  return [draft.trim(), ...instructions].filter(Boolean).join('\n\n')
}

export function SelectedSkillChips({ skills, locale, onRemove }: {
  skills: readonly SkillRecord[]; locale: string; onRemove(index: number): void
}) {
  if (!skills.length) return null
  return <fieldset className="slash-skill-chips" aria-label={locale === 'zh-CN' ? '已选技能' : 'Selected skills'}>
    {skills.map((skill, index) => <span className="slash-skill-chip" key={`${skill.id}:${skill.path}`} title={skill.path}>
      {skill.name}<button type="button" aria-label={locale === 'zh-CN' ? `移除 ${skill.name}` : `Remove ${skill.name}`}
        onClick={() => onRemove(index)}>×</button>
    </span>)}
  </fieldset>
}

export function SlashSkillPicker({ skills, selected, locale, onChoose }: {
  skills: SkillRecord[]
  selected: number
  locale: string
  onChoose(skill: SkillRecord): void
}) {
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (selected >= 0) listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[selected]?.scrollIntoView?.({ block: 'nearest' })
  }, [selected])
  return <div ref={listRef} className="slash-skill-picker" role="listbox" aria-label={locale === 'zh-CN' ? '选择技能' : 'Choose a skill'}>
    {skills.map((skill, index) => <button key={`${skill.id}:${skill.path}`} type="button" role="option"
      aria-selected={index === selected} className="slash-skill-picker__option"
      onMouseDown={(event) => event.preventDefault()} onClick={() => onChoose(skill)}>
      <strong>/{skill.name}{!skill.enabled && (locale === 'zh-CN' ? ' · 启用并使用' : ' · Enable and use')}</strong><span>{skill.description}</span><small title={skill.path}>{skill.path}</small>
    </button>)}
  </div>
}
