import { ChevronDown, ChevronRight, Folder, FolderOpen, FolderPlus, MoreHorizontal, SquarePen, Trash2 } from 'lucide-react'
import type { CSSProperties } from 'react'
import type { ProjectCategoryNode } from '@/lib/project-categories'
import { useI18n } from '@/lib/i18n'
import { IconButton } from './ui'
import './ProjectCategoryTree.css'

interface ProjectCategoryRowProps {
  category: ProjectCategoryNode
  depth: number
  collapsed: boolean
  menuId: string | null
  onToggle(id: string): void
  onMenu(id: string | null): void
  onCreateChild(id: string): void
  onRename(id: string): void
  onDelete(id: string): void
}

export function ProjectCategoryRow({
  category,
  depth,
  collapsed,
  menuId,
  onToggle,
  onMenu,
  onCreateChild,
  onRename,
  onDelete,
}: ProjectCategoryRowProps) {
  const { t } = useI18n()
  const style = { '--category-depth': depth } as CSSProperties
  return <div className="project-category" style={style}>
    <div className="project-category__row" onContextMenu={(event) => { event.preventDefault(); onMenu(category.id) }}>
      <button type="button" className="project-category__main" aria-expanded={!collapsed} onClick={() => onToggle(category.id)}>
        {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
        {collapsed ? <Folder size={14} /> : <FolderOpen size={14} />}
        <span>{category.name}</span>
      </button>
      <IconButton size="small" className="project-category__more" label={t('sidebar.category.options', { name: category.name })} onClick={() => onMenu(menuId === category.id ? null : category.id)}><MoreHorizontal size={13} /></IconButton>
      {menuId === category.id ? <div className="project-category__menu" role="menu" aria-label={t('sidebar.category.options', { name: category.name })}>
        <button type="button" role="menuitem" onClick={() => onCreateChild(category.id)}><FolderPlus size={12} />{t('sidebar.category.addChild')}</button>
        <button type="button" role="menuitem" onClick={() => onRename(category.id)}><SquarePen size={12} />{t('common.rename')}</button>
        <button type="button" role="menuitem" onClick={() => onDelete(category.id)}><Trash2 size={12} />{t('sidebar.category.delete')}</button>
      </div> : null}
    </div>
  </div>
}
