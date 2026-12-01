// @vitest-environment node
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { createTestHttpServer } from '@epic-web/test-server/http'

const server = setupServer()

beforeAll(() => {
  server.listen()
})

afterEach(() => {
  server.resetHandlers()
})

afterAll(() => {
  server.close()
})

test('exact handler takes priority over wildcard handler for the same path', async () => {
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.get('/resource', () => new Response('real', { status: 200 }))
      router.get('/resource/extra', () => new Response('real extra', { status: 200 }))
    },
  })

  server.use(
    http.get(httpServer.http.url('/resource/*').href, () => {
      return HttpResponse.json({ source: 'wildcard' })
    }),
    http.get(httpServer.http.url('/resource').href, () => {
      return HttpResponse.json({ source: 'exact' })
    }),
  )

  const response = await fetch(httpServer.http.url('/resource'))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ source: 'exact' })
})

test('one-shot handler fires only once, then falls through to exact handler', async () => {
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.get('/item', () => new Response('real', { status: 200 }))
    },
  })

  server.use(
    http.get(httpServer.http.url('/item').href, () => {
      return HttpResponse.json({ source: 'one-shot' })
    }, { once: true }),
    http.get(httpServer.http.url('/item').href, () => {
      return HttpResponse.json({ source: 'exact' })
    }),
  )

  const firstResponse = await fetch(httpServer.http.url('/item'))
  expect(firstResponse.status).toBe(200)
  expect(await firstResponse.json()).toEqual({ source: 'one-shot' })

  const secondResponse = await fetch(httpServer.http.url('/item'))
  expect(secondResponse.status).toBe(200)
  expect(await secondResponse.json()).toEqual({ source: 'exact' })
})

test('exact + wildcard + one-shot: correct priority order for the same path', async () => {
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.get('/data', () => new Response('real', { status: 200 }))
    },
  })

  server.use(
    http.get(httpServer.http.url('/data').href, () => {
      return HttpResponse.json({ source: 'one-shot' })
    }, { once: true }),
    http.get(httpServer.http.url('/data').href, () => {
      return HttpResponse.json({ source: 'exact' })
    }),
    http.get(httpServer.http.url('/*').href, () => {
      return HttpResponse.json({ source: 'wildcard' })
    }),
  )

  // First request: one-shot fires (same specificity as exact, preserves order)
  const first = await fetch(httpServer.http.url('/data'))
  expect(await first.json()).toEqual({ source: 'one-shot' })

  // Second request: one-shot exhausted, exact fires
  const second = await fetch(httpServer.http.url('/data'))
  expect(await second.json()).toEqual({ source: 'exact' })

  // Third request: exact still fires, wildcard never reached for this path
  const third = await fetch(httpServer.http.url('/data'))
  expect(await third.json()).toEqual({ source: 'exact' })

  // Request to a different path: wildcard matches
  const other = await fetch(httpServer.http.url('/other'))
  expect(await other.json()).toEqual({ source: 'wildcard' })
})

test('unmatched request passes through to the real network', async () => {
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.get('/known', () => new Response('real-known', { status: 200 }))
    },
  })

  server.use(
    http.get(httpServer.http.url('/known').href, () => {
      return HttpResponse.json({ source: 'exact' })
    }),
  )

  // This path has no handler — should passthrough
  const response = await fetch(httpServer.http.url('/unknown'))
  expect(response.status).toBe(404)
})

test('runtime handler added via use() takes priority over initial handlers', async () => {
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.get('/task', () => new Response('real', { status: 200 }))
    },
  })

  server.use(
    http.get(httpServer.http.url('/task').href, () => {
      return HttpResponse.json({ source: 'initial-exact' })
    }),
  )

  // Verify initial handler works
  const first = await fetch(httpServer.http.url('/task'))
  expect(await first.json()).toEqual({ source: 'initial-exact' })

  // Add a runtime override via use()
  server.use(
    http.get(httpServer.http.url('/task').href, () => {
      return HttpResponse.json({ source: 'runtime-override' })
    }),
  )

  const second = await fetch(httpServer.http.url('/task'))
  expect(await second.json()).toEqual({ source: 'runtime-override' })
})

test('runtime handler removed via resetHandlers() restores original behavior', async () => {
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.get('/task', () => new Response('real', { status: 200 }))
    },
  })

  server.use(
    http.get(httpServer.http.url('/task').href, () => {
      return HttpResponse.json({ source: 'initial' })
    }),
  )

  // Add and then reset
  server.use(
    http.get(httpServer.http.url('/task').href, () => {
      return HttpResponse.json({ source: 'runtime' })
    }),
  )

  const runtimeResponse = await fetch(httpServer.http.url('/task'))
  expect(await runtimeResponse.json()).toEqual({ source: 'runtime' })

  server.resetHandlers()

  const afterReset = await fetch(httpServer.http.url('/task'))
  expect(await afterReset.json()).toEqual({ source: 'initial' })
})

test('one-shot runtime override fires once, then initial handler resumes', async () => {
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.get('/item', () => new Response('real', { status: 200 }))
    },
  })

  server.use(
    http.get(httpServer.http.url('/item').href, () => {
      return HttpResponse.json({ source: 'initial' })
    }),
  )

  server.use(
    http.get(httpServer.http.url('/item').href, () => {
      return HttpResponse.json({ source: 'one-shot-override' })
    }, { once: true }),
  )

  const first = await fetch(httpServer.http.url('/item'))
  expect(await first.json()).toEqual({ source: 'one-shot-override' })

  const second = await fetch(httpServer.http.url('/item'))
  expect(await second.json()).toEqual({ source: 'initial' })
})
