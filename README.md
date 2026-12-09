# control-aire-back

Backend de **Frío** ([control-aire](https://github.com/luciano130605/control-aire)): casas compartidas, sincronización en vivo entre celulares y puente con el ESP32.

Node 22 · TypeScript · Fastify · WebSocket · Zod · Vitest.

## Scripts

```bash
npm install
npm run dev        # http://localhost:8080 con recarga
npm test           # tests de API, permisos y tiempo real
npm run build && npm start
```

## Variables de entorno

| Variable | Default | Para qué |
| --- | --- | --- |
| `PORT` | `8080` | Puerto HTTP |
| `CORS_ORIGIN` | `*` | Orígenes permitidos, separados por coma (ej. `https://controlaire.lucianodelapena.com`) |
| `DATA_FILE` | — | Archivo JSON donde se guardan las casas. Sin él, todo vive en memoria. En Docker: `/data/homes.json` (montá un volumen en `/data`). |

## API

Autenticación: `Authorization: Bearer <token del miembro>`.

| Método | Ruta | Permiso | Qué hace |
| --- | --- | --- | --- |
| GET | `/health` | — | Estado del servidor |
| POST | `/api/homes` | — | Crea una casa `{ ownerName }` → token del dueño y `deviceKey` del ESP32 |
| GET | `/api/homes/:id` | ver | Estado, versión y miembros |
| PUT | `/api/homes/:id/state` | controlar | Guarda el estado `{ state, baseVersion? }` (409 si quedó viejo) |
| GET | `/api/homes/:id/members` | ver | Miembros (y, para el dueño, invitaciones pendientes) |
| POST | `/api/homes/:id/invites` | dueño | Crea una invitación `{ name, role: control|view }` (un uso, 7 días) |
| DELETE | `/api/homes/:id/invites/:code` | dueño | Cancela una invitación |
| POST | `/api/invites/:code/accept` | — | Entra a la casa `{ name }` → token del miembro y estado |
| PATCH | `/api/homes/:id/members/:mid` | dueño | Cambia el permiso `{ role }` |
| DELETE | `/api/homes/:id/members/:mid` | dueño | Saca a alguien (se le corta la conexión al instante) |

### Tiempo real

- **App**: `wss://…/ws?home=ID&token=TOKEN`. Recibe `state`, `members`, `reading`, `device`. Manda `{type:"command", roomId, command}`.
- **ESP32**: `wss://…/device?home=ID&key=DEVICE_KEY`. Recibe `command`. Manda `{type:"reading", roomId, temp, hum}`.

## Deploy en Northflank

1. **Create service → Combined service** con este repo, rama `main`, build **Dockerfile** (`/Dockerfile`).
2. Puerto `8080` HTTP público.
3. Variables: `CORS_ORIGIN=https://controlaire.lucianodelapena.com`.
4. (Opcional, recomendado) **Volumes**: montar uno en `/data` para que las casas sobrevivan a los redeploys.
5. Health check: HTTP `GET /health` en el puerto 8080.
6. Dominio: agregá `api.controlaire.lucianodelapena.com` en *Domains* y creá en el DNS el `CNAME` que te indique Northflank.
