import type { DeskPluginManifest } from '@superagent/shared'

export function buildDemoClipVault(): { manifest: DeskPluginManifest; sourceTsx: string } {
  return {
    manifest: {
      id: 'ai.widget.clip-vault',
      name: '剪贴板代码收藏匣',
      version: '1.0.0',
      description: '自动监听剪贴板代码块，一键简易格式化并持久化收藏',
      tier: 1,
      mountMode: 'canvas-widget',
      defaultRect: { x: 24, y: 370, w: 380, h: 300, minW: 260, minH: 200, frameless: false },
      permissions: ['clipboard.read', 'clipboard.write', 'bus.sub'],
      propsSchema: {
        title: { type: 'string', default: '代码收藏匣', label: '挂件标题' },
        maxItems: { type: 'number', default: 20, label: '最大收藏数', min: 5, max: 100, step: 5 },
        autoFormat: { type: 'boolean', default: true, label: '捕获时自动整理缩进' },
        accentColor: { type: 'color', default: '#38bdf8', label: '强调色' },
      },
    },
    sourceTsx: `import React, { useEffect, useState } from 'react';
import { Clipboard, Copy, Check, Star, Trash2, Sparkles, Plus } from 'lucide-react';

interface SnippetItem {
  id: string;
  code: string;
  lang: string;
  starred: boolean;
  ts: number;
}

function formatCode(raw: string): string {
  const lines = raw.replace(/\\r\\n/g, '\\n').split('\\n');
  let indent = 0;
  return lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return '';
    if (/^[}\\])]/.test(trimmed)) indent = Math.max(0, indent - 1);
    const out = '  '.repeat(indent) + trimmed;
    if (/[{\\[\\(]$/.test(trimmed)) indent += 1;
    return out;
  }).join('\\n');
}

function detectLang(text: string): string {
  if (/\\b(interface|type|const|=>|import)\\b/.test(text)) return 'TS';
  if (/\\b(def |import |class )/.test(text)) return 'PY';
  if (/^\\s*[{\\[]/.test(text)) return 'JSON';
  if (/SELECT|FROM|WHERE/i.test(text)) return 'SQL';
  return 'TXT';
}

export default function ClipVaultWidget({ props, sdk }: { props: Record<string, any>; sdk: any }) {
  const title = props.title || '代码收藏匣';
  const maxItems = Number(props.maxItems || 20);
  const autoFormat = props.autoFormat !== false;
  const accent = props.accentColor || 'var(--desk-accent)';

  const [items, setItems] = useState<SnippetItem[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [onlyStarred, setOnlyStarred] = useState(false);

  useEffect(() => {
    sdk.storage.get('snippets').then((saved: any) => {
      if (Array.isArray(saved)) setItems(saved);
    }).catch(() => {});
  }, []);

  const persist = (next: SnippetItem[]) => {
    const trimmed = next.slice(0, maxItems);
    setItems(trimmed);
    sdk.storage.set('snippets', trimmed).catch(() => {});
  };

  const addSnippet = (raw: string) => {
    const text = (raw || '').trim();
    if (!text) return;
    const code = autoFormat ? formatCode(text) : text;
    if (items.some((i) => i.code === code)) return;
    const nextItem: SnippetItem = {
      id: 's-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6),
      code,
      lang: detectLang(code),
      starred: false,
      ts: Date.now(),
    };
    persist([nextItem, ...items]);
  };

  useEffect(() => {
    const unsub = sdk.bus.subscribe('clipboard:changed', (payload: any) => {
      if (payload && typeof payload.text === 'string') {
        addSnippet(payload.text);
      }
    });
    return () => unsub();
  }, [items, autoFormat, maxItems]);

  const handleCapture = async () => {
    try {
      const txt = await sdk.clipboard.readText();
      addSnippet(txt);
    } catch (e: any) {
      addSnippet('// 剪贴板读取需要授权: ' + (e?.message || ''));
    }
  };

  const handleCopy = async (item: SnippetItem) => {
    await sdk.clipboard.writeText(item.code).catch(() => {});
    setCopiedId(item.id);
    setTimeout(() => setCopiedId(null), 1200);
  };

  const shown = onlyStarred ? items.filter((i) => i.starred) : items;

  return (
    <div style={{
      width: '100%', height: '100%', display: 'flex', flexDirection: 'column',
      padding: 14, gap: 10, color: 'var(--desk-text-primary)', fontSize: 12
    }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600, fontSize: 13 }}>
          <Clipboard size={15} style={{ color: accent }} />
          <span>{title}</span>
          <span style={{ fontSize: 10, opacity: 0.6 }}>({items.length})</span>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            onClick={() => setOnlyStarred(!onlyStarred)}
            style={{
              border: '1px solid var(--desk-border)',
              background: onlyStarred ? 'var(--desk-accent-soft)' : 'transparent',
              color: onlyStarred ? accent : 'var(--desk-text-secondary)',
              borderRadius: 8, padding: '4px 8px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4
            }}
          >
            <Star size={12} fill={onlyStarred ? 'currentColor' : 'none'} /> 收藏
          </button>
          <button
            onClick={handleCapture}
            style={{
              border: 'none', background: accent, color: '#08101e', fontWeight: 600,
              borderRadius: 8, padding: '4px 10px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4
            }}
          >
            <Plus size={12} /> 捕获
          </button>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, paddingRight: 2 }}>
        {shown.length === 0 ? (
          <div style={{
            flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
            color: 'var(--desk-text-secondary)', border: '1px dashed var(--desk-border)', borderRadius: 10, padding: 16, gap: 6
          }}>
            <Sparkles size={18} style={{ opacity: 0.7 }} />
            <span>复制代码或点击「捕获」自动格式化收藏</span>
          </div>
        ) : shown.map((item) => (
          <div key={item.id} style={{
            border: '1px solid var(--desk-border)',
            borderRadius: 10,
            background: 'rgba(2, 6, 23, 0.28)',
            padding: 8,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{
                fontSize: 10, fontWeight: 700, padding: '1px 6px', borderRadius: 99,
                background: 'var(--desk-accent-soft)', color: accent
              }}>{item.lang}</span>
              <div style={{ display: 'flex', gap: 4 }}>
                <button title="格式化" onClick={() => persist(items.map((x) => x.id === item.id ? { ...x, code: formatCode(x.code) } : x))}
                  style={{ background: 'transparent', border: 'none', color: 'var(--desk-text-secondary)', cursor: 'pointer', padding: 3 }}>
                  <Sparkles size={12} />
                </button>
                <button title="收藏" onClick={() => persist(items.map((x) => x.id === item.id ? { ...x, starred: !x.starred } : x))}
                  style={{ background: 'transparent', border: 'none', color: item.starred ? '#fbbf24' : 'var(--desk-text-secondary)', cursor: 'pointer', padding: 3 }}>
                  <Star size={12} fill={item.starred ? 'currentColor' : 'none'} />
                </button>
                <button title="复制" onClick={() => handleCopy(item)}
                  style={{ background: 'transparent', border: 'none', color: copiedId === item.id ? '#4ade80' : 'var(--desk-text-secondary)', cursor: 'pointer', padding: 3 }}>
                  {copiedId === item.id ? <Check size={12} /> : <Copy size={12} />}
                </button>
                <button title="删除" onClick={() => persist(items.filter((x) => x.id !== item.id))}
                  style={{ background: 'transparent', border: 'none', color: '#f87171', cursor: 'pointer', padding: 3 }}>
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
            <pre style={{
              margin: 0, fontFamily: 'Consolas, monospace', fontSize: 11, lineHeight: 1.45,
              maxHeight: 90, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all'
            }}>{item.code}</pre>
          </div>
        ))}
      </div>
    </div>
  );
}
`,
  }
}

export function buildDemoPomodoro(): { manifest: DeskPluginManifest; sourceTsx: string } {
  return {
    manifest: {
      id: 'ai.widget.pomodoro',
      name: '番茄专注时钟',
      version: '1.0.0',
      description: '极简桌面番茄钟，支持专注/休息切换与今日完成次数统计',
      tier: 1,
      mountMode: 'canvas-widget',
      defaultRect: { x: 420, y: 370, w: 280, h: 260, minW: 220, minH: 200, frameless: false },
      permissions: [],
      propsSchema: {
        focusMinutes: { type: 'number', default: 25, label: '专注时长(分)', min: 5, max: 60, step: 5 },
        breakMinutes: { type: 'number', default: 5, label: '休息时长(分)', min: 1, max: 30, step: 1 },
        accentColor: { type: 'color', default: '#f43f5e', label: '进度环颜色' },
      },
    },
    sourceTsx: `import React, { useEffect, useState } from 'react';
import { Play, Pause, RotateCcw, Flame } from 'lucide-react';

export default function PomodoroWidget({ props, sdk }: { props: Record<string, any>; sdk: any }) {
  const focusSec = Math.max(60, Number(props.focusMinutes || 25) * 60);
  const breakSec = Math.max(60, Number(props.breakMinutes || 5) * 60);
  const accent = props.accentColor || '#f43f5e';

  const [mode, setMode] = useState<'focus' | 'break'>('focus');
  const [remaining, setRemaining] = useState(focusSec);
  const [running, setRunning] = useState(false);
  const [completed, setCompleted] = useState(0);

  useEffect(() => {
    sdk.storage.get('completed').then((v: any) => {
      if (typeof v === 'number') setCompleted(v);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => {
      setRemaining((prev) => {
        if (prev <= 1) {
          setRunning(false);
          if (mode === 'focus') {
            const nextDone = completed + 1;
            setCompleted(nextDone);
            sdk.storage.set('completed', nextDone).catch(() => {});
            setMode('break');
            return breakSec;
          }
          setMode('focus');
          return focusSec;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [running, mode, completed, focusSec, breakSec]);

  const total = mode === 'focus' ? focusSec : breakSec;
  const pct = Math.min(1, Math.max(0, 1 - remaining / total));
  const mm = String(Math.floor(remaining / 60)).padStart(2, '0');
  const ss = String(remaining % 60).padStart(2, '0');
  const r = 56;
  const c = 2 * Math.PI * r;

  return (
    <div style={{
      width: '100%', height: '100%', display: 'flex', flexDirection: 'column',
      alignItems: 'center', justifyContent: 'center', gap: 12, padding: 14, color: 'var(--desk-text-primary)'
    }}>
      <div style={{ position: 'relative', width: 136, height: 136, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <svg width="136" height="136" style={{ transform: 'rotate(-90deg)' }}>
          <circle cx="68" cy="68" r={r} stroke="var(--desk-border)" strokeWidth="8" fill="none" />
          <circle cx="68" cy="68" r={r} stroke={mode === 'focus' ? accent : '#34d399'} strokeWidth="8" fill="none"
            strokeDasharray={c} strokeDashoffset={c * (1 - pct)} strokeLinecap="round" style={{ transition: 'stroke-dashoffset 0.35s' }} />
        </svg>
        <div style={{ position: 'absolute', textAlign: 'center' }}>
          <div style={{ fontSize: 28, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{mm}:{ss}</div>
          <div style={{ fontSize: 11, color: 'var(--desk-text-secondary)' }}>{mode === 'focus' ? '专注中' : '小憩'}</div>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <button onClick={() => setRunning(!running)} style={{
          border: 'none', borderRadius: 999, padding: '8px 18px', background: accent, color: '#fff',
          cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 12
        }}>
          {running ? <Pause size={14} /> : <Play size={14} />}
          {running ? '暂停' : '开始'}
        </button>
        <button onClick={() => { setRunning(false); setRemaining(mode === 'focus' ? focusSec : breakSec); }} style={{
          border: '1px solid var(--desk-border)', borderRadius: 999, padding: 8,
          background: 'transparent', color: 'var(--desk-text-primary)', cursor: 'pointer'
        }}>
          <RotateCcw size={14} />
        </button>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--desk-text-secondary)' }}>
        <Flame size={13} style={{ color: '#fb923c' }} /> 今日已完成 {completed} 轮番茄
      </div>
    </div>
  );
}
`,
  }
}

export function buildDemoCustomWidget(prompt: string, preferredId?: string): { manifest: DeskPluginManifest; sourceTsx: string } {
  const safeSlug = (prompt.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'card')
  const id = preferredId || `ai.widget.${safeSlug}-${Date.now().toString(36).slice(-4)}`
  const title = prompt.trim().slice(0, 18) || 'AI 定制挂件'
  return {
    manifest: {
      id,
      name: title,
      version: '1.0.0',
      description: prompt,
      tier: 1,
      mountMode: 'canvas-widget',
      defaultRect: { x: 420, y: 370, w: 320, h: 240, minW: 220, minH: 160, frameless: false },
      permissions: [],
      propsSchema: {
        title: { type: 'string', default: title, label: '标题' },
        accentColor: { type: 'color', default: '#38bdf8', label: '主题强调色' },
        compact: { type: 'boolean', default: false, label: '紧凑模式' },
      },
    },
    sourceTsx: `import React, { useEffect, useState } from 'react';
import { Sparkles, Plus, Check, Trash2 } from 'lucide-react';

interface Entry { id: string; text: string; done: boolean; }

export default function CustomAiWidget({ props, sdk }: { props: Record<string, any>; sdk: any }) {
  const accent = props.accentColor || 'var(--desk-accent)';
  const [items, setItems] = useState<Entry[]>([]);
  const [input, setInput] = useState('');

  useEffect(() => {
    sdk.storage.get('items').then((v: any) => {
      if (Array.isArray(v)) setItems(v);
    }).catch(() => {});
  }, []);

  const save = (next: Entry[]) => {
    setItems(next);
    sdk.storage.set('items', next).catch(() => {});
  };

  const add = () => {
    if (!input.trim()) return;
    save([{ id: String(Date.now()), text: input.trim(), done: false }, ...items]);
    setInput('');
  };

  return (
    <div style={{
      width: '100%', height: '100%', display: 'flex', flexDirection: 'column',
      padding: props.compact ? 10 : 14, gap: 10, color: 'var(--desk-text-primary)', fontSize: 12
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600, fontSize: 13 }}>
        <Sparkles size={15} style={{ color: accent }} />
        <span>{props.title || ${JSON.stringify(title)}}</span>
      </div>
      <div style={{ display: 'flex', gap: 6 }}>
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
          placeholder="记录一条内容..."
          style={{
            flex: 1, background: 'rgba(2,6,23,0.3)', border: '1px solid var(--desk-border)',
            borderRadius: 8, padding: '6px 10px', color: 'var(--desk-text-primary)', outline: 'none'
          }}
        />
        <button onClick={add} style={{
          border: 'none', borderRadius: 8, padding: '0 10px', background: accent, color: '#08101e', cursor: 'pointer', fontWeight: 700
        }}>
          <Plus size={14} />
        </button>
      </div>
      <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
        {items.length === 0 ? (
          <div style={{ color: 'var(--desk-text-secondary)', fontSize: 11, opacity: 0.8 }}>
            需求：{${JSON.stringify(prompt)}}
          </div>
        ) : items.map((it) => (
          <div key={it.id} style={{
            display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px',
            borderRadius: 8, background: 'rgba(2,6,23,0.22)', border: '1px solid var(--desk-border)'
          }}>
            <button onClick={() => save(items.map((x) => x.id === it.id ? { ...x, done: !x.done } : x))}
              style={{ background: 'transparent', border: 'none', color: it.done ? '#4ade80' : 'var(--desk-text-secondary)', cursor: 'pointer', padding: 0 }}>
              <Check size={14} />
            </button>
            <span style={{ flex: 1, textDecoration: it.done ? 'line-through' : 'none', opacity: it.done ? 0.55 : 1 }}>{it.text}</span>
            <button onClick={() => save(items.filter((x) => x.id !== it.id))}
              style={{ background: 'transparent', border: 'none', color: '#f87171', cursor: 'pointer', padding: 0 }}>
              <Trash2 size={12} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
`,
  }
}

export function applyDemoModification(
  instruction: string,
  currentSource: string,
  currentManifest: DeskPluginManifest
): { manifest: DeskPluginManifest; sourceTsx: string } {
  const lower = instruction.toLowerCase()
  // US-03 flagship demo: convert layout into a radial circular menu while preserving storage keys!
  if (/环形|圆盘|radial|circle|circular/.test(lower)) {
    const radialTsx = `import React, { useEffect, useState } from 'react';
import { Clock, Copy, Sparkles, Star, Plus, Check, Trash2 } from 'lucide-react';

export default function RadialModifiedWidget({ props, sdk }: { props: Record<string, any>; sdk: any }) {
  const accent = props.accentColor || props.accentTint || 'var(--desk-accent)';
  const [active, setActive] = useState(0);
  const [note, setNote] = useState('');
  const [savedCount, setSavedCount] = useState(0);

  useEffect(() => {
    sdk.storage.get('note').then((v: any) => { if (typeof v === 'string') setNote(v); }).catch(() => {});
    sdk.storage.get('snippets').then((v: any) => { if (Array.isArray(v)) setSavedCount(v.length); }).catch(() => {});
  }, []);

  const actions = [
    { label: '捕获', Icon: Plus, run: async () => {
      try {
        const txt = await sdk.clipboard.readText();
        const prev = (await sdk.storage.get('snippets')) || [];
        const next = [{ id: String(Date.now()), code: txt || '// 剪贴板示例', lang: 'TXT', starred: false, ts: Date.now() }, ...(Array.isArray(prev) ? prev : [])];
        await sdk.storage.set('snippets', next);
        setSavedCount(next.length);
      } catch {}
    }},
    { label: '收藏', Icon: Star, run: () => setActive(1) },
    { label: '复制', Icon: Copy, run: () => sdk.clipboard.writeText(note || 'superagent').catch(() => {}) },
    { label: 'AI', Icon: Sparkles, run: () => setActive(3) },
    { label: '清空', Icon: Trash2, run: () => { setNote(''); sdk.storage.set('note', '').catch(() => {}); } },
    { label: '完成', Icon: Check, run: () => setActive(5) },
  ];

  const radius = 84;

  return (
    <div style={{
      width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center',
      position: 'relative', overflow: 'hidden', color: 'var(--desk-text-primary)'
    }}>
      <div style={{
        width: 210, height: 210, borderRadius: '999px',
        border: '1px solid var(--desk-border-active)',
        background: 'radial-gradient(circle, var(--desk-accent-soft) 0%, transparent 72%)',
        position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center'
      }}>
        <div style={{ textAlign: 'center', maxWidth: 100 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: accent }}>{props.title || props.noteTitle || ${JSON.stringify(currentManifest.name)}}</div>
          <div style={{ fontSize: 10, color: 'var(--desk-text-secondary)', marginTop: 4 }}>
            环形模式 · {savedCount} 条数据已保留
          </div>
          <div style={{ fontSize: 9, opacity: 0.7, marginTop: 2 }}>指令: ${instruction.slice(0, 12)}</div>
        </div>
        {actions.map(({ label, Icon, run }, idx) => {
          const angle = (idx / actions.length) * Math.PI * 2 - Math.PI / 2;
          const x = Math.cos(angle) * radius;
          const y = Math.sin(angle) * radius;
          const isSel = active === idx;
          return (
            <button
              key={label}
              title={label}
              onClick={() => { setActive(idx); void run(); }}
              style={{
                position: 'absolute',
                left: '50%', top: '50%',
                transform: 'translate(-50%, -50%) translate(' + x + 'px, ' + y + 'px)',
                width: 40, height: 40, borderRadius: '999px',
                border: '1px solid ' + (isSel ? accent : 'var(--desk-border)'),
                background: isSel ? accent : 'var(--desk-bg-surface-strong)',
                color: isSel ? '#08101e' : 'var(--desk-text-primary)',
                display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
                cursor: 'pointer', boxShadow: '0 4px 12px rgba(0,0,0,0.35)', fontSize: 9, gap: 1
              }}
            >
              <Icon size={13} />
            </button>
          );
        })}
      </div>
    </div>
  );
}
`
    return {
      manifest: {
        ...currentManifest,
        description: `${currentManifest.description ?? ''} [AI已魔改: ${instruction}]`,
      },
      sourceTsx: radialTsx,
    }
  }

  // Generic safe visual modification preserving state/storage
  const badge = `<div style={{position:'absolute',bottom:6,right:8,fontSize:9,padding:'2px 6px',borderRadius:99,background:'var(--desk-accent-soft)',color:'var(--desk-accent)',pointerEvents:'none'}}>AI 魔改: ${instruction.replace(/["'<>]/g, '').slice(0, 18)}</div>`
  const patched = currentSource.includes('</div>\n  );\n}')
    ? currentSource.replace('</div>\n  );\n}', `  ${badge}\n    </div>\n  );\n}`)
    : currentSource
  return {
    manifest: {
      ...currentManifest,
      version: `${currentManifest.version.split('.').slice(0, 2).join('.')}.${(Number(currentManifest.version.split('.')[2] || 0) + 1)}`,
    },
    sourceTsx: patched,
  }
}

export function pickDemoWidget(prompt: string, preferredId?: string): { manifest: DeskPluginManifest; sourceTsx: string } {
  const lower = prompt.toLowerCase()
  if (/剪贴板|代码|收藏|clipboard|snippet|clip/.test(lower)) {
    const w = buildDemoClipVault()
    if (preferredId) w.manifest.id = preferredId
    return w
  }
  if (/番茄|专注|倒计时|pomodoro|timer/.test(lower)) {
    const w = buildDemoPomodoro()
    if (preferredId) w.manifest.id = preferredId
    return w
  }
  return buildDemoCustomWidget(prompt, preferredId)
}
