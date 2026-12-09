import { buildServer } from './server.js'
import { Store } from './store.js'

const port = Number(process.env.PORT ?? 8080)
const host = process.env.HOST ?? '0.0.0.0'

const app = await buildServer({
  store: new Store(process.env.DATA_FILE),
  corsOrigin: process.env.CORS_ORIGIN ?? '*',
  logger: true,
})

await app.listen({ port, host })

// apagado prolijo (Northflank manda SIGTERM al redeployar)
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    void app.close().then(() => process.exit(0))
  })
}
