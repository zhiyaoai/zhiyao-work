import { memo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

interface Props {
  content: string
}

const components: Components = {
  h1: ({ children }) => <h1 className="text-2xl font-bold mt-5 mb-3 text-zy-text">{children}</h1>,
  h2: ({ children }) => <h2 className="text-xl font-bold mt-4 mb-2 text-zy-text">{children}</h2>,
  h3: ({ children }) => <h3 className="text-lg font-semibold mt-3 mb-2 text-zy-text">{children}</h3>,
  h4: ({ children }) => <h4 className="text-base font-semibold mt-3 mb-1 text-zy-text">{children}</h4>,
  h5: ({ children }) => <h5 className="text-sm font-semibold mt-2 mb-1 text-zy-text">{children}</h5>,
  h6: ({ children }) => <h6 className="text-xs font-semibold mt-2 mb-1 text-zy-text-dim uppercase">{children}</h6>,
  p: ({ children }) => <p className="my-2 leading-relaxed text-zy-text-soft">{children}</p>,
  a: ({ children, href }) => (
    <a href={href} target="_blank" rel="noreferrer noopener" className="text-zy-accent underline hover:text-zy-accent/80">
      {children}
    </a>
  ),
  ul: ({ children }) => <ul className="list-disc pl-6 my-2 space-y-0.5">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal pl-6 my-2 space-y-0.5">{children}</ol>,
  li: ({ children }) => <li className="text-zy-text-soft">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="border-l-4 border-zy-accent/40 pl-3 my-3 text-zy-text-dim italic">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-4 border-zy-border-soft" />,
  pre: ({ children }) => (
    <pre className="bg-zy-bg border border-zy-border-soft rounded-md p-3 my-3 overflow-x-auto text-xs leading-relaxed">
      {children}
    </pre>
  ),
  code: ({ className, children, ...props }) => {
    const isBlock = typeof className === 'string' && className.includes('language-')
    if (isBlock) {
      return <code className={className} {...props}>{children}</code>
    }
    return (
      <code className="px-1 py-0.5 rounded bg-zy-bg-soft text-zy-accent text-[0.85em]" {...props}>
        {children}
      </code>
    )
  },
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto">
      <table className="border-collapse text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-zy-bg-soft">{children}</thead>,
  th: ({ children }) => (
    <th className="border border-zy-border-soft px-2 py-1 text-left font-medium text-zy-text">{children}</th>
  ),
  td: ({ children }) => <td className="border border-zy-border-soft px-2 py-1 text-zy-text-soft">{children}</td>,
  img: ({ src, alt }) => <img src={src} alt={alt} className="max-w-full my-3 rounded-md border border-zy-border-soft" />,
  strong: ({ children }) => <strong className="font-semibold text-zy-text">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => <del className="line-through text-zy-text-dim">{children}</del>,
}

export const MarkdownPreview = memo(function MarkdownPreview({ content }: Props) {
  return (
    <div className="flex-1 min-h-0 overflow-auto bg-zy-bg-soft">
      <div className="max-w-3xl mx-auto px-8 py-6 text-sm">
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
          {content}
        </ReactMarkdown>
      </div>
    </div>
  )
})
