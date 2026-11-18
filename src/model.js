export class InvalidResponse extends Error {}

export function createModel(env = process.env) {
  const base = (env.PAPER_TRANSLATE_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '')
  const key = env.PAPER_TRANSLATE_API_KEY || env.DEEPSEEK_API_KEY
  const endpoint = new URL(base + '/chat/completions')
  if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('模型 API 需要 HTTP(S) 地址。')
  if (!key && endpoint.hostname === 'api.deepseek.com') {
    throw new Error('请先设置 DEEPSEEK_API_KEY 或 PAPER_TRANSLATE_API_KEY。')
  }

  const models = {
    A: env.PAPER_TRANSLATE_MODEL_A || 'deepseek-flash',
    B: env.PAPER_TRANSLATE_MODEL_B || 'deepseek-flash',
  }
  const usage = { requests: 0, promptTokens: 0, completionTokens: 0 }

  async function complete(agent, prompt, task) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(key && { Authorization: 'Bearer ' + key }),
      },
      redirect: 'error',
      body: JSON.stringify({
        model: models[agent],
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: JSON.stringify(task) },
        ],
        response_format: { type: 'json_object' },
        ...(endpoint.hostname === 'api.deepseek.com' && { thinking: { type: 'disabled' } }),
        max_tokens: 4096,
      }),
      signal: AbortSignal.timeout(90_000),
    })

    if (!response.ok) throw new Error(`Agent ${agent} 模型请求失败（HTTP ${response.status}）。`)
    let result
    try {
      result = await response.json()
    } catch {
      throw new InvalidResponse('模型接口未返回有效的 JSON。')
    }
    usage.requests++
    usage.promptTokens += result.usage?.prompt_tokens ?? 0
    usage.completionTokens += result.usage?.completion_tokens ?? 0
    const choice = result.choices?.[0]
    if (choice?.finish_reason && choice.finish_reason !== 'stop') {
      throw new InvalidResponse('模型响应未正常结束。')
    }
    try {
      return JSON.parse(choice?.message?.content)
    } catch {
      throw new InvalidResponse('模型未返回有效的 JSON。')
    }
  }

  return { complete, models, usage }
}
