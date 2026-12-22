import { X, Shield, Github, FileText } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import logoUrl from '../../build/logo.png'

export function AboutModal() {
  const open = useAppStore((s) => s.aboutOpen)
  const setOpen = useAppStore((s) => s.setAboutOpen)
  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={() => setOpen(false)}
    >
      <div
        className="w-full max-w-lg bg-zy-bg-soft border border-zy-border rounded-xl shadow-2xl flex flex-col max-h-[90vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3 border-b border-zy-border-soft">
          <h2 className="text-sm font-semibold">关于知钥AI</h2>
          <button onClick={() => setOpen(false)} className="btn-ghost w-7 h-7 p-0">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-auto p-5 space-y-5">
          {/* 品牌区 */}
          <div className="flex items-center gap-4">
            <img src={logoUrl} alt="知钥AI" className="w-12 h-12 rounded-xl object-cover" />
            <div>
              <h3 className="text-lg font-bold">知钥AI</h3>
              <p className="text-xs text-zy-text-soft">轻量级 AI 原生一体化工作台 · v0.1.0 (Web MVP)</p>
            </div>
          </div>

          <p className="text-sm text-zy-text-soft leading-relaxed">
            知钥AI是一款基于 OpenDev + Terax + GrapeRoot 构建的轻量级、终端优先、AI 原生的一体化工作台，
            涵盖办公（Work）、编程（Code）、设计（Design）三大模式，让用户通过对话即可完成从文档生成、
            代码理解到自主编程的全流程。
          </p>

          {/* 构建声明 */}
          <div>
            <h4 className="text-xs font-semibold text-zy-text mb-2">构建声明</h4>
            <div className="space-y-1.5">
              <ComponentRow name="Terax" license="Apache-2.0" note="桌面框架（Fork）" />
              <ComponentRow name="OpenDev" license="MIT" note="AI Agent 引擎" />
              <ComponentRow name="GrapeRoot" license="Apache-2.0 / 闭源核心" note="上下文引擎（用户自备）" />
              <ComponentRow name="CodeMirror 6" license="MIT" note="代码编辑器" />
              <ComponentRow name="xterm.js" license="MIT" note="终端模拟" />
              <ComponentRow name="isomorphic-git" license="MIT" note="Git 实现" />
            </div>
            <p className="text-xs text-zy-text-dim mt-2">
              本产品基于上述开源组件构建，并保留其版权声明。GrapeRoot 核心引擎为闭源专有，不可分发，由用户自行安装。
            </p>
          </div>

          {/* 隐私承诺 */}
          <div>
            <h4 className="text-xs font-semibold text-zy-text mb-2 flex items-center gap-1.5">
              <Shield className="w-3.5 h-3.5 text-zy-green" />
              隐私与数据安全
            </h4>
            <ul className="text-xs text-zy-text-soft space-y-1">
              <li>• 代码永不离开本地（Web 原型仅向用户配置的 LLM Provider 发送 Prompt + 上下文摘要）</li>
              <li>• 无遥测、无数据分析、无账号</li>
              <li>• API Key 存储于本地（完整版将存入 OS 钥匙串）</li>
              <li>• BYOK：用户自带密钥，成本可控</li>
            </ul>
          </div>

          {/* 链接 */}
          <div className="flex items-center gap-2 pt-2 border-t border-zy-border-soft">
            <a
              href="https://github.com/crynta/terax-ai"
              target="_blank"
              rel="noreferrer"
              className="btn-ghost text-xs"
            >
              <Github className="w-3.5 h-3.5" />
              Terax
            </a>
            <a
              href="https://github.com/opendev-to/opendev"
              target="_blank"
              rel="noreferrer"
              className="btn-ghost text-xs"
            >
              <Github className="w-3.5 h-3.5" />
              OpenDev
            </a>
            <a
              href="https://graperoot.dev"
              target="_blank"
              rel="noreferrer"
              className="btn-ghost text-xs"
            >
              <FileText className="w-3.5 h-3.5" />
              GrapeRoot
            </a>
          </div>

          <p className="text-xs text-zy-text-dim text-center">
            © 2026 知钥AI. MIT + Apache-2.0 合规。
          </p>
        </div>
      </div>
    </div>
  )
}

function ComponentRow({ name, license, note }: { name: string; license: string; note: string }) {
  return (
    <div className="flex items-center gap-3 text-xs">
      <span className="w-28 text-zy-text">{name}</span>
      <span className="px-1.5 py-0.5 rounded-md bg-zy-bg-elev text-xs text-zy-cyan">{license}</span>
      <span className="text-zy-text-soft">{note}</span>
    </div>
  )
}
