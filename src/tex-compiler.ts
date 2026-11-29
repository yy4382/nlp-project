import { constants } from 'node:fs'
import { access, readdir, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'

export type TexCompiler =
  | { kind: 'docker'; image: string }
  | { kind: 'local'; xelatex: string; latexmk?: string; path: string }

async function executable(file: string) {
  try {
    await access(file, constants.X_OK)
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

async function texLiveDirectories() {
  const root = '/usr/local/texlive'
  const linuxArchitectures: Partial<Record<NodeJS.Architecture, string>> = {
    x64: 'x86_64-linux', arm64: 'aarch64-linux', ia32: 'i386-linux',
  }
  const platform = process.platform === 'darwin' ? 'universal-darwin' : linuxArchitectures[process.arch]
  if (!platform) return []
  const releases = await readdir(root).catch(() => [])
  return releases.filter(name => /^\d{4}(?:basic)?$/.test(name)).sort().reverse()
    .map(name => join(root, name, 'bin', platform))
}

export async function resolveTexCompiler(): Promise<TexCompiler | undefined> {
  const image = process.env.PAPER_AGENT_TEX_IMAGE
  if (image) return { kind: 'docker', image }
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) return

  const path = [...new Set([
    ...(process.env.PATH ?? '').split(delimiter).filter(dir => isAbsolute(dir)),
    ...(process.platform === 'darwin' ? ['/Library/TeX/texbin'] : []),
    ...(process.platform === 'win32' ? [] : ['/usr/local/bin', '/usr/bin', '/bin', ...await texLiveDirectories()]),
  ])]
  async function find(command: string) {
    for (const dir of path) {
      const file = join(dir, process.platform === 'win32' ? command + '.exe' : command)
      if (await executable(file)) return file
    }
  }
  const [xelatex, latexmk] = await Promise.all([find('xelatex'), find('latexmk')])
  if (xelatex) return { kind: 'local', xelatex, latexmk, path: path.join(delimiter) }
}
