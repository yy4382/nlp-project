import { mkdir } from 'node:fs/promises'
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent'
import { insideExisting, insideWrite, piProfilePath } from './workspace.ts'

const deepseekDefault = 'deepseek/deepseek-flash'

export async function loadPaperModels(workspace: string, env: NodeJS.ProcessEnv = process.env) {
  await mkdir(await insideWrite(workspace, piProfilePath), { recursive: true, mode: 0o700 })
  const agentDir = await insideExisting(workspace, piProfilePath)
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
