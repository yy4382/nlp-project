import { mkdir } from 'node:fs/promises'
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent'
import { insideWrite, piProfilePath } from './workspace.ts'

const deepseekDefault = 'deepseek/deepseek-flash'

export interface MeteredPaperModel {
  jobId: string
  /** Unix seconds used as SOURCE_DATE_EPOCH so rebuilt compile logs match. */
  sourceDate?: number
  /** Evaluation hook after each translator task, for example to stop at the first draft. */
  afterTranslatorTask?: (cwd: string) => Promise<void>
  baseUrl: string
  token: string
  model: string
  contextWindow?: number
  maxOutputTokens?: number
}

export async function loadMeteredPaperModels(workspace: string, relay: MeteredPaperModel) {
  const url = new URL(relay.baseUrl)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/v1' ||
      url.username || url.password || url.search || url.hash) throw new Error('计量模型需要本机代理。')
  const agentDir = await insideWrite(workspace, piProfilePath)
  await mkdir(agentDir, { recursive: true, mode: 0o700 })
  const runtime = await ModelRuntime.create({
    authPath: await insideWrite(agentDir, 'metered-auth.json'), modelsPath: null, refreshOnCreate: false,
    modelsStorePath: await insideWrite(agentDir, 'metered-models-store.json'),
  })
  runtime.registerProvider('paper-eval', {
    api: 'openai-completions', baseUrl: relay.baseUrl, apiKey: relay.token,
    models: [{ id: relay.model, name: relay.model, input: ['text'], reasoning: false,
      contextWindow: relay.contextWindow ?? 262_144, maxTokens: relay.maxOutputTokens ?? 16_384,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  })
  const model = runtime.getModel('paper-eval', relay.model)
  if (!model) throw new Error('无法初始化计量模型。')
  return { agentDir, runtime, lead: model, translator: model }
}

export async function loadPaperModels(workspace: string, env: NodeJS.ProcessEnv = process.env) {
  const agentDir = await insideWrite(workspace, piProfilePath)
  await mkdir(agentDir, { recursive: true, mode: 0o700 })
  const [authPath, modelsPath, modelsStorePath] = await Promise.all([
    insideWrite(agentDir, 'auth.json'), insideWrite(agentDir, 'models.json'), insideWrite(agentDir, 'models-store.json'),
    insideWrite(agentDir, 'settings.json'),
  ])
  const runtime = await ModelRuntime.create({
    authPath, modelsPath, modelsStorePath,
  })
  const settings = SettingsManager.create(agentDir, agentDir, { projectTrusted: false })
  const deepseekKey = env.DEEPSEEK_API_KEY?.trim()
  if (deepseekKey) await runtime.setRuntimeApiKey('deepseek', deepseekKey)
  const provider = settings.getDefaultProvider()
  const model = settings.getDefaultModel()
  const profileModel = provider && model ? provider + '/' + model : undefined
  const coordinator = env.PAPER_AGENT_COORDINATOR_MODEL || (deepseekKey ? deepseekDefault : profileModel) || deepseekDefault

  function choose(selection: string) {
    const slash = selection.indexOf('/')
    if (slash < 1) throw new Error('模型需要使用 provider/model-id 格式：' + selection)
    const selected = runtime.getModel(selection.slice(0, slash), selection.slice(slash + 1))
    if (!selected) throw new Error('Paper Studio 的 Pi 模型未找到：' + selection)
    if (!runtime.hasConfiguredAuth(selected.provider)) {
      throw new Error(selected.provider === 'deepseek'
        ? '请设置 DEEPSEEK_API_KEY，或在 Paper Studio 的独立 Pi 配置中设置模型凭据。'
        : 'Paper Studio 的 Pi 配置缺少此模型的凭据：' + selection)
    }
    return selected
  }

  const lead = choose(coordinator)
  const translator = env.PAPER_AGENT_TRANSLATOR_MODEL ? choose(env.PAPER_AGENT_TRANSLATOR_MODEL) : lead
  return { agentDir, runtime, lead, translator }
}
