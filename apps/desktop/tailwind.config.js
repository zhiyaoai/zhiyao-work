/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        // Zhiyao Work 专属主题色板
        // 色值引用 CSS 变量（rgb(var(--x) / <alpha>) 格式），
        // 变量按 body[data-theme] 切换，实现全局主题换色。
        // 命名规范：每个语义色只有一个名字，不设别名
        zy: {
          bg: 'rgb(var(--zy-bg) / <alpha-value>)',
          'bg-soft': 'rgb(var(--zy-bg-soft) / <alpha-value>)',
          'bg-elev': 'rgb(var(--zy-bg-elev) / <alpha-value>)',
          // 悬停块色（demo .block-hover 语义：中性色低透明叠加，双主题各自定义）
          'elev-hover': 'rgb(var(--zy-elev-hover) / <alpha-value>)',
          border: 'rgb(var(--zy-border) / <alpha-value>)',
          'border-soft': 'rgb(var(--zy-border-soft) / <alpha-value>)',
          text: 'rgb(var(--zy-text) / <alpha-value>)',
          'text-soft': 'rgb(var(--zy-text-soft) / <alpha-value>)',
          'text-dim': 'rgb(var(--zy-text-dim) / <alpha-value>)',
          accent: 'rgb(var(--zy-accent) / <alpha-value>)',
          'accent-soft': 'rgb(var(--zy-accent-soft) / <alpha-value>)',
          'accent-2': 'rgb(var(--zy-accent-2) / <alpha-value>)',
          green: 'rgb(var(--zy-green) / <alpha-value>)',
          warning: 'rgb(var(--zy-warning) / <alpha-value>)',
          danger: 'rgb(var(--zy-danger) / <alpha-value>)',
          cyan: 'rgb(var(--zy-cyan) / <alpha-value>)',
          blue: 'rgb(var(--zy-blue) / <alpha-value>)',
          purple: 'rgb(var(--zy-purple) / <alpha-value>)',
        },
      },
      fontFamily: {
        // demo 字体栈：macOS 落 SF Pro + PingFang；Windows 落 Segoe UI + 微软雅黑
        // P5 修复：Segoe UI 提前到 Microsoft YaHei 之前（Win10/11 拉丁字形以 Segoe UI
        // 渲染、中文回退雅黑；旧序雅黑优先会把拉丁数字也画成雅黑字形，观感偏糊）
        sans: ['SF Pro Text', 'PingFang SC', 'system-ui', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'Microsoft YaHei', 'sans-serif'],
        mono: ['JetBrains Mono', 'Consolas', 'Menlo', 'monospace'],
      },
      // 字号阶梯（对标 TraeWork：紧凑信息密度，13/14 为正文基准）
      fontSize: {
        'xs': ['12px', { lineHeight: '16px' }],
        'sm': ['13px', { lineHeight: '18px' }],
        'base': ['14px', { lineHeight: '20px' }],
        'md': ['15px', { lineHeight: '22px' }],
        'lg': ['16px', { lineHeight: '24px' }],
        'xl': ['18px', { lineHeight: '26px' }],
        '2xl': ['20px', { lineHeight: '28px' }],
        'title': ['24px', { lineHeight: '32px', fontWeight: '600' }],
        'hero': ['28px', { lineHeight: '36px', fontWeight: '700' }],
      },
      // 阴影阶梯（对标 TraeWork：克制的层次感，以 border + 微阴影为主，避免重投影）
      boxShadow: {
        'xs': '0 1px 2px 0 rgb(0 0 0 / 0.04)',
        'sm': '0 1px 3px 0 rgb(0 0 0 / 0.06), 0 1px 2px -1px rgb(0 0 0 / 0.04)',
        'md': '0 4px 6px -1px rgb(0 0 0 / 0.08), 0 2px 4px -2px rgb(0 0 0 / 0.04)',
        'lg': '0 10px 15px -3px rgb(0 0 0 / 0.08), 0 4px 6px -4px rgb(0 0 0 / 0.04)',
        'xl': '0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.04)',
        'overlay': '0 8px 24px -4px rgb(0 0 0 / 0.12)',
        'accent': '0 0 0 3px rgb(var(--zy-accent) / 0.15)',
      },
      // 圆角语义命名（tailwind 默认 sm/md/lg/xl/2xl/3xl/full 仍可用）
      borderRadius: {
        'card': '0.5rem',
        'panel': '0.625rem',
        'pill': '9999px',
      },
      transitionTimingFunction: {
        'zy': 'cubic-bezier(0.4, 0, 0.2, 1)',
      },
    },
  },
  plugins: [],
}
