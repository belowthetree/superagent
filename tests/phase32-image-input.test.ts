import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  AGENT_IMAGE_MAX_COUNT_PER_MESSAGE,
  type AgentEvent,
  type AgentImageAttachmentInput,
  type AgentSessionMessage,
} from '@superagent/shared'
import {
  ConfigPatchService,
  InspectHostService,
  IpcGatewayService,
  JitCompilerService,
  PluginProtocolService,
  SandboxHostService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import {
  AgentService,
  LlmRouterService,
  toAiSdkMessages,
  type AcpHandlers,
} from '@superagent/builtin-plugins/host'
import {
  AgentSessionStore,
  detectImageFormatFromBuffer,
  toLlmMessages,
} from '../packages/builtin-plugins/src/plugin-agent/session-store'
import {
  inferImageMimeType,
  validateAndMergePendingImages,
  type ComposerPendingImage,
} from '../packages/builtin-plugins/src/plugin-agent/composer-image-attachments'

// Minimal valid 1x1 PNG
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

// Minimal JPEG with SOF0 marker specifying width=12, height=8
function makeJpegHeaderBuffer(width = 12, height = 8): Buffer {
  return Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x11, // length 17
    0x08, // precision
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, // components
    0x01, 0x22, 0x00,
    0x02, 0x11, 0x01,
    0x03, 0x11, 0x01,
    0xff, 0xd9, // EOI
  ])
}

// Minimal GIF89a header with width=4, height=3
function makeGifBuffer(width = 4, height = 3): Buffer {
  const buf = Buffer.alloc(14)
  buf.write('GIF89a', 0, 'ascii')
  buf.writeUInt16LE(width, 6)
  buf.writeUInt16LE(height, 8)
  buf[13] = 0x3b
  return buf
}

// Minimal WEBP VP8X header with width=16, height=9
function makeWebpBuffer(width = 16, height = 9): Buffer {
  const buf = Buffer.alloc(30)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(22, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8X', 12, 'ascii')
  buf.writeUInt32LE(10, 16)
  buf.writeUIntLE(width - 1, 24, 3)
  buf.writeUIntLE(height - 1, 27, 3)
  return buf
}

const tempDirs: string[] = []
const activeContexts: Context[] = []

afterEach(async () => {
  while (activeContexts.length > 0) {
    await activeContexts.pop()!.fiber.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createAgentEnv(opts?: {
  pickFilesImpl?: HostRuntimeDeps['pickFiles']
}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p32-img-'))
  tempDirs.push(dir)
  const ctx = new Context()
  activeContexts.push(ctx)
  const deps: HostRuntimeDeps = {
    userdataDir: path.join(dir, 'userdata'),
    repoRoot: dir,
    sharedRuntimeDir: path.join(dir, 'shared-runtime'),
    autoGrantPermissions: true,
    disableWin32Mutations: true,
    listDisplays: () => [],
    ...(opts?.pickFilesImpl ? { pickFiles: opts.pickFilesImpl } : {}),
  }
  ctx.provide('hostDeps', deps)
  new IpcGatewayService(ctx)
  new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  new SandboxHostService(ctx)
  new InspectHostService(ctx)
  const llm = new LlmRouterService(ctx)
  const agent = new AgentService(ctx)
  return { dir, ctx, llm, agent }
}

async function waitForRunTerminal(ctx: Context, runId: string): Promise<AgentEvent> {
  return new Promise<AgentEvent>((resolve) => {
    const off = ctx.on('agent:event', (ev) => {
      if (
        ev.runId === runId &&
        (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled')
      ) {
        off()
        resolve(ev)
      }
    })
  })
}

function makeImageInput(id: string, name = `${id}.png`): AgentImageAttachmentInput {
  return {
    kind: 'image',
    id,
    name,
    mimeType: 'image/png',
    dataBase64: PNG_1X1.toString('base64'),
  }
}

describe('Phase 32: Image input support', () => {
  it('1) validates image magic bytes, extracts dimensions, and enforces composer pending-image limits', () => {
    expect(detectImageFormatFromBuffer(PNG_1X1)).toEqual({
      mimeType: 'image/png',
      ext: 'png',
      width: 1,
      height: 1,
    })
    expect(detectImageFormatFromBuffer(makeJpegHeaderBuffer(12, 8))).toEqual({
      mimeType: 'image/jpeg',
      ext: 'jpg',
      width: 12,
      height: 8,
    })
    expect(detectImageFormatFromBuffer(makeGifBuffer(4, 3))).toEqual({
      mimeType: 'image/gif',
      ext: 'gif',
      width: 4,
      height: 3,
    })
    expect(detectImageFormatFromBuffer(makeWebpBuffer(16, 9))).toEqual({
      mimeType: 'image/webp',
      ext: 'webp',
      width: 16,
      height: 9,
    })
    // Spoofed text content must be rejected
    expect(detectImageFormatFromBuffer(Buffer.from('not an image at all'))).toBeNull()
    expect(detectImageFormatFromBuffer(Buffer.alloc(3))).toBeNull()

    expect(inferImageMimeType('photo.JPG', '')).toBe('image/jpeg')
    expect(inferImageMimeType('clip', 'image/webp')).toBe('image/webp')
    expect(inferImageMimeType('notes.txt', 'text/plain')).toBeNull()

    const makePending = (idx: number, sizeBytes = 1024): ComposerPendingImage => ({
      id: `p-${idx}`,
      name: `img-${idx}.png`,
      mimeType: 'image/png',
      dataBase64: PNG_1X1.toString('base64'),
      dataUrl: `data:image/png;base64,${PNG_1X1.toString('base64')}`,
      sizeBytes,
    })
    const tooMany = validateAndMergePendingImages(
      [],
      Array.from({ length: AGENT_IMAGE_MAX_COUNT_PER_MESSAGE + 2 }, (_, i) => makePending(i))
    )
    expect(tooMany.next).toHaveLength(AGENT_IMAGE_MAX_COUNT_PER_MESSAGE)
    expect(tooMany.error).toContain(String(AGENT_IMAGE_MAX_COUNT_PER_MESSAGE))

    const oversized = validateAndMergePendingImages([], [makePending(1, 11 * 1024 * 1024)])
    expect(oversized.next).toHaveLength(0)
    expect(oversized.error).toContain('单张上限')
  })

  it('2) persists attachments atomically, guards path traversal, hydrates recent context images, and cleans up on delete', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p32-store-'))
    tempDirs.push(dir)
    const store = new AgentSessionStore(dir)
    const ses = await store.createSession({ runtimeId: 'builtin' })

    const saved = await store.saveImageAttachments(ses.id, [
      makeImageInput('shot1', 'screen.png'),
    ])
    expect(saved).toHaveLength(1)
    expect(saved[0].relativePath).toMatch(new RegExp(`^attachments/${ses.id}/shot1\\.png$`))
    expect(saved[0].width).toBe(1)
    expect(saved[0].height).toBe(1)

    // Image-only message sets fallback title and [图片] preview
    const msg = await store.appendMessage(ses.id, {
      role: 'user',
      content: '',
      attachments: saved.map(({ absolutePath: _a, dataBase64: _b, ...meta }) => meta),
    })
    const listed = await store.listSessions()
    const meta = listed.find((s) => s.id === ses.id)!
    expect(meta.title).toContain('screen.png')
    expect(meta.lastPreview).toBe('[图片] screen.png')

    // Read attachment succeeds and blocks traversal IDs
    const readOk = await store.readImageAttachment(ses.id, 'shot1')
    expect(readOk?.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
    expect(await store.readImageAttachment(ses.id, '../secret')).toBeNull()

    // Reject spoofed non-image bytes
    await expect(
      store.saveImageAttachments(ses.id, [
        {
          kind: 'image',
          name: 'fake.png',
          mimeType: 'image/png',
          dataBase64: Buffer.from('hello world').toString('base64'),
        },
      ])
    ).rejects.toThrow(/不支持或已损坏的图片格式/)

    // Add 9 more image messages so total = 10; prepareModelContext must hydrate only newest 8
    for (let i = 2; i <= 10; i += 1) {
      const more = await store.saveImageAttachments(ses.id, [
        makeImageInput(`shot${i}`, `s${i}.png`),
      ])
      await store.appendMessage(ses.id, {
        role: 'user',
        content: `turn ${i}`,
        attachments: more.map(({ absolutePath: _a, dataBase64: _b, ...m }) => m),
      })
    }
    const modelMsgs = await store.prepareModelContext(ses.id, 100_000)
    const withImages = modelMsgs.filter((m) => m.role === 'user' && m.images?.length)
    expect(withImages).toHaveLength(8)
    // Oldest message falls back to placeholder text instead of raw image bytes
    expect(modelMsgs[0].role).toBe('user')
    expect(modelMsgs[0].images).toBeUndefined()
    expect(modelMsgs[0].content).toContain('[已附带图片: screen.png]')
    expect(msg.id).toBeTruthy()

    // Deleting session removes its attachment directory
    const attDir = path.join(store.attachmentsDir, ses.id)
    expect(await fsp.stat(attDir).then(() => true).catch(() => false)).toBe(true)
    await store.deleteSession(ses.id)
    expect(await fsp.stat(attDir).then(() => true).catch(() => false)).toBe(false)

    // Deleting session group removes attachment directories for every member
    const grp = await store.createSessionGroup({
      title: 'G',
      agents: [{ runtimeId: 'builtin' }, { runtimeId: 'builtin' }],
    })
    const [m1, m2] = grp.sessions!
    await store.saveImageAttachments(m1.id, [makeImageInput('g1', 'g1.png')])
    await store.saveImageAttachments(m2.id, [makeImageInput('g2', 'g2.png')])
    await store.deleteSessionGroup(grp.groupId!)
    expect(
      await fsp.stat(path.join(store.attachmentsDir, m1.id)).then(() => true).catch(() => false)
    ).toBe(false)
    expect(
      await fsp.stat(path.join(store.attachmentsDir, m2.id)).then(() => true).catch(() => false)
    ).toBe(false)
  })

  it('3) converts multimodal LlmMessage to AI SDK FilePart with mediaType and fallback text', () => {
    const base64 = PNG_1X1.toString('base64')
    const converted = toAiSdkMessages([
      {
        role: 'user',
        content: '',
        images: [{ mimeType: 'image/png', dataBase64: base64, name: 'x.png' }],
      },
      {
        role: 'user',
        content: '纯文本',
      },
    ])
    expect(converted[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '请查看附带的图片。' },
        { type: 'file', data: base64, mediaType: 'image/png', filename: 'x.png' },
      ],
    })
    expect(converted[1]).toEqual({ role: 'user', content: '纯文本' })

    const fallback = toLlmMessages([
      {
        id: 'u1',
        role: 'user',
        content: '看这张图',
        attachments: [
          {
            id: 'a1',
            kind: 'image',
            name: 'demo.png',
            mimeType: 'image/png',
            sizeBytes: PNG_1X1.length,
            relativePath: 'attachments/ses/a1.png',
          },
        ],
        createdAt: 1,
      },
    ])
    expect(fallback[0].content).toBe('看这张图\n\n[已附带图片: demo.png]')
  })

  it('4) routes image inputs end-to-end across Builtin LLM, ACP (vision & fallback), Codex, queue/edit, and pickImages/readImageAttachment RPCs', async () => {
    const tmpImgDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p32-pick-'))
    tempDirs.push(tmpImgDir)
    const pngFile = path.join(tmpImgDir, 'picked.png')
    const txtFile = path.join(tmpImgDir, 'not-image.png')
    await fsp.writeFile(pngFile, PNG_1X1)
    await fsp.writeFile(txtFile, 'spoofed text')

    const pickerCalls: Array<{ defaultPath?: string; opts?: unknown }> = []
    const { ctx, llm, agent } = await createAgentEnv({
      pickFilesImpl: async (defaultPath, opts) => {
        pickerCalls.push({ defaultPath, opts })
        return [pngFile, txtFile]
      },
    })

    // pickImages filters out spoofed non-image files and passes image filter options
    const picked = await agent.pickImages(tmpImgDir)
    expect(picked).toHaveLength(1)
    expect(picked[0].name).toBe('picked.png')
    expect(picked[0].mimeType).toBe('image/png')
    expect(pickerCalls[0].opts).toMatchObject({
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
    })

    // 4a) Builtin LLM receives multimodal image prompt
    let capturedPrompt: unknown = null
    await llm.upsertProvider({
      id: 'llm-vision',
      provider: 'openai',
      api: 'openai-completions',
      label: 'Vision Test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      apiKey: 'sk-vision',
      enabled: true,
    })
    await llm.setActiveProvider('llm-vision')
    llm.setModelFactoryForTesting(
      () =>
        new MockLanguageModelV4({
          doStream: async (options) => {
            capturedPrompt = options.prompt
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: 'text-start', id: 't1' },
                  { type: 'text-delta', id: 't1', delta: '看到图片了' },
                  { type: 'text-end', id: 't1' },
                  {
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: undefined },
                    usage: {
                      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                  },
                ],
              }),
            }
          },
        })
    )

    const builtinSes = await agent.createSession({ runtimeId: 'builtin', providerId: 'llm-vision', modelId: 'gpt-4o' })
    const rBuiltin = await agent.sendMessage({
      sessionId: builtinSes.id,
      prompt: '',
      attachments: picked,
    })
    const termBuiltin = await waitForRunTerminal(ctx, rBuiltin.runId)
    expect(termBuiltin.type).toBe('run-done')
    const userPromptEntry = (capturedPrompt as Array<{ role: string; content: unknown[] }>).find(
      (m) => m.role === 'user'
    )
    expect(Array.isArray(userPromptEntry?.content)).toBe(true)
    expect(
      userPromptEntry?.content.some(
        (p) =>
          (p as { type?: string; mediaType?: string }).type === 'file' &&
          (p as { mediaType?: string }).mediaType === 'image/png'
      )
    ).toBe(true)

    // readImageAttachment RPC returns dataUrl for saved image
    const savedDetail = await agent.getSession(builtinSes.id)
    const savedAttId = savedDetail?.messages.find((m) => m.role === 'user')?.attachments?.[0]?.id
    expect(savedAttId).toBeTruthy()
    const readBack = await ctx.gateway.invokeLocal('agent.readImageAttachment', [
      builtinSes.id,
      savedAttId!,
    ])
    expect((readBack as { dataUrl?: string } | null)?.dataUrl?.startsWith('data:image/png;base64,')).toBe(
      true
    )

    // 4b) ACP with promptCapabilities.image = true vs false
    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true },
        codex: { ...cfg.externalRuntimes.codex, enabled: true },
      },
    })

    const acpPromptsWithImage: unknown[] = []
    agent.setAcpConnectionFactoryForTesting(async (_rt, _cfg, handlers: AcpHandlers) => ({
      pid: 1001,
      async request(method: string, params: unknown) {
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentCapabilities: { promptCapabilities: { image: true } },
          } as never
        }
        if (method === 'session/new') return { sessionId: 'acp-img-1' } as never
        if (method === 'session/prompt') {
          acpPromptsWithImage.push((params as { prompt: unknown[] }).prompt)
          handlers.onSessionUpdate({
            sessionId: 'acp-img-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
          } as never)
          return { stopReason: 'end_turn' } as never
        }
        return {} as never
      },
      async notify() {},
      close() {},
      isAlive: () => true,
    }))
    const acpSes1 = await agent.createSession({ runtimeId: 'opencode' })
    const rAcp1 = await agent.sendMessage({
      sessionId: acpSes1.id,
      prompt: '描述图片',
      attachments: [makeImageInput('acp1', 'a.png')],
    })
    await waitForRunTerminal(ctx, rAcp1.runId)
    const sentBlocks1 = acpPromptsWithImage[0] as Array<{
      type: string
      data?: string
      mimeType?: string
      uri?: string
    }>
    expect(sentBlocks1[0].type).toBe('text')
    expect(sentBlocks1[1]).toMatchObject({
      type: 'image',
      mimeType: 'image/png',
      data: PNG_1X1.toString('base64'),
    })
    expect(sentBlocks1[1].uri?.startsWith('file://')).toBe(true)

    // 4c) Codex receives localImage with saved absolutePath, and queued message preserves attachments on edit
    const codexInputs: unknown[] = []
    let releaseTurn!: () => void
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve
    })
    agent.setCodexConnectionFactoryForTesting(async (_rt, _cfg, handlers) => ({
      pid: 2001,
      async request(method: string, params: unknown) {
        if (method === 'initialize') return {} as never
        if (method === 'thread/start') return { thread: { id: 'thr-img-1' } } as never
        if (method === 'turn/start') {
          codexInputs.push((params as { input: unknown[] }).input)
          setTimeout(() => {
            void turnGate.then(() => {
              handlers.onNotification('turn/completed', {
                threadId: 'thr-img-1',
                turn: { id: 't-1', status: 'completed' },
              })
            })
          }, 10)
          return { turn: { id: 't-1' } } as never
        }
        if (method === 'turn/interrupt') return {} as never
        return {} as never
      },
      async notify() {},
      async respond() {},
      close() {},
      isAlive: () => true,
    }))
    const codexSes = await agent.createSession({ runtimeId: 'codex' })
    const rCodex1 = await agent.sendMessage({
      sessionId: codexSes.id,
      prompt: '检查截图',
      attachments: [makeImageInput('cdx1', 'shot.png')],
    })
    await new Promise((r) => setTimeout(r, 30))

    // Queue a second image-only message while first turn is running, then edit it back
    const rCodex2 = await agent.sendMessage({
      sessionId: codexSes.id,
      prompt: '',
      attachments: [makeImageInput('cdx2', 'queued.png')],
      busyPolicy: 'queue',
    })
    expect(rCodex2.queued).toBe(true)
    const queuedList = agent.listSessionQueue(codexSes.id)
    expect(queuedList[0]?.attachments?.[0]?.name).toBe('queued.png')
    const edited = await agent.editQueuedMessage(codexSes.id, rCodex2.runId)
    expect(edited?.attachments?.[0]?.id).toBe('cdx2')

    releaseTurn()
    await waitForRunTerminal(ctx, rCodex1.runId)
    const sentCodexInput = codexInputs[0] as Array<{ type: string; path?: string }>
    expect(sentCodexInput[0].type).toBe('text')
    expect(sentCodexInput[1].type).toBe('localImage')
    expect(sentCodexInput[1].path).toContain('cdx1.png')

    // Verify ACP fallback (promptCapabilities.image: false) in a clean runtime context
    const envNoImg = await createAgentEnv()
    const cfgNoImg = await envNoImg.agent.getConfig()
    await envNoImg.agent.updateConfig({
      externalRuntimes: {
        ...cfgNoImg.externalRuntimes,
        opencode: { ...cfgNoImg.externalRuntimes.opencode, enabled: true },
      },
    })
    const fallbackPrompts: unknown[] = []
    envNoImg.agent.setAcpConnectionFactoryForTesting(async (_rt, _cfg, handlers: AcpHandlers) => ({
      pid: 1003,
      async request(method: string, params: unknown) {
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentCapabilities: { promptCapabilities: { image: false } },
          } as never
        }
        if (method === 'session/new') return { sessionId: 'acp-noimg-1' } as never
        if (method === 'session/prompt') {
          fallbackPrompts.push((params as { prompt: unknown[] }).prompt)
          handlers.onSessionUpdate({
            sessionId: 'acp-noimg-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
          } as never)
          return { stopReason: 'end_turn' } as never
        }
        return {} as never
      },
      async notify() {},
      close() {},
      isAlive: () => true,
    }))
    const noImgSes = await envNoImg.agent.createSession({ runtimeId: 'opencode' })
    const rNoImg = await envNoImg.agent.sendMessage({
      sessionId: noImgSes.id,
      prompt: '看看',
      attachments: [makeImageInput('noimg1', 'fallback.png')],
    })
    await waitForRunTerminal(envNoImg.ctx, rNoImg.runId)
    const sentFallback = fallbackPrompts[0] as Array<{ type: string; text?: string }>
    expect(sentFallback).toHaveLength(1)
    expect(sentFallback[0].type).toBe('text')
    expect(sentFallback[0].text).toContain('[附带图片: fallback.png (image/png) ->')
    expect(sentFallback[0].text).toContain('noimg1.png')
  })

  it('5) renders image picker button in AgentPanel and image grids without empty text bubbles in ConversationStream SSR', async () => {
    const panelPath: string = '../packages/builtin-plugins/src/plugin-agent/AgentPanel'
    const streamPath: string = '../packages/builtin-plugins/src/plugin-agent/ConversationStream'
    const i18nPath: string = '../packages/builtin-plugins/src/i18n.tsx'
    const [{ AgentPanel }, { ConversationStream }, { I18nProvider }] = await Promise.all([
      import(panelPath) as Promise<{ AgentPanel: React.FC<Record<string, unknown>> }>,
      import(streamPath) as Promise<{ ConversationStream: React.FC<Record<string, unknown>> }>,
      import(i18nPath) as Promise<{
        I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
      }>,
    ])

    const panelHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentPanel, {
          rpc: { invoke: async () => null, on: () => () => undefined },
          active: true,
          onClose: () => undefined,
        })
      )
    )
    expect(panelHtml).toContain('data-composer-image-trigger="true"')

    const dataUrl = `data:image/png;base64,${PNG_1X1.toString('base64')}`
    const messages: AgentSessionMessage[] = [
      {
        id: 'u-img-only',
        role: 'user',
        content: '',
        attachments: [
          {
            id: 'att-1',
            kind: 'image',
            name: 'only.png',
            mimeType: 'image/png',
            sizeBytes: PNG_1X1.length,
            relativePath: 'attachments/ses/att-1.png',
          },
        ],
        createdAt: Date.now() - 2000,
      },
    ]
    const streamHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ConversationStream, {
          activeSessionId: 'ses-1',
          messages,
          draft: null,
          pendingUserMessage: {
            id: 'p-img',
            content: '',
            attachments: [{ id: 'p-att', name: 'pending.png', dataUrl }],
            createdAt: Date.now(),
          },
          starterPrompts: [],
          onSelectStarterPrompt: () => undefined,
          getCachedAttachmentUrl: (_s: string, id: string) =>
            id === 'att-1' ? dataUrl : undefined,
          errorBanner: null,
          onFallbackToBuiltin: () => undefined,
          scrollEndRef: { current: null },
        })
      )
    )
    expect(streamHtml).toContain('data-message-image-id="att-1"')
    expect(streamHtml).toContain('data-message-image-id="p-att"')
    expect(streamHtml).not.toContain('desk-user-bubble')

    const dedupedHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ConversationStream, {
          activeSessionId: 'ses-1',
          messages,
          draft: null,
          pendingUserMessage: {
            id: 'p-img-dup',
            content: '',
            attachments: [{ id: 'att-1', name: 'only.png', dataUrl }],
            createdAt: Date.now(),
          },
          starterPrompts: [],
          onSelectStarterPrompt: () => undefined,
          getCachedAttachmentUrl: (_s: string, id: string) =>
            id === 'att-1' ? dataUrl : undefined,
          errorBanner: null,
          onFallbackToBuiltin: () => undefined,
          scrollEndRef: { current: null },
        })
      )
    )
    expect(dedupedHtml.match(/data-message-image-id="att-1"/g) ?? []).toHaveLength(1)
  })
})
