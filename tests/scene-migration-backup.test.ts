import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  IpcGatewayService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import { DEFAULT_SCENE_GRAPH, SCENE_VERSION } from '@superagent/shared'

/**
 * 场景迁移是单向的（`SCENE_VERSION` 6 → 7 不可逆），
 * 因此 `ConfigPatchService.loadScene()` 必须在迁移 / 回退默认之前把磁盘原文留一份备份，
 * 否则用户自定义的布局与 token 会在下一次 `saveScene()` 后永久丢失
 * （docs/18-界面视觉统一与扁平化改造方案.md §7）。
 */

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function makeEnv(sceneRaw?: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-scene-backup-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  await fs.mkdir(userdataDir, { recursive: true })
  if (sceneRaw !== undefined) {
    await fs.writeFile(path.join(userdataDir, 'layout.scene.json'), sceneRaw, 'utf8')
  }

  const ctx = new Context()
  ctx.provide('hostDeps', {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir: path.join(dir, 'shared-runtime'),
  } satisfies HostRuntimeDeps)
  new IpcGatewayService(ctx)
  const cfg = new ConfigPatchService(ctx)
  return { ctx, cfg, userdataDir, scenePath: path.join(userdataDir, 'layout.scene.json') }
}

function listBackups(userdataDir: string) {
  return fs.readdir(userdataDir).then((files) => files.filter((f) => f.endsWith('.bak.json')).sort())
}

describe('场景迁移备份（SCENE_VERSION 单向升级的数据安全网）', () => {
  it('读入 v6 场景时先备份原文，再迁移为扁平预设且保留用户自定义 token 与布局', async () => {
    const legacyScene = {
      version: 6,
      layoutMode: 'grid',
      grid: { columns: 12, rowHeight: 64, gap: 14, topInset: 52, marginX: 20 },
      theme: {
        presetId: 'neumorph-light',
        // 用户手动改过的强调色：迁移必须保留，不能被新预设覆盖
        '--desk-accent': 'rgb(1, 2, 3)',
      },
      wallpaperProps: { style: 'neumorph', showGridLines: false, intensity: 0.7 },
      nodes: [
        {
          id: 'n-legacy',
          pluginId: 'builtin.clock-note',
          x: 20,
          y: 60,
          w: 300,
          h: 200,
          zIndex: 1,
          frameless: false,
          locked: false,
          visible: true,
          props: {},
        },
      ],
    }
    const raw = JSON.stringify(legacyScene, null, 2)
    const { ctx, cfg, userdataDir } = await makeEnv(raw)

    const scene = await cfg.loadScene()

    // 迁移结果：扁平预设 + 新增 token 补齐 + 壁纸样式收敛
    expect(scene.theme.presetId).toBe('flat-light')
    expect(scene.theme['--desk-shadow-1']).toBeTruthy()
    expect(scene.theme['--desk-info']).toBeTruthy()
    expect(scene.wallpaperProps.style).toBe('flat')
    // 用户自定义 token 与布局必须原样保留
    expect(scene.theme['--desk-accent']).toBe('rgb(1, 2, 3)')
    expect(scene.nodes.map((n) => n.id)).toEqual(['n-legacy'])

    // 磁盘原文已备份，且内容与迁移前完全一致
    expect(await listBackups(userdataDir)).toEqual(['layout.scene.v6.bak.json'])
    expect(await fs.readFile(path.join(userdataDir, 'layout.scene.v6.bak.json'), 'utf8')).toBe(raw)

    // 再次加载（哪怕期间已保存过迁移结果）不得覆盖原始备份
    await cfg.saveScene(scene)
    await cfg.loadScene()
    expect(await fs.readFile(path.join(userdataDir, 'layout.scene.v6.bak.json'), 'utf8')).toBe(raw)

    await ctx.fiber.dispose()
  })

  it('已是当前版本的场景不产生备份', async () => {
    const { ctx, cfg, userdataDir } = await makeEnv(JSON.stringify(DEFAULT_SCENE_GRAPH, null, 2))

    const scene = await cfg.loadScene()

    expect(scene.version).toBe(SCENE_VERSION)
    expect(await listBackups(userdataDir)).toEqual([])

    await ctx.fiber.dispose()
  })

  it('场景校验失败时在回退默认之前备份原文', async () => {
    const raw = JSON.stringify({ version: SCENE_VERSION, nodes: 'not-an-array' }, null, 2)
    const { ctx, cfg, userdataDir } = await makeEnv(raw)

    const scene = await cfg.loadScene()

    // 回退到默认场景
    expect(scene.nodes.map((n) => n.id)).toEqual(DEFAULT_SCENE_GRAPH.nodes.map((n) => n.id))
    // 但用户的原始文件必须留底，避免下一次保存时被默认值覆盖
    expect(await listBackups(userdataDir)).toEqual(['layout.scene.invalid.bak.json'])
    expect(await fs.readFile(path.join(userdataDir, 'layout.scene.invalid.bak.json'), 'utf8')).toBe(raw)

    await ctx.fiber.dispose()
  })
})
