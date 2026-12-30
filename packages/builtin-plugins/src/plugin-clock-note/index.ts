import type { DeskPluginManifest } from '@superagent/shared'

export const CLOCK_NOTE_MANIFEST: DeskPluginManifest = {
  id: 'builtin.clock-note',
  name: '时钟与速记便签',
  version: '1.0.0',
  description: '官方 Tier 1 跨源 iframe 示例挂件：实时时钟 + 持久化快捷便签',
  author: 'superagent',
  tier: 1,
  mountMode: 'canvas-widget',
  defaultRect: { x: 24, y: 68, w: 360, h: 280, minW: 240, minH: 200, frameless: false },
  permissions: ['fs.scoped'],
  builtin: true,
  propsSchema: {
    format24h: { type: 'boolean', default: true, label: '24 小时制' },
    showSeconds: { type: 'boolean', default: true, label: '显示秒数' },
    noteTitle: { type: 'string', default: '桌面速记', label: '便签标题' },
    accentTint: { type: 'color', default: '#38bdf8', label: '主题强调色' },
    fontSize: { type: 'number', default: 14, label: '便签字号', min: 11, max: 20, step: 1 },
  },
}

export const CLOCK_NOTE_SOURCE_TSX = `import React, { useEffect, useRef, useState } from 'react';
import { Clock, StickyNote, Save } from 'lucide-react';

export default function ClockNoteWidget({ props, sdk }: { props: Record<string, any>; sdk: any }) {
  const format24h = props.format24h !== false;
  const showSeconds = props.showSeconds !== false;
  const noteTitle = props.noteTitle || '桌面速记';
  const accent = props.accentTint || 'var(--desk-accent)';
  const fontSize = Number(props.fontSize || 14);

  const [now, setNow] = useState(new Date());
  const [note, setNote] = useState('');
  const [savedTip, setSavedTip] = useState(false);
  const saveTimerRef = useRef<any>(null);
  const tipTimerRef = useRef<any>(null);

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => {
      clearInterval(timer);
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      if (tipTimerRef.current) clearTimeout(tipTimerRef.current);
    };
  }, []);

  useEffect(() => {
    sdk.storage.get('note').then((val: any) => {
      if (typeof val === 'string') setNote(val);
    }).catch(() => {});
  }, []);

  const persistNote = (value: string) => {
    setNote(value);
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      sdk.storage.set('note', value).then(() => {
        setSavedTip(true);
        if (tipTimerRef.current) clearTimeout(tipTimerRef.current);
        tipTimerRef.current = setTimeout(() => setSavedTip(false), 900);
      }).catch(() => {});
    }, 400);
  };

  const hoursRaw = now.getHours();
  const hours = format24h ? hoursRaw : (hoursRaw % 12 || 12);
  const hh = String(hours).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const ampm = format24h ? '' : (hoursRaw >= 12 ? ' PM' : ' AM');
  const dateStr = now.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' });

  return (
    <div style={{
      width: '100%', height: '100%', display: 'flex', flexDirection: 'column',
      padding: 16, gap: 12, color: 'var(--desk-text-primary)',
    }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{
            width: 34, height: 34, borderRadius: 999, display: 'inline-flex',
            alignItems: 'center', justifyContent: 'center',
            background: 'var(--desk-surface-convex, var(--desk-bg-control))',
            boxShadow: 'var(--desk-shadow-sm, none)',
          }}>
            <Clock size={16} style={{ color: accent }} />
          </span>
          <span style={{ fontSize: 32, fontWeight: 700, letterSpacing: '-0.03em', fontVariantNumeric: 'tabular-nums' }}>
            {hh}:{mm}{showSeconds ? ':' + ss : ''}
          </span>
          {ampm && <span style={{ fontSize: 12, color: 'var(--desk-text-secondary)' }}>{ampm}</span>}
        </div>
        <span style={{ fontSize: 11, color: 'var(--desk-text-secondary)' }}>{dateStr}</span>
      </div>

      <div style={{ height: 1, background: 'var(--desk-separator)' }} />

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6, minHeight: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, color: 'var(--desk-text-secondary)' }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 600 }}>
            <StickyNote size={12} style={{ color: accent }} /> {noteTitle}
          </span>
          {savedTip && (
            <span style={{ display: 'flex', alignItems: 'center', gap: 3, color: 'var(--desk-success)' }}>
              <Save size={11} /> 已保存
            </span>
          )}
        </div>
        <textarea
          value={note}
          onChange={(e) => persistNote(e.target.value)}
          placeholder="在此写下速记，内容会通过 sandbox storage 自动持久化..."
          style={{
            flex: 1, resize: 'none', borderRadius: 'var(--desk-radius-sm)', padding: 10,
            border: '1px solid var(--desk-border)',
            background: 'var(--desk-bg-control)',
            boxShadow: 'var(--desk-shadow-inset-sm, none)',
            color: 'var(--desk-text-primary)',
            fontSize, lineHeight: 1.55, outline: 'none',
          }}
        />
      </div>
    </div>
  );
}
`
