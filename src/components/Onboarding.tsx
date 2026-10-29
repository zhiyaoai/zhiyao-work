import { useState } from 'react'
import { Bot, Check, ArrowRight, ArrowLeft, SkipForward } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { useSettingsStore } from '@/store/useSettingsStore'

export function Onboarding() {
  const completeOnboarding = useSettingsStore((s) => s.completeOnboarding)
  const setOnboardingOpen = useAppStore((s) => s.setOnboardingOpen)

  const [step, setStep] = useState(0)
  const steps = ['欢迎', '完成']

  const finish = () => {
    completeOnboarding()
    setOnboardingOpen(false)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div className="w-full max-w-2xl bg-zy-bg-soft border border-zy-border rounded-xl shadow-2xl flex flex-col max-h-[90vh]">
        {/* 头部 */}
        <div className="flex items-center gap-3 px-6 py-4 border-b border-zy-border-soft">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-zy-accent to-zy-accent-2 flex items-center justify-center">
            <Bot className="w-4 h-4 text-white" />
          </div>
          <div className="flex-1">
            <h2 className="text-base font-semibold">欢迎使用知钥AI</h2>
            <p className="text-xs text-zy-text-soft">AI 原生一体化工作台</p>
          </div>
          <button
            onClick={() => {
              completeOnboarding()
              setOnboardingOpen(false)
            }}
            className="btn-ghost text-xs"
          >
            <SkipForward className="w-3.5 h-3.5" />
            跳过
          </button>
        </div>

        {/* 步骤指示器 */}
        <div className="flex items-center px-6 py-3 gap-2">
          {steps.map((s, i) => (
            <div key={s} className="flex items-center gap-2 flex-1">
              <div
                className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-medium transition-colors ${
                  i < step
                    ? 'bg-zy-green text-white'
                    : i === step
                      ? 'bg-zy-accent text-white'
                      : 'bg-zy-bg-elev text-zy-text-dim'
                }`}
              >
                {i < step ? <Check className="w-3 h-3" /> : i + 1}
              </div>
              <span className={`text-xs ${i === step ? 'text-zy-text' : 'text-zy-text-dim'}`}>{s}</span>
              {i < steps.length - 1 && <div className="flex-1 h-px bg-zy-border-soft" />}
            </div>
          ))}
        </div>

        {/* 内容区 */}
        <div className="flex-1 overflow-auto px-6 py-5">
          {step === 0 && (
            <div className="space-y-4">
              <h3 className="text-lg font-semibold">让 AI 帮你写代码</h3>
              <p className="text-sm text-zy-text-soft leading-relaxed">
                知钥AI是一款 AI 原生一体化工作台。通过自然语言对话，即可完成项目理解、代码编写、Bug 修复与重构。
              </p>
              <div className="grid grid-cols-2 gap-3 pt-2">
                <Bullet text="BYOK：自带 API Key，成本可控" />
                <Bullet text="数据本地：代码与密钥 100% 留在本机" />
                <Bullet text="多模型支持：后台配置，前端自由切换" />
                <Bullet text="多 Provider：OpenAI / Anthropic / DeepSeek 等" />
              </div>
              <div className="text-xs text-zy-warning bg-zy-warning/10 border border-zy-warning/30 rounded-lg p-3 mt-4">
                模型配置由后台管理统一管理，登录后自动同步。也可在设置中配置自定义模型。
              </div>
            </div>
          )}

          {step === 1 && (
            <div className="space-y-4 text-center py-6">
              <div className="w-16 h-16 rounded-full bg-zy-green/20 flex items-center justify-center mx-auto">
                <Check className="w-8 h-8 text-zy-green" />
              </div>
              <h3 className="text-lg font-semibold">配置完成！</h3>
              <p className="text-sm text-zy-text-soft max-w-sm mx-auto">
                你已准备好开始 AI 编程之旅。打开一个项目，在底部对话坞输入你的需求即可。
              </p>
              <div className="text-xs text-zy-text-dim">
                提示：随时可在「设置」中修改模型配置。
              </div>
            </div>
          )}
        </div>

        {/* 底部按钮 */}
        <div className="flex items-center justify-between px-6 py-4 border-t border-zy-border-soft">
          <button
            onClick={() => setStep((s) => Math.max(0, s - 1))}
            disabled={step === 0}
            className="btn-ghost text-xs disabled:opacity-30"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            上一步
          </button>
          {step < steps.length - 1 ? (
            <button
              onClick={() => setStep((s) => s + 1)}
              className="btn-primary text-xs"
            >
              下一步
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          ) : (
            <button onClick={finish} className="btn-primary text-xs">
              <Check className="w-3.5 h-3.5" />
              开始使用
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function Bullet({ text }: { text: string }) {
  return (
    <div className="flex items-start gap-2">
      <Check className="w-3.5 h-3.5 text-zy-green mt-0.5 shrink-0" />
      <span className="text-xs text-zy-text-soft">{text}</span>
    </div>
  )
}
