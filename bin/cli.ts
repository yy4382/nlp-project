import { spawn } from 'node:child_process'
import { parseArgs } from 'node:util'
import type { FrontendSetup } from '../src/server.ts'

const defaultPort = 7367

const help = `Usage: paper-translate [options]

Opens a local Paper Studio powered by Pi Coding Agent.
Your browser remembers the last selected workspace.

  --workspace <path>  Select the workspace before launch
  --port <number>     Bind to a loopback port (default: ${defaultPort})
  --no-open           Print the URL without opening a browser
  --help, -h          Show help
`

async function main(frontend?: FrontendSetup) {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' },
    workspace: { type: 'string' },
    port: { type: 'string' },
    'no-open': { type: 'boolean' },
  } })
  if (values.help) {
    console.log(help)
    return
  }
  const port = Number(values.port ?? defaultPort)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口应为 0 到 65535。')
  const { launchStudio } = await import('../src/server.ts')
  const studio = await launchStudio({ port, workspace: values.workspace, frontend })
  console.log('Paper Studio  ' + studio.url)
  if (values['no-open'] || process.platform === 'win32') return
  const browser = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [studio.url], {
    stdio: 'ignore',
  })
  browser.on('error', () => {})
}

export function runCli(frontend?: FrontendSetup) {
  void main(frontend).catch(error => {
    console.error('paper-translate: ' + (error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
  })
}
