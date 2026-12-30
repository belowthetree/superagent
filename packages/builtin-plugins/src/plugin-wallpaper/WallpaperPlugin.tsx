import React from 'react'
import type { ThemeTokens } from '@superagent/shared'

/**
 * 壁纸样式。
 *
 * 扁平化改造后只保留两种：纯色画布底（`flat`）与略深的下沉底（`solid`）。
 * 新拟物浮雕、彩色极光、网格渐变与点阵图案均已移除——背景应当安静克制，
 * 不与前景挂件争夺注意力。
 */
export type WallpaperStyle = 'flat' | 'solid'

export interface WallpaperProps {
  theme: ThemeTokens
  editMode: boolean
  style?: WallpaperStyle
  showGridLines?: boolean
  /** @deprecated 壁纸不再有动态效果，保留以兼容既有调用方。 */
  intensity?: number
  /** @deprecated 壁纸不再有动态效果，保留以兼容既有调用方。 */
  motion?: boolean
  /** @deprecated 壁纸不再有动态效果，保留以兼容既有调用方。 */
  paused?: boolean
}

export const WallpaperPlugin: React.FC<WallpaperProps> = ({
  theme,
  editMode,
  style = 'flat',
  showGridLines = false,
}) => {
  const background =
    style === 'solid' ? theme['--desk-bg-sunken'] : theme['--desk-bg-wallpaper']

  return (
    <div
      className="fixed inset-0 overflow-hidden pointer-events-none select-none"
      style={{
        background,
        zIndex: 0,
      }}
    >
      {/* 空间网格：仅在编辑态或显式开启时显示，用于对齐挂件。 */}
      {(showGridLines || editMode) && (
        <div
          className="absolute inset-0"
          style={{
            opacity: editMode ? 0.32 : 0.07,
            backgroundImage: `linear-gradient(to right, ${
              editMode ? theme['--desk-border-active'] : theme['--desk-border']
            } 1px, transparent 1px), linear-gradient(to bottom, ${
              editMode ? theme['--desk-border-active'] : theme['--desk-border']
            } 1px, transparent 1px)`,
            backgroundSize: '48px 48px',
            transition: 'opacity var(--desk-duration-base) var(--desk-ease-out)',
          }}
        />
      )}
    </div>
  )
}
