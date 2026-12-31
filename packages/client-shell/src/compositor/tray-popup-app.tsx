import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AppWindow,
  Battery,
  Bell,
  BellOff,
  Bluetooth,
  EthernetPort,
  Globe,
  RotateCw,
  Shield,
  Usb,
  Volume2,
  VolumeX,
  Wifi,
} from 'lucide-react'
import { useI18n } from '@superagent/builtin-plugins/client/core'
import type {
  AppearanceState,
  SystemTrayActionRequest,
  SystemTrayItem,
  SystemTrayListResult,
  ThemeTokens,
} from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'
import { applyAppearanceToDocument, applyThemeToDocument } from './theme-engine'

export interface TrayPopupStatePayload {
  open: boolean
  items: SystemTrayItem[]
}

export interface TrayPopupViewProps {
  items: SystemTrayItem[]
  loading?: boolean
  onRefresh: () => void
  onInvoke: (item: SystemTrayItem) => void
  onContextMenu: (item: SystemTrayItem, screenX?: number, screenY?: number) => void
}

function renderFallbackAppIcon(name: string): React.ReactNode {
  const lower = name.toLowerCase()
  if (lower.includes('安全中心') || lower.includes('security') || lower.includes('defender')) {
    return <Shield size={13} />
  }
  if (lower.includes('蓝牙') || lower.includes('bluetooth')) {
    return <Bluetooth size={13} />
  }
  if (lower.includes('安全删除硬件') || lower.includes('弹出媒体') || lower.includes('usb')) {
    return <Usb size={13} />
  }
  if (lower.includes('vmess') || lower.includes('vless') || lower.includes('clash') || lower.includes('vpn')) {
    return <Globe size={13} />
  }
  return <AppWindow size={13} />
}

function renderSystemIcon(item: SystemTrayItem): React.ReactNode {
  if (item.systemKind === 'volume') {
    return item.shortLabel === '静音' ? <VolumeX size={13} /> : <Volume2 size={13} />
  }
  if (item.systemKind === 'network') {
    return item.glyph?.includes('\uE839') || /以太网|ethernet/i.test(item.name) ? (
      <EthernetPort size={13} />
    ) : (
      <Wifi size={13} />
    )
  }
  if (item.systemKind === 'notifications') {
    return /请勿打扰|do not disturb/i.test(item.name) ? <BellOff size={13} /> : <Bell size={13} />
  }
  if (item.systemKind === 'battery') {
    return <Battery size={13} />
  }
  return null
}

function toActionRequest(
  item: SystemTrayItem,
  screenX?: number,
  screenY?: number
): SystemTrayActionRequest {
  return {
    source: item.source,
    index: item.index,
    name: item.name,
    ...(item.isSelf ? { isSelf: true } : {}),
    ...(typeof screenX === 'number' ? { screenX } : {}),
    ...(typeof screenY === 'number' ? { screenY } : {}),
  }
}

export const TrayPopupView: React.FC<TrayPopupViewProps> = ({
  items,
  loading = false,
  onRefresh,
  onInvoke,
  onContextMenu,
}) => {
  const { l } = useI18n()

  const pinnedItems = useMemo(
    () => items.filter((item) => item.kind === 'app' && item.source === 'pinned'),
    [items]
  )
  const overflowItems = useMemo(
    () => items.filter((item) => item.kind === 'app' && item.source === 'overflow'),
    [items]
  )
  const systemItems = useMemo(
    () => items.filter((item) => item.kind === 'system'),
    [items]
  )
  const appCount = pinnedItems.length + overflowItems.length

  const renderAppTile = (item: SystemTrayItem) => (
    <button
      key={item.id}
      type="button"
      data-tray-item-id={item.id}
      data-tray-source={item.source}
      data-tray-self={item.isSelf ? 'true' : undefined}
      onClick={() => onInvoke(item)}
      onContextMenu={(e) => {
        e.preventDefault()
        onContextMenu(item, e.screenX, e.screenY)
      }}
      title={item.name || item.shortLabel}
      aria-label={item.name || item.shortLabel}
      className="w-6 h-6 rounded-sm flex items-center justify-center shrink-0 cursor-pointer hover:bg-[var(--desk-bg-hover)] desk-pressable"
      style={{ color: 'var(--desk-text-secondary)' }}
    >
      {item.iconDataUrl ? (
        <img
          src={item.iconDataUrl}
          alt=""
          draggable={false}
          className="w-3.5 h-3.5 object-contain pointer-events-none"
        />
      ) : (
        renderFallbackAppIcon(item.name)
      )}
    </button>
  )

  const renderSystemTile = (item: SystemTrayItem) => {
    const label = item.name || item.shortLabel
    const commonProps = {
      type: 'button' as const,
      'data-tray-item-id': item.id,
      'data-tray-source': 'system',
      'data-tray-system-kind': item.systemKind,
      onClick: () => onInvoke(item),
      onContextMenu: (e: React.MouseEvent<HTMLButtonElement>) => {
        e.preventDefault()
        onContextMenu(item, e.screenX, e.screenY)
      },
      title: label,
      'aria-label': label,
    }

    if (item.systemKind === 'ime-mode' || item.systemKind === 'ime-layout') {
      return (
        <button
          key={item.id}
          {...commonProps}
          className="w-6 h-6 rounded-sm flex items-center justify-center shrink-0 cursor-pointer hover:bg-[var(--desk-bg-hover)] desk-pressable text-[length:var(--desk-fs-xs)] font-medium leading-none"
          style={{ color: 'var(--desk-text-primary)' }}
        >
          <span>{item.shortLabel}</span>
        </button>
      )
    }

    if (
      item.systemKind === 'network' ||
      item.systemKind === 'volume' ||
      item.systemKind === 'battery'
    ) {
      return (
        <button
          key={item.id}
          {...commonProps}
          className="w-6 h-6 rounded-sm flex items-center justify-center shrink-0 cursor-pointer hover:bg-[var(--desk-bg-hover)] desk-pressable"
          style={{ color: 'var(--desk-text-primary)' }}
        >
          {renderSystemIcon(item)}
        </button>
      )
    }

    if (item.systemKind === 'notifications') {
      const hasCount = /^\d+$/.test(item.shortLabel)
      return (
        <button
          key={item.id}
          {...commonProps}
          className={
            hasCount
              ? 'h-6 px-1.5 rounded-sm flex items-center justify-center gap-1 shrink-0 cursor-pointer hover:bg-[var(--desk-bg-hover)] desk-pressable text-[length:var(--desk-fs-xs)] font-medium leading-none tabular-nums'
              : 'w-6 h-6 rounded-sm flex items-center justify-center shrink-0 cursor-pointer hover:bg-[var(--desk-bg-hover)] desk-pressable'
          }
          style={{ color: 'var(--desk-text-primary)' }}
        >
          {renderSystemIcon(item)}
          {hasCount && <span>{item.shortLabel}</span>}
        </button>
      )
    }

    return (
      <button
        key={item.id}
        {...commonProps}
        className="h-6 px-1.5 max-w-[80px] rounded-sm flex items-center justify-center shrink-0 cursor-pointer hover:bg-[var(--desk-bg-hover)] desk-pressable text-[length:var(--desk-fs-xs)]"
        style={{ color: 'var(--desk-text-primary)' }}
      >
        <span className="truncate">{item.shortLabel}</span>
      </button>
    )
  }

  return (
    <div className="w-full h-full p-2 flex items-center justify-center bg-transparent select-none">
      <div
        data-tray-popup-card="true"
        className="desk-popover desk-enter-pop rounded-xl flex items-center px-1.5 py-1 max-w-full overflow-hidden"
        style={{
          background: 'var(--desk-bg-surface-strong)',
          border: '1px solid var(--desk-border)',
          color: 'var(--desk-text-primary)',
        }}
      >
        <div
          data-tray-horizontal-strip="true"
          className="flex flex-nowrap items-center gap-0.5 min-w-0 overflow-x-auto"
        >
          {appCount === 0 && systemItems.length === 0 ? (
            <span
              className="px-2 text-[length:var(--desk-fs-xs)] whitespace-nowrap"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {l('未检测到系统托盘图标', 'No system tray icons detected')}
            </span>
          ) : (
            <>
              {pinnedItems.length > 0 && (
                <div data-tray-section="pinned" className="contents">
                  {pinnedItems.map(renderAppTile)}
                </div>
              )}

              {pinnedItems.length > 0 && overflowItems.length > 0 && (
                <span
                  aria-hidden="true"
                  className="w-px h-3.5 mx-1 shrink-0"
                  style={{ background: 'var(--desk-separator)' }}
                />
              )}

              {overflowItems.length > 0 && (
                <div data-tray-section="overflow" className="contents">
                  {overflowItems.map(renderAppTile)}
                </div>
              )}

              {appCount > 0 && systemItems.length > 0 && (
                <span
                  aria-hidden="true"
                  className="w-px h-3.5 mx-1 shrink-0"
                  style={{ background: 'var(--desk-separator)' }}
                />
              )}

              {systemItems.length > 0 && (
                <div data-tray-section="system" className="contents">
                  {systemItems.map(renderSystemTile)}
                </div>
              )}
            </>
          )}

          <span
            aria-hidden="true"
            className="w-px h-3.5 mx-1 shrink-0"
            style={{ background: 'var(--desk-separator)' }}
          />

          <button
            type="button"
            data-tray-popup-refresh="true"
            onClick={onRefresh}
            disabled={loading}
            className="w-6 h-6 rounded-sm flex items-center justify-center shrink-0 cursor-pointer hover:bg-[var(--desk-bg-hover)] desk-pressable disabled:opacity-50"
            style={{ color: 'var(--desk-text-secondary)' }}
            title={l('刷新托盘图标', 'Refresh tray icons')}
            aria-label={l('刷新托盘图标', 'Refresh tray icons')}
          >
            <RotateCw
              size={12}
              className={loading ? 'animate-spin' : undefined}
            />
          </button>
        </div>
      </div>
    </div>
  )
}

export const TrayPopupApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const [items, setItems] = useState<SystemTrayItem[]>([])
  const [loading, setLoading] = useState(false)

  const refreshItems = useCallback(() => {
    setLoading(true)
    void rpc
      .invoke<SystemTrayListResult>('shell.refreshTrayPopup')
      .catch(() => rpc.invoke<SystemTrayListResult>('os.listTrayItems'))
      .then((res) => {
        if (res && Array.isArray(res.items)) {
          setItems(res.items)
        }
      })
      .catch(() => undefined)
      .finally(() => setLoading(false))
  }, [rpc])

  useEffect(() => {
    void rpc
      .invoke<{ theme?: ThemeTokens }>('scene.load')
      .then((s) => {
        if (s?.theme) applyThemeToDocument(s.theme, { animate: false })
      })
      .catch(() => undefined)
    void rpc
      .invoke<AppearanceState>('shell.getAppearance')
      .then((st) => {
        if (st) applyAppearanceToDocument(st, { scaleRootRem: false })
      })
      .catch(() => undefined)
    void rpc
      .invoke<TrayPopupStatePayload>('shell.getTrayPopupState')
      .then((st) => {
        if (st && Array.isArray(st.items)) setItems(st.items)
      })
      .catch(() => undefined)

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => {
        if (t) applyThemeToDocument(t)
      }),
      rpc.on<AppearanceState>('appearance:changed', (st) => {
        if (st) applyAppearanceToDocument(st, { scaleRootRem: false })
      }),
      rpc.on<TrayPopupStatePayload>('tray-popup:state', (st) => {
        if (st && Array.isArray(st.items)) setItems(st.items)
      }),
      rpc.on('host:rebooted', refreshItems),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, refreshItems])

  return (
    <TrayPopupView
      items={items}
      loading={loading}
      onRefresh={refreshItems}
      onInvoke={(item) => {
        void rpc.invoke('os.invokeTrayItem', toActionRequest(item))
      }}
      onContextMenu={(item, screenX, screenY) => {
        void rpc.invoke('os.openTrayItemContextMenu', toActionRequest(item, screenX, screenY))
      }}
    />
  )
}
