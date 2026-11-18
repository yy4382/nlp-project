import { constants } from 'node:fs'
import { access, readdir, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'

export type TexCompiler =
  | { kind: 'docker'; image: string }
  | { kind: 'local'; latexmk: string; path: string }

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
  if (process.platform !== 'darwin' && process.platform !== 'linux') return

  const systemPath = [...new Set([
    ...(process.env.PATH ?? '').split(delimiter).filter(dir => isAbsolute(dir)),
    '/usr/local/bin', '/usr/bin', '/bin',
  ])]
  async function find(command: string) {
    for (const dir of systemPath) {
      const file = join(dir, command)
      if (await executable(file)) return file
    }
  }
  const [latexmk, xelatex] = await Promise.all([find('latexmk'), find('xelatex')])
  if (latexmk && xelatex) return { kind: 'local', latexmk, path: systemPath.join(delimiter) }

  const standalone = [
    ...(process.platform === 'darwin' ? ['/Library/TeX/texbin'] : []),
    ...await texLiveDirectories(),
  ]
  for (const dir of standalone) {
    const latexmk = join(dir, 'latexmk')
    if (await executable(latexmk) && await executable(join(dir, 'xelatex'))) {
      return { kind: 'local', latexmk, path: [dir, ...systemPath].join(delimiter) }
    }
  }
}
