import type { DeskPluginManifest } from '@superagent/shared'

export const EDGE_DRAWER_DEMO_MANIFEST: DeskPluginManifest = {
  id: 'builtin.edge-drawer-demo',
  name: '顶部下拉演示',
  version: '1.0.0',
  description: '官方 Tier 1 顶部贴边下拉演示插件：用于验证 edge-dock 露边、悬停下拉、保活、输入锁定与持久化能力',
  author: 'superagent',
  tier: 1,
  mountMode: 'edge-dock',
  edgeDock: {
    edge: 'top',
    width: 400,
    height: 280,
    peekWidth: 112,
    peekHeight: 10,
    peekLabel: '下拉抽屉',
    order: 0,
    hoverDelayMs: 110,
    hideDelayMs: 280,
    pinnable: true,
  },
  defaultRect: { x: 0, y: 0, w: 400, h: 280, minW: 240, minH: 160, frameless: true },
  permissions: [],
  builtin: true,
}

export const EDGE_DRAWER_DEMO_SOURCE_TSX = `import React, { useEffect, useState } from 'react';
import { Layers, Pin, PinOff, ChevronUp, Trash2, Plus, Check } from 'lucide-react';

export default function EdgeDrawerDemoWidget({ sdk }: { props: Record<string, any>; sdk: any }) {
  const [aliveSeconds, setAliveSeconds] = useState(0);
  const [count, setCount] = useState(0);
  const [draft, setDraft] = useState('');
  const [savedTip, setSavedTip] = useState(false);
  const [pinned, setPinned] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setAliveSeconds((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    sdk.storage.get('draft').then((val: any) => {
      if (typeof val === 'string') setDraft(val);
    }).catch(() => {});
    sdk.storage.get('count').then((val: any) => {
      if (typeof val === 'number' && Number.isFinite(val)) setCount(val);
    }).catch(() => {});
    if (sdk.dock && typeof sdk.dock.getState === 'function') {
      sdk.dock.getState().then((st: any) => {
        if (st && typeof st.pinned === 'boolean') setPinned(st.pinned);
      }).catch(() => {});
    }
    if (sdk.dock && typeof sdk.dock.onStateChange === 'function') {
      return sdk.dock.onStateChange((st: any) => {
        if (st && typeof st.pinned === 'boolean') setPinned(st.pinned);
      });
    }
  }, []);

  const flashSaved = () => {
    setSavedTip(true);
    setTimeout(() => setSavedTip(false), 900);
  };

  const handleDraftChange = (value: string) => {
    setDraft(value);
    sdk.storage.set('draft', value).then(flashSaved).catch(() => {});
  };

  const handleIncrement = () => {
    const next = count + 1;
    setCount(next);
    sdk.storage.set('count', next).then(flashSaved).catch(() => {});
  };

  const handleTogglePin = async () => {
    const next = !pinned;
    if (sdk.dock && typeof sdk.dock.setPinned === 'function') {
      const ok = await sdk.dock.setPinned(next).catch(() => false);
      if (ok) setPinned(next);
    }
  };

  const handleCollapse = () => {
    setPinned(false);
    if (sdk.dock && typeof sdk.dock.collapse === 'function') {
      sdk.dock.collapse(true).catch(() => {});
    }
  };

  const handleClear = () => {
    setDraft('');
    setCount(0);
    Promise.all([
      sdk.storage.remove('draft'),
      sdk.storage.remove('count'),
    ]).then(flashSaved).catch(() => {});
  };

  return (
    <div style={{
      width: '100%', height: '100%', display: 'flex', flexDirection: 'column',
      padding: 14, gap: 12, color: 'var(--desk-text-primary)',
    }}>
      {/* 保活状态条 */}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '8px 10px', borderRadius: 'var(--desk-radius-sm)',
        background: 'var(--desk-bg-control)',
        border: '1px solid var(--desk-border)',
        fontSize: 12,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
          <Layers size={13} style={{ color: 'var(--desk-accent)' }} />
          <span>Tier 1 · edge-dock</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontVariantNumeric: 'tabular-nums', color: 'var(--desk-text-secondary)', fontSize: 11 }}>
          <span>存活 {aliveSeconds}s</span>
          <button
            type="button"
            onClick={handleIncrement}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 4,
              padding: '2px 8px', borderRadius: 6,
              border: '1px solid var(--desk-border)',
              background: 'var(--desk-surface-convex, var(--desk-bg-surface))',
              color: 'var(--desk-text-primary)', cursor: 'pointer', fontSize: 11,
            }}
          >
            <Plus size={11} /> 计数 {count}
          </button>
        </div>
      </div>

      {/* 输入锁定与持久化验证 */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6, minHeight: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, color: 'var(--desk-text-secondary)' }}>
          <span>临时输入（聚焦打字自动锁定不误收 · 点外部收起）</span>
          {savedTip && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, color: 'var(--desk-success)' }}>
              <Check size={11} /> 已保存
            </span>
          )}
        </div>
        <input
          type="text"
          value={draft}
          onChange={(e) => handleDraftChange(e.target.value)}
          placeholder="在这里输入文字，然后把鼠标移出抽屉验证不会误收..."
          style={{
            width: '100%', padding: '9px 10px', borderRadius: 'var(--desk-radius-sm)',
            border: '1px solid var(--desk-border)',
            background: 'var(--desk-bg-control)',
            boxShadow: 'var(--desk-shadow-inset-sm, none)',
            color: 'var(--desk-text-primary)',
            fontSize: 13, outline: 'none',
          }}
        />
        <div style={{ fontSize: 11, lineHeight: 1.5, color: 'var(--desk-text-secondary)' }}>
          收起后再下拉，上方「存活秒数」与「计数」不会重置，输入框内容通过 sdk.storage 自动持久化。
        </div>
      </div>

      {/* 底部自测操作栏 */}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
        paddingTop: 8, borderTop: '1px solid var(--desk-separator)',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            onClick={() => void handleTogglePin()}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 5,
              padding: '5px 10px', borderRadius: 'var(--desk-radius-sm)',
              border: '1px solid var(--desk-border)',
              background: pinned ? 'var(--desk-accent-soft)' : 'var(--desk-bg-control)',
              color: pinned ? 'var(--desk-accent)' : 'var(--desk-text-primary)',
              fontSize: 12, cursor: 'pointer',
            }}
          >
            {pinned ? <PinOff size={12} /> : <Pin size={12} />}
            <span>{pinned ? '取消钉住' : '切换钉住'}</span>
          </button>
          <button
            type="button"
            onClick={handleCollapse}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 5,
              padding: '5px 10px', borderRadius: 'var(--desk-radius-sm)',
              border: '1px solid var(--desk-border)',
              background: 'var(--desk-bg-control)',
              color: 'var(--desk-text-primary)',
              fontSize: 12, cursor: 'pointer',
            }}
          >
            <ChevronUp size={12} />
            <span>主动收起</span>
          </button>
        </div>
        <button
          type="button"
          onClick={handleClear}
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 4,
            padding: '5px 9px', borderRadius: 'var(--desk-radius-sm)',
            border: '1px solid var(--desk-border)',
            background: 'transparent',
            color: 'var(--desk-text-secondary)',
            fontSize: 11, cursor: 'pointer',
          }}
        >
          <Trash2 size={11} />
          <span>清空</span>
        </button>
      </div>
    </div>
  );
}
`
