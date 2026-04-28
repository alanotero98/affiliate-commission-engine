# Affiliate & Commission Engine — Shopify App MVP

App de afiliados para Shopify que permite a los comerciantes crear campañas, rastrear ventas via enlaces de afiliados y cobrar automáticamente una comisión del 5% por cada venta referida a través de la Billing API de Shopify.

---

## Flujo completo

```
1. Cliente llega via ?ref=CODIGO
         ↓
2. Theme Extension captura el ref y lo persiste como cart attribute (_affiliate_ref)
         ↓
3. Cliente completa el checkout
         ↓
4. Web Pixel escucha checkout_completed, lee _affiliate_ref,
   hace POST a /api/conversion
         ↓
5. Backend valida el shop (instalación conocida) y el afiliado,
   calcula comisiones, guarda la conversión con idempotencia
   garantizada via @@unique([shop, orderId])
         ↓
6. Crea UsageRecord en Shopify Billing API → el comerciante
   ve el cargo en su factura de Shopify
```

---

## Stack

| Capa | Tecnología |
|------|-----------|
| Framework | React Router v7 (template oficial Shopify 2026) |
| Lenguaje | TypeScript |
| UI | Shopify Polaris Web Components + App Bridge |
| Base de datos | SQLite + Prisma ORM (dev) / PostgreSQL (prod) |
| Auth | Shopify OAuth via `@shopify/shopify-app-react-router` |
| Billing | Shopify Billing GraphQL API — UsageRecord con cappedAmount |
| Tracking | Web Pixel Extension (`checkout_completed`) |

---

## Estructura del proyecto

```
affiliate-commission-engine/
├── app/
│   ├── routes/
│   │   ├── app.tsx                      # Layout: App Bridge, suscripción billing
│   │   ├── app._index.tsx               # Dashboard: métricas + simulador de conversión
│   │   ├── app.affiliates.tsx           # CRUD de afiliados
│   │   ├── api.conversion.tsx           # Endpoint público — recibe POST del Web Pixel
│   │   ├── auth.$.tsx                   # OAuth callback
│   │   ├── webhooks.app.uninstalled.tsx
│   │   ├── webhooks.app.scopes_update.tsx
│   │   └── webhooks.orders.paid.tsx     # Handler listo (bloqueado en dev, activo en prod)
│   ├── shopify.server.ts                # Config OAuth, afterAuth, pixel registration
│   └── db.server.ts                     # Singleton Prisma
├── extensions/
│   ├── affiliate-pixel/                 # Web Pixel Extension (checkout_completed)
│   │   └── src/index.js
│   └── affiliate-storefront/            # Theme Extension (?ref= → cart attribute)
│       └── assets/affiliate-ref.js
├── prisma/
│   └── schema.prisma
└── shopify.app.toml
```

---

## Instalación y ejecución local

```bash
git clone "https://github.com/alanotero98/affiliate-commission-engine.git"
cd affiliate-commission-engine
npm install
npm run dev        # migra la DB, abre tunnel y registra la app en Partners automáticamente
```

Al abrir el admin por primera vez, `afterAuth` crea la suscripción de billing y registra el Web Pixel con la URL del tunnel actual. No hay pasos manuales adicionales.

---

## Schema de base de datos

```prisma
model Affiliate {
  id             String       @id @default(cuid())
  shop           String
  code           String                        // identificador único: ?ref=CODIGO
  name           String
  email          String?
  commissionRate Float        @default(0.10)   // % configurable por el merchant
  isActive       Boolean      @default(true)
  conversions    Conversion[]
  @@unique([shop, code])
}

model Conversion {
  id              String    @id @default(cuid())
  shop            String
  affiliateId     String
  affiliate       Affiliate @relation(...)
  orderId         String
  orderTotal      Float
  appCommission   Float                        // 5% fijo
  affiliatePayout Float                        // % variable del afiliado
  usageRecordId   String?                      // null si billing falló — permite reintento
  processedAt     DateTime  @default(now())
  @@unique([shop, orderId])                    // clave de idempotencia
}

model Shop {
  id             String   @id @default(cuid())
  shop           String   @unique
  subscriptionId String?
  lineItemId     String?
  installedAt    DateTime @default(now())
}
```

---

## Decisiones de arquitectura

### Por qué React Router v7 (Remix)

Es el template oficial de Shopify para 2026 y el que mejor integra el ciclo request/response con el modelo de autenticación OAuth de Shopify. Loaders y actions corren en el servidor sin boilerplate adicional — la sesión se verifica en cada request con una sola línea.

**Alternativas consideradas:**

- **Next.js + App Router**: viable, pero requiere adaptadores adicionales para el SDK de Shopify y el modelo de API Routes no se alinea tan naturalmente con el patrón loader/action que Shopify espera.
- **Express puro**: descartado porque requiere construir manualmente todo el middleware de OAuth, sesión y CSRF que React Router ya incluye via el SDK oficial.
- **Remix standalone**: React Router v7 es Remix — son el mismo framework desde la fusión en 2024.

### Web Pixel vs ScriptTags

ScriptTags fue deprecado por Shopify en 2025 y será eliminado. El Web Pixel es la única alternativa viable para tracking en checkout. Diferencias clave:

| | ScriptTags (legacy) | Web Pixel |
|--|--|--|
| Acceso al DOM | Sí | No (sandbox aislado) |
| Acceso al checkout | No | Sí (via eventos) |
| Soporte futuro | Deprecado | Activo |
| Contexto de ejecución | Página del merchant | Sandbox de Shopify |

### Alternativas consideradas para captura del ref

**localStorage**: descartado porque el checkout de Shopify corre en `checkout.shopify.com`, dominio diferente al de la tienda — localStorage no es accesible cross-domain.

**Cookie de primera parte**: descartado por las mismas restricciones de dominio en el checkout, y por las implicaciones de privacidad en Safari/Firefox (ITP).

**Cart attribute (implementado)**: el dato se persiste como `_affiliate_ref` en los atributos del carrito via Ajax API. Esto lo hace disponible en el evento `checkout_completed` bajo `checkout.customAttributes`, sobrevive al cambio de dominio y no depende de storage del browser.

### Asincronía e idempotencia en billing

El flujo de conversión tiene dos pasos que pueden fallar de forma independiente:

```
POST /api/conversion
  ├─ 1. prisma.conversion.create()     → puede fallar (DB)
  └─ 2. appUsageRecordCreate (GraphQL) → puede fallar (red, throttling)
```

**Garantía de idempotencia:** el `@@unique([shop, orderId])` en Conversion hace que el paso 1 sea atómico e idempotente. Si el pixel reintenta el POST (por timeout o error de red), la segunda inserción lanza un error `P2002` que el endpoint captura y responde `200 Already processed` — sin duplicar el cargo de billing.

**Resiliencia del paso 2:** si la creación del UsageRecord falla (Shopify down, throttling agotado tras 3 reintentos), la conversión igual queda registrada en la DB con `usageRecordId = null`. El campo nulo actúa como señal de reintento: en producción, un job periódico puede buscar `Conversion.where(usageRecordId: null)` y reintentar el cargo. Esto desacopla el registro del evento del cobro, evitando que un problema transitorio de la Billing API pierda la conversión.

**Throttling de GraphQL:** implementado con retry y backoff exponencial calculado desde `extensions.cost.throttleStatus` de la respuesta de Shopify, no hardcoded:

```typescript
const waitMs = Math.max(1000, ((100 - available) / restoreRate) * 1000) * Math.pow(2, attempt);
```

### Alta concurrencia — Black Friday con 1000+ tiendas

El MVP usa SQLite y procesamiento síncrono, lo que es correcto para demostrar el flujo. Para producción a escala:

**Problema:** en un Black Friday con 1000 tiendas y picos de miles de checkouts por minuto, el endpoint `/api/conversion` procesaría el UsageRecord de Shopify de forma síncrona — cada request tarda ~500ms en esperar la respuesta de GraphQL de Shopify. Con 5000 requests/minuto, esto satura los workers del servidor.

**Solución arquitectónica:**

```
POST /api/conversion
  ├─ 1. Validar shop + afiliado
  ├─ 2. INSERT en Conversion (atómico, < 10ms)
  ├─ 3. Publicar mensaje en queue (BullMQ / SQS)
  └─ 4. Responder 202 Accepted

Worker (proceso separado):
  ├─ Consume mensaje de la queue
  ├─ Crea UsageRecord en Shopify (con retry)
  └─ UPDATE Conversion.usageRecordId
```

Ventajas: el endpoint responde en < 20ms, el procesamiento de billing es asíncrono y tolerante a fallos, y los workers pueden escalar horizontalmente de forma independiente al servidor web.

---

## Sustentación de base de datos

### Justificación del schema actual

**`@@unique([shop, orderId])`** en Conversion es la pieza más importante del schema. Garantiza que ante cualquier retry del pixel (timeout, error de red, usuario que cierra el browser durante el checkout), la conversión solo se procesa una vez. El manejo del error `P2002` en el endpoint cierra el ciclo sin exponer el error al cliente.

**`@@unique([shop, code])`** en Affiliate previene códigos duplicados dentro de la misma tienda a nivel de DB, como segunda línea de defensa además de la validación en el action.

**`usageRecordId String?`** en Conversion es intencional: permite distinguir entre "conversión procesada y cobrada" y "conversión procesada pero billing pendiente", habilitando reintentos selectivos.

### Índices para producción

En PostgreSQL, agregar los siguientes índices al migrar:

```sql
-- Consultas del dashboard (filtra por shop, ordena por fecha)
CREATE INDEX idx_conversion_shop_processed ON "Conversion"(shop, "processedAt" DESC);

-- Reintentos de billing (busca conversiones sin UsageRecord)
CREATE INDEX idx_conversion_pending_billing ON "Conversion"(shop) WHERE "usageRecordId" IS NULL;

-- Lookup de afiliado en el endpoint de conversión (hot path)
CREATE INDEX idx_affiliate_shop_code ON "Affiliate"(shop, code) WHERE "isActive" = true;
```

### Particionamiento para millones de eventos

Con 1000 tiendas procesando 100 conversiones/día, en un año la tabla Conversion tiene ~36 millones de filas. Estrategia:

**Particionamiento por rango de fecha** (`processedAt`): las consultas del dashboard siempre filtran por período de tiempo — las particiones mensuales hacen que el planner de PostgreSQL escanee solo la partición relevante en vez de la tabla completa.

**Archivado:** conversiones con más de 12 meses pueden moverse a una tabla `ConversionArchive` o a storage frío (S3 + Parquet + Athena), dejando la tabla activa < 5M filas.

**Read replicas:** las consultas del dashboard son read-only — una read replica elimina contención con las escrituras del endpoint de conversión.

### Consistencia entre reporte del pixel y cargo de facturación

El riesgo de inconsistencia ocurre cuando el paso 1 (DB write) tiene éxito pero el paso 2 (Shopify GraphQL) falla permanentemente. La estrategia implementada:

1. **La conversión siempre se registra** — el `usageRecordId` queda en `null`
2. **Job de reconciliación** (producción): corre cada hora, busca `Conversion WHERE usageRecordId IS NULL AND processedAt < NOW() - INTERVAL '5 minutes'`, y reintenta el UsageRecord
3. **Alerta de monitoreo**: si `COUNT(usageRecordId IS NULL) / COUNT(*)` supera el 5% en una ventana de 1 hora, alerta a oncall — puede indicar que la Billing API de Shopify tiene un incidente

Esta estrategia garantiza _eventual consistency_: el cargo puede llegar con minutos de retraso, pero nunca se pierde.

---

## Seguridad

### Validación de shop en /api/conversion

El endpoint público que recibe el pixel no usa autenticación OAuth (los pixels corren en el browser del cliente, no en el admin). La seguridad se implementa en capas:

1. **Shop conocido:** se verifica que el `shop` del payload exista en la tabla `Shop` antes de cualquier otra operación. Requests de shops desconocidos reciben `401 Unauthorized`. Esto previene que actores externos envíen conversiones falsas apuntando a afiliados de tiendas aleatorias.
2. **Afiliado activo:** doble validación — el afiliado debe existir Y estar activo en esa tienda específica.
3. **Sanitización del ref:** la Theme Extension filtra el parámetro `?ref=` a solo `[a-zA-Z0-9_-]`, máximo 64 caracteres, antes de persistirlo.
4. **Idempotencia como defensa:** el `@@unique([shop, orderId])` previene ataques de replay con el mismo `orderId`.

### Webhooks

Los endpoints de webhook usan `authenticate.webhook(request)` del SDK oficial de Shopify, que valida la firma HMAC-SHA256 del header `X-Shopify-Hmac-Sha256`. Requests sin firma válida retornan `401` antes de ejecutar cualquier lógica.

### GraphQL rate limiting

Implementado con retry y backoff exponencial usando los valores reales del throttle status de Shopify (no valores hardcoded):

```typescript
const waitMs = Math.max(1000, ((100 - available) / restoreRate) * 1000) * Math.pow(2, attempt);
```

---

## DevOps — Infraestructura

### Gestión de entornos

| Entorno | Infraestructura | Partner Dashboard | Base de datos |
|---------|----------------|------------------|---------------|
| **dev** | Local (`shopify app dev`) | App de desarrollo, dev store | SQLite local |
| **staging** | Fly.io (branch `staging`) | App separada, test stores | PostgreSQL (Supabase free tier) |
| **prod** | Fly.io (branch `main`) | App publicada | PostgreSQL (Supabase pro) |

Cada entorno tiene su propio `SHOPIFY_API_KEY` y `SHOPIFY_API_SECRET` — son aplicaciones distintas en el Partner Dashboard. Esto garantiza que un bug en staging nunca afecte tiendas reales y que las extensiones (pixel, theme) se puedan probar de forma aislada.

**En el Partner Dashboard**, se mantienen dos apps registradas: `affiliate-engine-staging` y `affiliate-engine-prod`. La app de dev no se registra formalmente — el CLI genera las credenciales automáticamente.

### Pipeline CI/CD (GitHub Actions)

```yaml
name: Deploy
on:
  push:
    branches: [main, staging]

jobs:
  validate:
    steps:
      - npx tsc --noEmit              # type check sin compilar
      - npx eslint .                  # lint
      - npx prisma validate           # schema válido
      - npx prisma migrate diff       # detecta migraciones pendientes sin aplicar

  test:
    steps:
      - npx vitest run                # unit + integration tests

  build:
    needs: [validate, test]
    steps:
      - npm run build                 # react-router build
      - docker build -t app:$SHA .    # imagen Docker tageada con el commit

  deploy:
    needs: build
    steps:
      - fly deploy --image app:$SHA   # deploy atómico con rollback automático en Fly.io
      - fly ssh console -C "npx prisma migrate deploy"  # migraciones en el servidor
      - curl --fail https://app-url/health              # health check post-deploy
      - # si falla el health check → fly deploy --image app:SHA_ANTERIOR
```

El deploy es atómico en Fly.io: si el health check falla, se revierte automáticamente a la imagen anterior. Las migraciones de Prisma corren **después** del deploy de código porque son aditivas (nunca destructivas en producción) — se agrega columnas y tablas, no se eliminan.

### Estrategia de despliegue

**Por qué Fly.io sobre Vercel/Lambda:**

React Router v7 corre como un servidor Node.js persistente. Las plataformas serverless (Vercel, Lambda) tienen cold starts que introducen latencia en el primer request de cada instancia, y limitaciones en conexiones de base de datos persistentes (Prisma usa connection pooling que funciona mejor con procesos long-running).

Fly.io provee VMs en múltiples regiones con IPs fijas, lo que permite configurar webhooks de Shopify con URLs estables sin depender de proxies.

**Docker:**

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --production
COPY . .
RUN npx prisma generate && npm run build
EXPOSE 3000
CMD ["npm", "run", "start"]
```

**Variables de entorno en producción:**

```env
SHOPIFY_API_KEY=...          # no es secreto — puede estar en el repo como placeholder
SHOPIFY_API_SECRET=...       # secreto — solo en Fly secrets / GitHub Secrets
DATABASE_URL=...             # secreto — PostgreSQL connection string
SCOPES=read_orders,read_customers
```

Los secretos se inyectan en runtime via `fly secrets set KEY=VALUE` (cifrados en reposo con AES-256). Nunca en el repositorio, nunca en el Dockerfile.

### Rotación de secretos

**`SHOPIFY_API_SECRET`**: se rota en el Partner Dashboard (genera nuevo secret) → se actualiza en Fly.io con `fly secrets set SHOPIFY_API_SECRET=nuevo` → se hace rolling deploy para que las instancias levanten con el nuevo valor. Shopify acepta el secret anterior durante un período de gracia, por lo que no hay downtime.

**`DATABASE_URL`**: se rota en Supabase → se actualiza en Fly secrets → rolling deploy. Las conexiones activas se cierran gracefully al completar sus requests en curso.

**Frecuencia recomendada**: cada 90 días o inmediatamente ante una filtración sospechosa.

### Health checks y monitoreo

**Endpoint `/health`** (a agregar en producción):

```typescript
// Verifica DB conectada y responde < 200ms
export async function loader() {
  await prisma.$queryRaw`SELECT 1`;
  return new Response("ok", { status: 200 });
}
```

**Métricas clave a monitorear (Fly Metrics / Grafana):**

| Métrica | Alerta si... |
|---------|-------------|
| P99 latencia `/api/conversion` | > 2000ms |
| `Conversion WHERE usageRecordId IS NULL` | > 5% del total en última hora |
| Errores 5xx en cualquier ruta | > 1% de requests |
| Conexiones activas a PostgreSQL | > 80% del pool |

**Fly.io health checks** reinician la instancia automáticamente si el endpoint `/health` retorna != 200 por más de 30 segundos.

---

## Limitación conocida en desarrollo local

El sandbox del checkout de Shopify aplica una CSP que bloquea fetches a dominios de tunnels temporales (`*.trycloudflare.com`). El Web Pixel no puede alcanzar el backend local.

**En producción no hay limitación** — el pixel apunta a una URL fija y permanente.

**Para desarrollo y demo**, el Dashboard incluye un simulador que ejecuta el mismo pipeline completo sin depender del pixel:

```
Dashboard → "Simular conversión" → validación + DB write + UsageRecord
```

Se intentaron alternativas:
- `orders/paid` webhook → bloqueado por Shopify hasta aprobación de "protected customer data" (restricción del App Store, no de dev stores, pero el TOML la activa igual)
- `runtime_context = "lax"` → valor no válido en la versión actual del SDK de Web Pixel
