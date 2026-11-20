import middie from '@fastify/middie'
import { createServer } from 'vite'
import { runCli } from './cli.ts'

runCli(async app => {
  await app.register(middie)
  const vite = await createServer({
    configLoader: 'native',
    server: { middlewareMode: true, ws: { server: app.server } },
  })
  app.use((request, response, next) => {
    if (request.url?.startsWith('/api/')) return next()
    vite.middlewares(request, response, next)
  })
  app.addHook('onClose', async () => { await vite.close() })
})
