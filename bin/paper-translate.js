#!/usr/bin/env node
import { open, unlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { prepareDocument } from '../src/document.js'
import { createModel } from '../src/model.js'
import { translateDocument } from '../src/workflow.js'

const help = `Usage: paper-translate <arXiv ID | URL | file> [options]

  --out, -o <path>       Markdown output (default: paper.zh.md)
  --selector <css>       Override the HTML article selector
  --help, -h             Show help

The report is saved alongside the translation as *.review.json.
Credentials: DEEPSEEK_API_KEY or PAPER_TRANSLATE_API_KEY.
`

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      out: { type: 'string', short: 'o', default: 'paper.zh.md' },
      selector: { type: 'string' },
    },
  })
  if (values.help) {
    console.log(help)
    return
  }
  if (positionals.length !== 1) throw new Error('需要一个输入。使用 --help 查看用法。')
  if (!/\.md$/i.test(values.out)) throw new Error('--out 必须以 .md 结尾。')

  const model = createModel()
  const outputPath = resolve(values.out)
  const reportPath = outputPath.replace(/\.md$/i, '.review.json')
  const outputs = new Map()
  try {
    for (const path of [outputPath, reportPath]) {
      outputs.set(path, await open(path, 'wx'))
    }
    const document = await prepareDocument(positionals[0], values.selector)
    const report = await translateDocument(document, model, message => console.error(message))
    await outputs.get(outputPath).writeFile(document.render())
    await outputs.get(reportPath).writeFile(JSON.stringify(report, null, 2) + '\n')
    for (const file of outputs.values()) await file.close()
    console.log(outputPath)
    console.log(reportPath)
    if (report.counts.pending) {
      console.error(`${report.counts.pending} 个待处理片段保留了原文。`)
      process.exitCode = 2
    }
  } catch (error) {
    await Promise.allSettled([...outputs].map(async ([path, file]) => {
      await file.close()
      await unlink(path)
    }))
    if (error.code === 'EEXIST') throw new Error(`输出文件已存在：${error.path}`)
    throw error
  }
}

main().catch(error => {
  console.error(`paper-translate: ${error.message}`)
  process.exitCode = 1
})
