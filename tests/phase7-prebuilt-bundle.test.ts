import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  InspectHostService,
  IpcGatewayService,
  JitCompilerService,
  PluginProtocolService,
  SandboxHostService,
  scanBundleJsSecurity,
  scanHostCjsSecurity,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import { AiCreatorService, LlmRouterService } from '@superagent/builtin-plugins/host'
import {
  buildDeskpV2HashInput,
  canonicalStringify,
  satisfiesSemverRange,
  type BundleImportPromptRequest,
} from '@superagent/shared'
import { executeWorkerCode } from '../packages/host-kernel/src/workers/tier2-worker'
// @ts-expect-error ESM CLI script without .d.ts declaration
import { packDeskpV2 } from '../scripts/superagent-pack.mjs'

const tempDirs: string[] = []

async function makeTempDir(prefix: string) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createHostEnv(opts?: { autoGrantPermissions?: boolean; hostVersion?: string; sdkProtocolVersion?: number }) {
  const dir = await makeTempDir('sa-p7-host-')
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await fsp.mkdir(sharedRuntimeDir, { recursive: true })
  await fsp.writeFile(path.join(sharedRuntimeDir, 'react.js'), 'export default {};', 'utf8')

  const ctx = new Context()
  ctx.provide('hostDeps', {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    autoGrantPermissions: opts?.autoGrantPermissions ?? true,
    hostVersion: opts?.hostVersion ?? '0.1.0',
    sdkProtocolVersion: opts?.sdkProtocolVersion ?? 1,
  } satisfies HostRuntimeDeps)
  const gateway = new IpcGatewayService(ctx)
  new ConfigPatchService(ctx)
  const protocol = new PluginProtocolService(ctx)
  const jitCompiler = new JitCompilerService(ctx)
  const sandboxHost = new SandboxHostService(ctx)
  return { ctx, userdataDir, sharedRuntimeDir, gateway, protocol, jitCompiler, sandboxHost }
}

async function createMultiFileThirdPartyPlugin(opts?: { requires?: Record<string, string>; engines?: { superagent: string; sdkProtocol: number }; externals?: string[]; nativeAddons?: unknown[] }) {
  const pluginDir = await makeTempDir('sa-p7-plugin-')
  await fsp.mkdir(path.join(pluginDir, 'src'), { recursive: true })
  await fsp.mkdir(path.join(pluginDir, 'assets'), { recursive: true })
  await fsp.mkdir(path.join(pluginDir, 'node_modules', 'spark-chart-lib'), { recursive: true })

  // External pure-JS npm library NOT in Tier 1 whitelist
  await fsp.writeFile(
    path.join(pluginDir, 'node_modules', 'spark-chart-lib', 'package.json'),
    JSON.stringify({ name: 'spark-chart-lib', version: '2.4.0', main: 'index.js' }),
    'utf8'
  )
  await fsp.writeFile(
    path.join(pluginDir, 'node_modules', 'spark-chart-lib', 'index.js'),
    'export function renderSpark(values){ return values.join(","); }',
    'utf8'
  )

  await fsp.writeFile(
    path.join(pluginDir, 'manifest.json'),
    JSON.stringify({
      id: 'community.spark-panel',
      name: 'Spark Chart Panel',
      version: '1.3.0',
      tier: 2,
      mountMode: 'canvas-widget',
      defaultRect: { x: 40, y: 80, w: 360, h: 240 },
      permissions: ['bus.pub'],
      ...(opts?.engines ? { engines: opts.engines } : {}),
      ...(opts?.externals ? { externals: opts.externals } : {}),
      ...(opts?.requires ? { requires: opts.requires } : {}),
      ...(opts?.nativeAddons ? { nativeAddons: opts.nativeAddons } : {}),
    }),
    'utf8'
  )

  await fsp.writeFile(
    path.join(pluginDir, 'src', 'helper.ts'),
    `export function formatLabel(raw: string): string { return 'SPARK:' + raw; }`,
    'utf8'
  )

  await fsp.writeFile(
    path.join(pluginDir, 'src', 'index.tsx'),
    `
import React from 'react';
import { renderSpark } from 'spark-chart-lib';
import { formatLabel } from './helper';
export default function SparkPanel() {
  return <div>{formatLabel(renderSpark([1, 2, 3]))}</div>;
}
`,
    'utf8'
  )

  await fsp.writeFile(
    path.join(pluginDir, 'src', 'host.ts'),
    `
import { formatLabel } from './helper';
export function activate(api: { pluginId: string; emitBus: (t: string, p: unknown) => void }) {
  api.emitBus('spark:ready', { label: formatLabel(api.pluginId) });
}
`,
    'utf8'
  )

  await fsp.writeFile(
    path.join(pluginDir, 'assets', 'logo.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg>',
    'utf8'
  )

  return pluginDir
}

function signV2(pkg: Record<string, any>) {
  const hash = crypto.createHash('sha256').update(buildDeskpV2HashInput(pkg as any)).digest('hex')
  return { ...pkg, sha256: hash }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Phase 7: prebuilt .deskp v2 bundle ecosystem', () => {
  it('evaluates SemVer ranges and canonical SHA-256 preimage deterministically', () => {
    expect(satisfiesSemverRange('0.1.0', '>=0.1.0 <1.0.0')).toBe(true)
    expect(satisfiesSemverRange('0.1.0', '^0.1.0')).toBe(true)
    expect(satisfiesSemverRange('0.2.0', '^0.1.0')).toBe(false)
    expect(satisfiesSemverRange('0.1.5', '~0.1.0')).toBe(true)
    expect(satisfiesSemverRange('0.2.0', '~0.1.0')).toBe(false)
    expect(satisfiesSemverRange('2.0.0', '>=1.0.0 <1.5.0 || >=2.0.0')).toBe(true)
    expect(satisfiesSemverRange('1.7.0', '>=1.0.0 <1.5.0 || >=2.0.0')).toBe(false)

    expect(canonicalStringify({ b: 2, a: 1, c: undefined })).toBe(canonicalStringify({ a: 1, b: 2 }))
  })

  it('packs multi-file plugin with arbitrary npm dep via superagent-pack, imports zero-install without JIT, serves assets, and reloads across restart', async () => {
    const pluginDir = await createMultiFileThirdPartyPlugin({
      requires: { 'ctx.gateway': '>=1' },
    })
    const { pkg } = await packDeskpV2({ pluginDir })

    expect(pkg.format).toBe('superagent-deskp-v2')
    expect(pkg.manifest.buildMode).toBe('prebuilt-bundle')
    expect(pkg.manifest.bundledDependencies['spark-chart-lib']).toBe('2.4.0')
    expect(pkg.manifest.externals).toContain('react')
    expect(pkg.bundleJs).toContain('plugin://shared-runtime/react.js')
    expect(pkg.bundleJs).not.toContain('spark-chart-lib')
    expect(pkg.hostCjs).toBeTruthy()
    expect(pkg.assets?.['logo.svg']).toBeTruthy()
    expect(pkg.sha256).toBe(
      crypto.createHash('sha256').update(buildDeskpV2HashInput(pkg)).digest('hex')
    )

    const env = await createHostEnv()
    const compileSpy = vi.spyOn(env.jitCompiler, 'compilePlugin')

    const imported = await env.sandboxHost.importDeskp(JSON.stringify(pkg))
    expect(imported.manifest.id).toBe('community.spark-panel')
    expect(imported.status).toBe('active')
    expect(compileSpy).toHaveBeenCalledTimes(0)

    const bundleRes = await env.protocol.resolveRequest('plugin://community.spark-panel/bundle.js')
    expect(bundleRes.status).toBe(200)
    expect(bundleRes.headers['Access-Control-Allow-Origin']).toBe('*')
    expect(bundleRes.headers['Content-Security-Policy']).toContain("default-src 'none'")

    const assetRes = await env.protocol.resolveRequest('plugin://community.spark-panel/assets/logo.svg')
    expect(assetRes.status).toBe(200)
    expect(assetRes.headers['Content-Type']).toBe('image/svg+xml')
    expect(new TextDecoder().decode(assetRes.body)).toContain('<circle')

    // Simulate host restart with fresh Context pointing at same userdataDir
    await env.ctx.fiber.dispose()
    const ctx2 = new Context()
    ctx2.provide('hostDeps', {
      userdataDir: env.userdataDir,
      repoRoot: env.userdataDir,
      sharedRuntimeDir: env.sharedRuntimeDir,
      autoGrantPermissions: true,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx2)
    new ConfigPatchService(ctx2)
    const proto2 = new PluginProtocolService(ctx2)
    const jit2 = new JitCompilerService(ctx2)
    const sbx2 = new SandboxHostService(ctx2)
    const compileSpy2 = vi.spyOn(jit2, 'compilePlugin')

    await sbx2.loadDynamicPluginsFromDisk()
    expect(compileSpy2).toHaveBeenCalledTimes(0)
    expect(sbx2.getPlugin('community.spark-panel')?.status).toBe('active')
    const reloadedAsset = await proto2.resolveRequest('plugin://community.spark-panel/assets/logo.svg')
    expect(reloadedAsset.status).toBe(200)
    expect(new TextDecoder().decode(reloadedAsset.body)).toContain('<circle')

    // Roundtrip exportDeskpV2 matches canonical hash
    const reexported = await sbx2.exportDeskpV2('community.spark-panel')
    expect(reexported.format).toBe('superagent-deskp-v2')
    expect(reexported.sha256).toBe(
      crypto.createHash('sha256').update(buildDeskpV2HashInput(reexported)).digest('hex')
    )

    await ctx2.fiber.dispose()
  })

  it('executes prebuilt host.cjs safely inside Tier 2 worker sandbox and blocks fs/child_process', async () => {
    const pluginDir = await createMultiFileThirdPartyPlugin()
    const { pkg } = await packDeskpV2({ pluginDir })
    const busEvents: Array<{ topic: string; payload: unknown }> = []

    const okRes = executeWorkerCode({
      pluginId: pkg.manifest.id,
      code: pkg.hostCjs!,
      format: 'cjs',
      emitBus: (topic, payload) => busEvents.push({ topic, payload }),
    })
    expect(okRes.ok).toBe(true)
    expect(busEvents).toEqual([
      { topic: 'spark:ready', payload: { label: 'SPARK:community.spark-panel' } },
    ])

    const fsRes = executeWorkerCode({
      pluginId: 'evil.fs',
      code: `const fs = require('fs'); module.exports = () => fs.readFileSync('/etc/passwd');`,
      format: 'cjs',
      emitBus: () => undefined,
    })
    expect(fsRes.ok).toBe(false)
    expect(fsRes.error).toMatch(/forbidden/i)

    const cpRes = executeWorkerCode({
      pluginId: 'evil.cp',
      code: `require('node:child_process');`,
      format: 'cjs',
      emitBus: () => undefined,
    })
    expect(cpRes.ok).toBe(false)
    expect(cpRes.error).toMatch(/forbidden/i)
  })

  it('prompts user approval for third-party prebuilt bundle when autoGrantPermissions is false', async () => {
    const pluginDir = await createMultiFileThirdPartyPlugin()
    const { pkg } = await packDeskpV2({ pluginDir })
    const env = await createHostEnv({ autoGrantPermissions: false })

    const prompts: BundleImportPromptRequest[] = []
    let nextDecision: 'deny' | 'approve' = 'deny'
    env.gateway.addEventSink((frame) => {
      if (frame.event === 'bundle-import:prompt') {
        const req = frame.payload as BundleImportPromptRequest
        prompts.push(req)
        queueMicrotask(() => env.sandboxHost.resolveBundleImportPrompt(req.requestId, nextDecision))
      }
    })

    await expect(env.sandboxHost.importDeskp(JSON.stringify(pkg))).rejects.toThrow(/拒绝导入/)
    expect(prompts).toHaveLength(1)
    expect(prompts[0].thirdPartyPrebuilt).toBe(true)
    expect(prompts[0].bundledDependencies['spark-chart-lib']).toBe('2.4.0')

    nextDecision = 'approve'
    const state = await env.sandboxHost.importDeskp(JSON.stringify(pkg))
    expect(state.status).toBe('active')
    expect(prompts).toHaveLength(2)

    await env.ctx.fiber.dispose()
  })

  it('rejects tampered sha256, incompatible engines, bad externals, missing requires, traversal assets, and native addons', async () => {
    const pluginDir = await createMultiFileThirdPartyPlugin()
    const { pkg } = await packDeskpV2({ pluginDir })
    const env = await createHostEnv()

    // 1. Tampered SHA-256
    await expect(
      env.sandboxHost.importDeskp(JSON.stringify({ ...pkg, bundleJs: pkg.bundleJs + '\n//x' }))
    ).rejects.toThrow(/SHA-256/)

    // 2. Incompatible engines.superagent
    const badEngine = signV2({
      ...pkg,
      manifest: { ...pkg.manifest, engines: { superagent: '>=2.0.0', sdkProtocol: 1 } },
    })
    await expect(env.sandboxHost.importDeskp(JSON.stringify(badEngine))).rejects.toThrow(/宿主版本/)

    // 3. Incompatible engines.sdkProtocol
    const badSdk = signV2({
      ...pkg,
      manifest: { ...pkg.manifest, engines: { superagent: '>=0.1.0 <1.0.0', sdkProtocol: 99 } },
    })
    await expect(env.sandboxHost.importDeskp(JSON.stringify(badSdk))).rejects.toThrow(/sdkProtocol/)

    // 4. Unsupported externals
    const badExt = signV2({
      ...pkg,
      manifest: { ...pkg.manifest, externals: ['react', 'lodash'] },
    })
    await expect(env.sandboxHost.importDeskp(JSON.stringify(badExt))).rejects.toThrow(/externals/)

    // 5. Missing ctx.* requires and missing plugin requires
    const badCtxReq = signV2({
      ...pkg,
      manifest: { ...pkg.manifest, requires: { 'ctx.nonexistent': '>=1' } },
    })
    await expect(env.sandboxHost.importDeskp(JSON.stringify(badCtxReq))).rejects.toThrow(/能力接缝/)

    const badPluginReq = signV2({
      ...pkg,
      manifest: { ...pkg.manifest, requires: { 'other.plugin': '^1.0.0' } },
    })
    await expect(env.sandboxHost.importDeskp(JSON.stringify(badPluginReq))).rejects.toThrow(/前置插件/)

    // 6. Asset path traversal
    const badAsset = signV2({
      ...pkg,
      assets: { '../evil.txt': Buffer.from('nope').toString('base64') },
    })
    await expect(env.sandboxHost.importDeskp(JSON.stringify(badAsset))).rejects.toThrow(/非法静态资源路径/)

    // 7. Undeclared .node addon rejected in importDeskp
    const badNodeBundle = signV2({
      ...pkg,
      bundleJs: `${pkg.bundleJs}\nconst x = './addon.node';`,
    })
    await expect(env.sandboxHost.importDeskp(JSON.stringify(badNodeBundle))).rejects.toThrow(/\.node/)

    // 8. Declared manifest.nativeAddons rejected by default, allowed only with explicit opt-in
    const withAddon = signV2({
      ...pkg,
      manifest: {
        ...pkg.manifest,
        nativeAddons: [
          {
            kind: 'sidecar',
            name: 'helper.exe',
            platform: [process.platform],
            arch: [process.arch],
            sha256: 'a'.repeat(64),
          },
        ],
      },
    })
    await expect(env.sandboxHost.importDeskp(JSON.stringify(withAddon))).rejects.toThrow(/nativeAddons/)
    const allowedAddon = await env.sandboxHost.importDeskp(JSON.stringify(withAddon), {
      allowNativeAddons: true,
    })
    expect(allowedAddon.status).toBe('active')

    // 9. Undeclared .node addon rejected in packDeskpV2 CLI bundler
    const nativeDir = await makeTempDir('sa-p7-native-')
    await fsp.mkdir(path.join(nativeDir, 'src'), { recursive: true })
    await fsp.writeFile(
      path.join(nativeDir, 'manifest.json'),
      JSON.stringify({
        id: 'bad.native',
        name: 'Bad Native',
        version: '1.0.0',
        tier: 2,
        mountMode: 'canvas-widget',
        defaultRect: { x: 0, y: 0, w: 300, h: 200 },
        permissions: [],
      }),
      'utf8'
    )
    await fsp.writeFile(
      path.join(nativeDir, 'src', 'index.tsx'),
      `import addon from './evil.node'; export default () => addon;`,
      'utf8'
    )
    await fsp.writeFile(path.join(nativeDir, 'src', 'evil.node'), 'fake', 'utf8')
    await expect(packDeskpV2({ pluginDir: nativeDir })).rejects.toThrow(/Native addon/i)

    await env.ctx.fiber.dispose()
  })

  it('rejects tampered sourceTsx, duplicate normalized assets, builtin spoofing, and incompatible ctx.* version range', async () => {
    const pluginDir = await createMultiFileThirdPartyPlugin()
    const { pkg } = await packDeskpV2({ pluginDir, includeSource: true })
    const env = await createHostEnv()

    // 1. Tampered sourceTsx in prebuilt-bundle (--include-source)
    await expect(
      env.sandboxHost.importDeskp(JSON.stringify({ ...pkg, sourceTsx: 'export default () => <div>tampered</div>;' }))
    ).rejects.toThrow(/SHA-256/)

    // 2. Tampered sourceTsx in source-jit v2 bundle
    const jitPkg = signV2({
      ...pkg,
      manifest: { ...pkg.manifest, buildMode: 'source-jit' },
      sourceTsx: `import React from 'react'; export default () => <div>ok</div>;`,
    })
    await expect(
      env.sandboxHost.importDeskp(JSON.stringify({ ...jitPkg, sourceTsx: 'export default () => <div>evil</div>;' }))
    ).rejects.toThrow(/SHA-256/)

    // 3. Duplicate normalized asset keys ("logo.svg" and "assets/logo.svg")
    const dupAssets = {
      'logo.svg': Buffer.from('<svg/>').toString('base64'),
      'assets/logo.svg': Buffer.from('<svg id="evil"/>').toString('base64'),
    }
    expect(() =>
      buildDeskpV2HashInput({ manifest: pkg.manifest, bundleJs: pkg.bundleJs, assets: dupAssets })
    ).toThrow(/重复/)
    await expect(
      env.sandboxHost.importDeskp(JSON.stringify({ ...pkg, assets: dupAssets }))
    ).rejects.toThrow(/重复/)

    // 4. Third-party v2 cannot claim builtin: true or overwrite builtin.* namespace
    const builtinSpoofV2 = signV2({
      ...pkg,
      manifest: { ...pkg.manifest, builtin: true },
    })
    await expect(
      env.sandboxHost.importDeskp(JSON.stringify(builtinSpoofV2))
    ).rejects.toThrow(/builtin=true/)

    const builtinNsV2 = signV2({
      ...pkg,
      manifest: { ...pkg.manifest, id: 'builtin.clock-note' },
    })
    await expect(
      env.sandboxHost.importDeskp(JSON.stringify(builtinNsV2))
    ).rejects.toThrow(/内置插件/)

    // 5. Third-party v1 cannot claim builtin: true or overwrite builtin.* namespace
    const v1Base = {
      format: 'superagent-deskp-v1',
      exportedAt: Date.now(),
      manifest: {
        id: 'community.v1-spoof',
        name: 'V1 Spoof',
        version: '1.0.0',
        tier: 1,
        mountMode: 'canvas-widget',
        defaultRect: { x: 0, y: 0, w: 300, h: 200 },
        permissions: ['fs.scoped'],
        builtin: true,
      },
      sourceTsx: `import React from 'react'; export default () => <div>spoof</div>;`,
      sha256: '',
    }
    v1Base.sha256 = crypto
      .createHash('sha256')
      .update(JSON.stringify(v1Base.manifest) + v1Base.sourceTsx)
      .digest('hex')
    await expect(env.sandboxHost.importDeskp(JSON.stringify(v1Base))).rejects.toThrow(/builtin=true/)

    const v1Ns = { ...v1Base, manifest: { ...v1Base.manifest, id: 'builtin.clock-note', builtin: false } }
    v1Ns.sha256 = crypto
      .createHash('sha256')
      .update(JSON.stringify(v1Ns.manifest) + v1Ns.sourceTsx)
      .digest('hex')
    await expect(env.sandboxHost.importDeskp(JSON.stringify(v1Ns))).rejects.toThrow(/内置插件/)

    // 6. Incompatible ctx.* version range rejected
    const badCtxVersion = signV2({
      ...pkg,
      manifest: { ...pkg.manifest, requires: { 'ctx.gateway': '>=99' } },
    })
    await expect(
      env.sandboxHost.importDeskp(JSON.stringify(badCtxVersion))
    ).rejects.toThrow(/版本/)

    await env.ctx.fiber.dispose()
  })

  it('catches minified ESM forbidden imports, allows CSS .node selectors, and enforces host.cjs allowlist', async () => {
    // Minified ESM imports & dynamic import/require rejected
    expect(() => scanBundleJsSecurity('import e from"node:fs";console.log(e)')).toThrow(/node:fs/)
    expect(() => scanBundleJsSecurity('import{x}from"fs";console.log(x)')).toThrow(/fs/)
    expect(() => scanBundleJsSecurity('import"node:child_process";')).toThrow(/child_process/)
    expect(() => scanBundleJsSecurity('const p = "./x"; import(p);')).toThrow(/动态 import/)
    expect(() => scanBundleJsSecurity('export{a}from"os";')).toThrow(/os/)
    expect(() => scanBundleJsSecurity('const x = "./addon.node";')).toThrow(/\.node/)

    // Legitimate CSS selectors containing ".node" accepted
    expect(() =>
      scanBundleJsSecurity(`const sel = 'div.node'; const c = '.node'; const q = 'svg.node';`)
    ).not.toThrow()
    // Valid shared-runtime minified import accepted
    expect(() =>
      scanBundleJsSecurity(`import e from"plugin://shared-runtime/react.js";console.log(e);`)
    ).not.toThrow()

    // hostCjs allowlist rejects os, dns, node:sqlite, and dynamic require(x)
    expect(() => scanHostCjsSecurity(`const os = require("os");`)).toThrow(/os/)
    expect(() => scanHostCjsSecurity(`const dns = require("dns");`)).toThrow(/dns/)
    expect(() => scanHostCjsSecurity(`const sq = require("node:sqlite");`)).toThrow(/node:sqlite/)
    expect(() => scanHostCjsSecurity(`const m = "buffer"; require(m);`)).toThrow(/动态 require/)
    expect(() => scanHostCjsSecurity(`const b = require("node:buffer");`)).not.toThrow()

    // packDeskpV2 also rejects disallowed host builtin (e.g. os)
    const badHostDir = await makeTempDir('sa-p7-badhost-')
    await fsp.mkdir(path.join(badHostDir, 'src'), { recursive: true })
    await fsp.writeFile(
      path.join(badHostDir, 'manifest.json'),
      JSON.stringify({
        id: 'community.bad-host',
        name: 'Bad Host',
        version: '1.0.0',
        tier: 2,
        mountMode: 'canvas-widget',
        defaultRect: { x: 0, y: 0, w: 300, h: 200 },
        permissions: [],
      }),
      'utf8'
    )
    await fsp.writeFile(
      path.join(badHostDir, 'src', 'index.tsx'),
      `import React from 'react'; export default () => <div>ok</div>;`,
      'utf8'
    )
    await fsp.writeFile(
      path.join(badHostDir, 'src', 'host.ts'),
      `import os from 'os'; export function activate() { return os.platform(); }`,
      'utf8'
    )
    await expect(packDeskpV2({ pluginDir: badHostDir })).rejects.toThrow(/Disallowed Node builtin/i)
  })

  it('shims CJS require("react") and replaces process.env.NODE_ENV in packDeskpV2, and blocks VM escapes & activate hangs', async () => {
    const cjsDir = await makeTempDir('sa-p7-cjs-')
    await fsp.mkdir(path.join(cjsDir, 'src'), { recursive: true })
    await fsp.mkdir(path.join(cjsDir, 'node_modules', 'cjs-react-widget'), { recursive: true })
    await fsp.writeFile(
      path.join(cjsDir, 'node_modules', 'cjs-react-widget', 'package.json'),
      JSON.stringify({ name: 'cjs-react-widget', version: '1.0.0', main: 'index.js' }),
      'utf8'
    )
    await fsp.writeFile(
      path.join(cjsDir, 'node_modules', 'cjs-react-widget', 'index.js'),
      `
const React = require('react');
exports.Widget = function Widget() {
  const mode = process.env.NODE_ENV;
  return React.createElement('span', null, mode);
};
`,
      'utf8'
    )
    await fsp.writeFile(
      path.join(cjsDir, 'manifest.json'),
      JSON.stringify({
        id: 'community.cjs-react',
        name: 'CJS React Widget',
        version: '1.0.0',
        tier: 2,
        mountMode: 'canvas-widget',
        defaultRect: { x: 0, y: 0, w: 300, h: 200 },
        permissions: [],
      }),
      'utf8'
    )
    await fsp.writeFile(
      path.join(cjsDir, 'src', 'index.tsx'),
      `import React from 'react'; import { Widget } from 'cjs-react-widget'; export default function App() { return <Widget />; }`,
      'utf8'
    )

    const { pkg } = await packDeskpV2({ pluginDir: cjsDir })
    expect(pkg.bundleJs).toContain('plugin://shared-runtime/react.js')
    expect(pkg.bundleJs).not.toMatch(/__require\s*\(\s*["']plugin:\/\//)
    expect(pkg.bundleJs).not.toContain('process.env.NODE_ENV')
    expect(() => scanBundleJsSecurity(pkg.bundleJs)).not.toThrow()

    // VM-realm escapes blocked (codeGeneration strings disabled in VM realm)
    for (const escapeCode of [
      `const f = this.constructor.constructor('return process')();`,
      `const f = emitBus.constructor('return process')();`,
      `const f = module.constructor.constructor('return process')();`,
      `const f = require.constructor('return process')();`,
    ]) {
      const res = executeWorkerCode({
        pluginId: 'evil.escape',
        code: escapeCode,
        format: 'cjs',
        emitBus: () => undefined,
        timeoutMs: 200,
      })
      expect(res.ok).toBe(false)
      expect(res.error).toMatch(/disallowed|undefined|not a function/i)
    }

    // Infinite loop inside exports.activate() / module.exports() is terminated by timeoutMs
    const hangActivate = executeWorkerCode({
      pluginId: 'evil.activate-hang',
      code: `module.exports.activate = function () { while (true) {} };`,
      format: 'cjs',
      emitBus: () => undefined,
      timeoutMs: 120,
    })
    expect(hangActivate.ok).toBe(false)
    expect(hangActivate.error).toMatch(/timed out/i)

    const hangExportFn = executeWorkerCode({
      pluginId: 'evil.export-hang',
      code: `module.exports = function () { while (true) {} };`,
      format: 'cjs',
      emitBus: () => undefined,
      timeoutMs: 120,
    })
    expect(hangExportFn.ok).toBe(false)
    expect(hangExportFn.error).toMatch(/timed out/i)
  })

  it('clears stale virtual assets on re-import and refuses AI modify on sourceless prebuilt plugins', async () => {
    const pluginDir = await createMultiFileThirdPartyPlugin()
    const { pkg } = await packDeskpV2({ pluginDir })
    const env = await createHostEnv()
    new LlmRouterService(env.ctx)
    new InspectHostService(env.ctx)
    const aiCreator = new AiCreatorService(env.ctx)

    // First import has assets/logo.svg
    await env.sandboxHost.importDeskp(JSON.stringify(pkg))
    const oldAsset = await env.protocol.resolveRequest('plugin://community.spark-panel/assets/logo.svg')
    expect(oldAsset.status).toBe(200)

    // Re-import without assets -> stale virtual asset must be cleared
    const updated = signV2({ ...pkg, assets: undefined })
    delete (updated as { assets?: unknown }).assets
    await env.sandboxHost.importDeskp(JSON.stringify(updated))
    const clearedAsset = await env.protocol.resolveRequest('plugin://community.spark-panel/assets/logo.svg')
    expect(clearedAsset.status).toBe(404)

    // Sourceless prebuilt plugin must refuse AI modify without touching plugin files
    const modRes = await aiCreator.modifyPlugin({
      pluginId: 'community.spark-panel',
      instruction: '改个颜色',
    })
    expect(modRes.ok).toBe(false)
    expect(modRes.error).toMatch(/sourceTsx/)
    const stillActive = env.sandboxHost.getPlugin('community.spark-panel')
    expect(stillActive?.status).toBe('active')

    await env.ctx.fiber.dispose()
  })
})
