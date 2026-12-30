import React from 'react'
import type { ThemeTokens } from '@superagent/shared'

export interface WallpaperProps {
  theme: ThemeTokens
  editMode: boolean
  style?: 'neumorph' | 'aurora' | 'mesh' | 'grid' | 'solid'
  showGridLines?: boolean
  intensity?: number
  /**
   * 极光光斑仅使用 transform 的缓慢漂移效果。
   * 当操作系统请求减少动态效果时会自动禁用。
   */
  motion?: boolean
  /** 桌面被智体主舞台或牌堆窗口遮挡时暂停动画，降为零 GPU 重绘。 */
  paused?: boolean
}

export const WallpaperPlugin: React.FC<WallpaperProps> = ({
  theme,
  editMode,
  style = 'neumorph',
  showGridLines = false,
  intensity = 0.7,
  motion = true,
  paused = false,
}) => {
  const isLight = theme.presetId === 'glass-light' || theme.presetId === 'neumorph-light'
  const isNeumorph = theme.presetId === 'neumorph-light' || theme.presetId === 'neumorph-dark'
  const isNeumorphDark = theme.presetId === 'neumorph-dark'
  const renderNeumorphRelief = style === 'neumorph' || (isNeumorph && style === 'aurora')
  const drift = (variant: 'a' | 'b' | 'c') =>
    motion ? `desk-aurora-blob desk-aurora-blob-${variant}` : ''

  // 深色：macOS 系统色（蓝、靛、紫）；浅色：严格单色，
  // 因此光斑使用白色/灰色——绝不使用强调色（该预设下强调色接近黑色）。
  const blobs = isLight
    ? { a: '#ffffff', b: '#c7c7cc', c: '#aeaeb2' }
    : { a: theme['--desk-accent'], b: '#5e5ce6', c: '#bf5af2' }
  const meshSecondary = isLight ? 'rgba(0, 0, 0, 0.05)' : 'rgba(191, 90, 242, 0.16)'
  const reliefShadow = isNeumorphDark
    ? '18px 18px 36px rgba(10, 12, 17, 0.56), -18px -18px 36px rgba(54, 62, 78, 0.28)'
    : '18px 18px 36px rgba(163, 177, 198, 0.42), -18px -18px 36px rgba(255, 255, 255, 0.72)'
  const reliefInset = isNeumorphDark
    ? 'inset 10px 10px 22px rgba(10, 12, 17, 0.5), inset -10px -10px 22px rgba(54, 62, 78, 0.24)'
    : 'inset 10px 10px 22px rgba(163, 177, 198, 0.36), inset -10px -10px 22px rgba(255, 255, 255, 0.7)'
  const dotColor = isNeumorphDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(120, 136, 160, 0.24)'

  return (
    <div
      className="fixed inset-0 overflow-hidden pointer-events-none select-none"
      style={{
        background: theme['--desk-bg-wallpaper'],
        zIndex: 0,
      }}
    >
      {/* 新拟物柔和几何浮雕：双光源内外凹圆环，保持背景安静克制。 */}
      {renderNeumorphRelief && (
        <>
          <div
            className="absolute -top-28 -left-24 w-[440px] h-[440px] rounded-full"
            style={{
              background: isNeumorphDark ? '#232730' : '#e6ebf2',
              boxShadow: reliefShadow,
              opacity: Math.max(0.45, Math.min(1, intensity)),
            }}
          />
          <div
            className="absolute top-[18%] right-[-70px] w-[360px] h-[360px] rounded-full"
            style={{
              background: isNeumorphDark ? '#232730' : '#e6ebf2',
              boxShadow: `${reliefShadow}, ${reliefInset}`,
              opacity: Math.max(0.4, Math.min(0.95, intensity)),
            }}
          />
          <div
            className="absolute bottom-[-120px] left-[22%] w-[520px] h-[520px] rounded-full"
            style={{
              background: isNeumorphDark ? '#232730' : '#e6ebf2',
              boxShadow: reliefInset,
              opacity: Math.max(0.35, Math.min(0.9, intensity)),
            }}
          />
        </>
      )}

      {/* 极光光斑：使用零滤镜开销的径向渐变层替代超大高斯模糊，遮挡时暂停动画。 */}
      {!renderNeumorphRelief && style === 'aurora' && (
        <>
          <div
            className={`absolute -top-44 -left-36 w-[880px] h-[880px] rounded-full ${drift('a')}`}
            style={{
              background: `radial-gradient(circle, ${blobs.a} 0%, transparent 70%)`,
              opacity: (isLight ? 0.34 : 0.3) * intensity,
              animationPlayState: paused ? 'paused' : 'running',
            }}
          />
          <div
            className={`absolute top-[18%] right-[-14%] w-[780px] h-[780px] rounded-full ${drift('b')}`}
            style={{
              background: `radial-gradient(circle, ${blobs.b} 0%, transparent 70%)`,
              opacity: (isLight ? 0.3 : 0.28) * intensity,
              animationPlayState: paused ? 'paused' : 'running',
            }}
          />
          <div
            className={`absolute bottom-[-24%] left-[24%] w-[860px] h-[620px] rounded-full ${drift('c')}`}
            style={{
              background: `radial-gradient(ellipse at center, ${blobs.c} 0%, transparent 70%)`,
              opacity: (isLight ? 0.26 : 0.24) * intensity,
              animationPlayState: paused ? 'paused' : 'running',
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

      {/* 空间网格：新拟物风格下为轻柔点阵，毛玻璃风格下保持细线网格 */}
      {(showGridLines || editMode) && (
        <div
          className="absolute inset-0"
          style={
            isNeumorph
              ? {
                  opacity: editMode ? 0.72 : 0.38,
                  backgroundImage: `radial-gradient(circle, ${editMode ? theme['--desk-accent'] : dotColor} 1.4px, transparent 1.5px)`,
                  backgroundSize: '36px 36px',
                  transition: 'opacity var(--desk-duration-base) var(--desk-ease-out)',
                }
              : {
                  opacity: editMode ? 0.32 : 0.07,
                  backgroundImage: `linear-gradient(to right, ${editMode ? theme['--desk-border-active'] : theme['--desk-border']} 1px, transparent 1px), linear-gradient(to bottom, ${editMode ? theme['--desk-border-active'] : theme['--desk-border']} 1px, transparent 1px)`,
                  backgroundSize: '48px 48px',
                  transition: 'opacity var(--desk-duration-base) var(--desk-ease-out)',
                }
          }
        />
      )}
    </div>
  )
}
