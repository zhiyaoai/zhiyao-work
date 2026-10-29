import { useState } from 'react'
import { Eye, Code, Columns2 } from 'lucide-react'
import { CodeEditor } from './CodeEditor'
import { MarkdownPreview } from './MarkdownPreview'

interface Props {
  path: string
  value: string
  onChange: (v: string) => void
}

type ViewMode = 'edit' | 'preview' | 'split'

export function MarkdownEditor({ path, value, onChange }: Props) {
  const [mode, setMode] = useState<ViewMode>('split')

  const modeBtn = (m: ViewMode, icon: React.ReactNode, label: string) => (
    <button
      onClick={() => setMode(m)}
      className={`btn-ghost h-7 px-2 text-xs flex items-center gap-1 ${
        mode === m ? 'text-zy-accent bg-zy-accent/10' : ''
      }`}
      title={label}
    >
      {icon}
      {label}
    </button>
  )

  const showEdit = mode === 'edit' || mode === 'split'
  const showPreview = mode === 'preview' || mode === 'split'

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="flex items-center gap-1 px-2 py-1 border-b border-zy-border-soft bg-zy-bg-soft shrink-0">
        {modeBtn('edit', <Code className="w-3.5 h-3.5" />, '编辑')}
        {modeBtn('preview', <Eye className="w-3.5 h-3.5" />, '预览')}
        {modeBtn('split', <Columns2 className="w-3.5 h-3.5" />, '分栏')}
      </div>
      <div className="flex-1 min-h-0 flex">
        {showEdit && (
          <div className={`min-h-0 ${mode === 'split' ? 'flex-1 min-w-0 border-r border-zy-border-soft' : 'flex-1 min-w-0'}`}>
            <CodeEditor path={path} value={value} onChange={onChange} />
          </div>
        )}
        {showPreview && (
          <div className="flex-1 min-w-0 min-h-0 flex flex-col">
            <MarkdownPreview content={value} />
          </div>
        )}
      </div>
    </div>
  )
}
