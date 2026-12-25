import React from 'react'
import type { ThemeTokens } from '@superagent/shared'

export interface WallpaperProps {
  theme: ThemeTokens
  editMode: boolean
  style?: 'aurora' | 'mesh' | 'grid' | 'solid'
  showGridLines?: boolean
  intensity?: number
  /**
   * 极光光斑仅使用 transform 的缓慢漂移效果。
   * 壁纸移动时桌面上每个模糊面板都需要重新模糊，在性能较弱的 GPU 上建议关闭。
   * 当操作系统请求减少动态效果时会自动禁用。
   */
  motion?: boolean
}

export const WallpaperPlugin: React.FC<WallpaperProps> = ({
  theme,
  editMode,
  style = 'aurora',
  showGridLines = true,
  intensity = 0.7,
  motion = true,
}) => {
  const isLight = theme.presetId === 'glass-light'
  const drift = (variant: 'a' | 'b' | 'c') =>
    motion ? `desk-aurora-blob desk-aurora-blob-${variant}` : ''

  // 深色：macOS 系统色（蓝、靛、紫）；浅色：严格单色，
  // 因此光斑使用白色/灰色——绝不使用强调色（该预设下强调色接近黑色）。
  const blobs = isLight
    ? { a: '#ffffff', b: '#c7c7cc', c: '#aeaeb2' }
    : { a: theme['--desk-accent'], b: '#5e5ce6', c: '#bf5af2' }
  const meshSecondary = isLight ? 'rgba(0, 0, 0, 0.05)' : 'rgba(191, 90, 242, 0.16)'

  return (
    <div
      className="fixed inset-0 overflow-hidden pointer-events-none select-none"
      style={{
        background: theme['--desk-bg-wallpaper'],
        zIndex: 0,
      }}
    >
      {/* 极光光斑：深色为强调色 + 靛蓝 + 紫色，浅色为白色 + 灰阶。 */}
      {style === 'aurora' && (
        <>
          <div
            className={`absolute -top-32 -left-24 w-[640px] h-[640px] rounded-full blur-[120px] ${drift('a')}`}
            style={{
              background: blobs.a,
              opacity: (isLight ? 0.3 : 0.26) * intensity,
            }}
          />
          <div
            className={`absolute top-[28%] right-[-8%] w-[560px] h-[560px] rounded-full blur-[130px] ${drift('b')}`}
            style={{
              background: blobs.b,
              opacity: (isLight ? 0.26 : 0.24) * intensity,
            }}
          />
          <div
            className={`absolute bottom-[-16%] left-[32%] w-[620px] h-[420px] rounded-full blur-[140px] ${drift('c')}`}
            style={{
              background: blobs.c,
              opacity: (isLight ? 0.22 : 0.2) * intensity,
            }}
          />
        </>
      )}

      {/* 网格渐变强调图案 */}
      {style === 'mesh' && (
        <div
          className="absolute inset-0"
          style={{
            backgroundImage: `radial-gradient(circle at 18% 24%, ${theme['--desk-accent-soft']} 0%, transparent 45%), radial-gradient(circle at 82% 70%, ${meshSecondary} 0%, transparent 50%)`,
          }}
        />
      )}

      {/* 空间网格：平时若隐若现，在编辑态编排挂件时清晰可见 */}
      {(showGridLines || editMode) && (
        <div
          className="absolute inset-0"
          style={{
            opacity: editMode ? 0.32 : 0.07,
            backgroundImage: `linear-gradient(to right, ${editMode ? theme['--desk-border-active'] : theme['--desk-border']} 1px, transparent 1px), linear-gradient(to bottom, ${editMode ? theme['--desk-border-active'] : theme['--desk-border']} 1px, transparent 1px)`,
            backgroundSize: '48px 48px',
            transition: 'opacity var(--desk-duration-base) var(--desk-ease-out)',
          }}
        />
      )}
    </div>
  )
}
