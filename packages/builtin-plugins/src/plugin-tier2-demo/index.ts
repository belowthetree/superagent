import type { DeskPluginManifest } from '@superagent/shared'

export const TIER2_DEMO_MANIFEST: DeskPluginManifest = {
  id: 'builtin.tier2-monitor',
  name: 'Tier 2 沙箱监控器',
  version: '1.0.0',
  description: '官方 Tier 2 独立进程 (WebContentsView + utilityProcess) 隔离演示挂件，支持死循环熔断测试',
  author: 'superagent',
  tier: 2,
  mountMode: 'canvas-widget',
  defaultRect: { x: 404, y: 68, w: 340, h: 250, minW: 240, minH: 190, frameless: false },
  permissions: ['bus.pub', 'bus.sub'],
  hasHostScript: true,
  builtin: true,
  propsSchema: {
    refreshMs: { type: 'number', default: 1000, label: '心跳采样周期(ms)', min: 250, max: 5000, step: 250 },
    accentColor: { type: 'color', default: '#a78bfa', label: '主题强调色' },
  },
}

export const TIER2_DEMO_HOST_JS = `
let count = 0;
setInterval(() => {
  count += 1;
  emitBus('tier2:heartbeat', { count, ts: Date.now() });
}, 1500);
`

export const TIER2_DEMO_SOURCE_TSX = `import React, { useEffect, useState } from 'react';
import { ShieldCheck, Activity, ZapOff } from 'lucide-react';

export default function Tier2MonitorWidget({ props, sdk }: { props: Record<string, any>; sdk: any }) {
  const accent = props.accentColor || '#a78bfa';
  const refreshMs = Math.max(250, Number(props.refreshMs || 1000));
  const [ticks, setTicks] = useState(0);
  const [workerBeat, setWorkerBeat] = useState<number>(0);

  useEffect(() => {
    const t = setInterval(() => setTicks((v) => v + 1), refreshMs);
    const unsub = sdk.bus.subscribe('tier2:heartbeat', (payload: any) => {
      if (payload && typeof payload.count === 'number') {
        setWorkerBeat(payload.count);
      }
    });
    return () => { clearInterval(t); unsub(); };
  }, [refreshMs]);

  const simulateFreeze = () => {
    // Deliberate infinite loop inside isolated Tier 2 WebContentsView!
    // Host watchdog detects missed pings and circuit-breaks ONLY this plugin.
    // eslint-disable-next-line no-constant-condition
    while (true) {}
  };

  return (
    <div style={{
      width: '100%', height: '100%', display: 'flex', flexDirection: 'column',
      padding: 16, gap: 12, color: 'var(--desk-text-primary)', fontSize: 12,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600, fontSize: 13 }}>
          <ShieldCheck size={16} style={{ color: accent }} />
          <span>Tier 2 进程隔离监控</span>
        </div>
        <span style={{
          fontSize: 10, fontWeight: 700, padding: '3px 8px', borderRadius: 99,
          background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)',
          boxShadow: 'var(--desk-shadow-sm, none)',
        }}>独立进程</span>
      </div>

      <div style={{
        display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8,
      }}>
        <div style={{ border: '1px solid var(--desk-border)', borderRadius: 'var(--desk-radius-sm)', padding: 10, background: 'var(--desk-bg-control)', boxShadow: 'var(--desk-shadow-inset-sm, none)' }}>
          <div style={{ fontSize: 10, color: 'var(--desk-text-secondary)' }}>渲染进程心跳</div>
          <div style={{ fontSize: 22, fontWeight: 700, fontVariantNumeric: 'tabular-nums', marginTop: 2 }}>{ticks}</div>
        </div>
        <div style={{ border: '1px solid var(--desk-border)', borderRadius: 'var(--desk-radius-sm)', padding: 10, background: 'var(--desk-bg-control)', boxShadow: 'var(--desk-shadow-inset-sm, none)' }}>
          <div style={{ fontSize: 10, color: 'var(--desk-text-secondary)' }}>Worker 子进程</div>
          <div style={{ fontSize: 22, fontWeight: 700, fontVariantNumeric: 'tabular-nums', marginTop: 2 }}>{workerBeat}</div>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--desk-text-secondary)', fontSize: 11 }}>
        <Activity size={13} style={{ color: 'var(--desk-success)' }} />
        <span>主画布与当前挂件物理隔离，卡死不拖垮桌面</span>
      </div>

      <button
        onClick={simulateFreeze}
        style={{
          marginTop: 'auto', border: '1px solid transparent',
          background: 'var(--desk-danger-soft)', color: 'var(--desk-danger)',
          boxShadow: 'var(--desk-shadow-sm, none)',
          borderRadius: 'var(--desk-radius-sm)', padding: '8px 12px', cursor: 'pointer',
          display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, fontWeight: 600,
        }}
      >
        <ZapOff size={14} /> 模拟 while(true) 死循环测试熔断
      </button>
    </div>
  );
}
`
