// @vitest-environment node
import { setTimeout } from 'node:timers/promises'
import { http, HttpResponse } from 'msw'
// Helper for creating resolvers (compatible with Node <22).
function resolvers<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

import { setupServer } from 'msw/node'

const server = setupServer()

beforeAll(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  server.listen()
})

afterEach(() => {
  vi.clearAllMocks()
  // Close if still enabled (some tests may have already closed).
  if (server.readyState === 1) {
    server.close()
  }
  // Reset handlers and restart for the next test.
  server.listen()
})

afterAll(() => {
  vi.restoreAllMocks()
  if (server.readyState === 1) {
    server.close()
  }
})

test('immediate close aborts a pending request with a 503', async () => {
  const handlerCalled = resolvers<void>()
  const neverResolve = resolvers<void>()

  server.use(
    http.get('http://localhost/immediate-close', async () => {
      handlerCalled.resolve()
      await neverResolve.promise
      return new Response('should not reach')
    }),
  )

  const responsePromise = fetch('http://localhost/immediate-close')
  await handlerCalled.promise

  server.close()

  const response = await responsePromise
  expect(response.status).toBe(503)
  expect(response.statusText).toBe('Service Unavailable')
})

test('immediate close aborts multiple pending requests', async () => {
  const neverResolve = resolvers<void>()

  server.use(
    http.get('http://localhost/multi-close', async () => {
      await neverResolve.promise
      return new Response('should not reach')
    }),
  )

  const promises = [
    fetch('http://localhost/multi-close'),
    fetch('http://localhost/multi-close'),
    fetch('http://localhost/multi-close'),
  ]

  await setTimeout(50)

  server.close()

  const responses = await Promise.all(promises)
  for (const response of responses) {
    expect(response.status).toBe(503)
  }
})

test('graceful close waits for pending requests to complete', async () => {
  const handlerGate = resolvers<void>()

  server.use(
    http.get('http://localhost/graceful-close', async () => {
      await handlerGate.promise
      return HttpResponse.text('graceful-response')
    }),
  )

  const responsePromise = fetch('http://localhost/graceful-close')
  await setTimeout(50)

  const closePromise = server.close({ graceful: true, timeout: 5000 })
  await setTimeout(50)

  expect(server.readyState).toBe(1)

  handlerGate.resolve()
  await closePromise

  const response = await responsePromise
  expect(response.status).toBe(200)
  await expect(response.text()).resolves.toBe('graceful-response')
})

test('graceful close times out and aborts remaining requests', async () => {
  const neverResolve = resolvers<void>()

  server.use(
    http.get('http://localhost/graceful-timeout', async () => {
      await neverResolve.promise
      return new Response('should not reach')
    }),
  )

  const responsePromise = fetch('http://localhost/graceful-timeout')
  await setTimeout(50)

  await server.close({ graceful: true, timeout: 200 })

  const response = await responsePromise
  expect(response.status).toBe(503)
})

test('restart after immediate close handles new requests', async () => {
  const neverResolve = resolvers<void>()

  server.use(
    http.get('http://localhost/restart-after-immediate', async () => {
      await neverResolve.promise
      return new Response('should not reach')
    }),
  )

  const oldResponsePromise = fetch('http://localhost/restart-after-immediate')
  await setTimeout(50)

  server.close()

  const oldResponse = await oldResponsePromise
  expect(oldResponse.status).toBe(503)

  // Restart with a different handler.
  server.listen()
  server.use(
    http.get('http://localhost/restart-after-immediate', () => {
      return HttpResponse.text('new-session')
    }),
  )

  const newResponse = await fetch('http://localhost/restart-after-immediate')
  expect(newResponse.status).toBe(200)
  await expect(newResponse.text()).resolves.toBe('new-session')
})

test('restart after graceful close handles new requests', async () => {
  const handlerGate = resolvers<void>()

  server.use(
    http.get('http://localhost/restart-after-graceful', async () => {
      await handlerGate.promise
      return HttpResponse.text('graceful-old')
    }),
  )

  const oldResponsePromise = fetch('http://localhost/restart-after-graceful')
  await setTimeout(50)

  const closePromise = server.close({ graceful: true, timeout: 5000 })
  handlerGate.resolve()
  await closePromise

  const oldResponse = await oldResponsePromise
  expect(oldResponse.status).toBe(200)
  await expect(oldResponse.text()).resolves.toBe('graceful-old')

  // Restart with a different handler.
  server.listen()
  server.use(
    http.get('http://localhost/restart-after-graceful', () => {
      return HttpResponse.text('new-session')
    }),
  )

  const newResponse = await fetch('http://localhost/restart-after-graceful')
  expect(newResponse.status).toBe(200)
  await expect(newResponse.text()).resolves.toBe('new-session')
})

test('events are not emitted for old requests after restart', async () => {
  const listener = vi.fn()
  server.events.on('request:start', listener)
  server.events.on('response:mocked', listener)

  const neverResolve = resolvers<void>()

  server.use(
    http.get('http://localhost/events-after-restart', async () => {
      await neverResolve.promise
      return new Response('should not reach')
    }),
  )

  const oldPromise = fetch('http://localhost/events-after-restart')
  await setTimeout(50)

  server.close()
  await oldPromise

  listener.mockClear()

  // Restart.
  server.listen()
  server.use(
    http.get('http://localhost/events-after-restart', () => {
      return HttpResponse.text('new-response')
    }),
  )

  await fetch('http://localhost/events-after-restart')

  const calls = listener.mock.calls
  expect(calls.length).toBe(2)
  expect(calls[0][0]).toBe('request:start')
  expect(calls[1][0]).toBe('response:mocked')
})

test('finalize cleanups run on immediate close', async () => {
  const cleanup = vi.fn()
  const neverResolve = resolvers<void>()

  server.use(
    http.get('http://localhost/cleanup-immediate', async ({ finalize }) => {
      finalize(cleanup)
      await neverResolve.promise
      return new Response('should not reach')
    }),
  )

  const responsePromise = fetch('http://localhost/cleanup-immediate')
  await setTimeout(50)

  server.close()

  await responsePromise
  await expect.poll(() => cleanup).toHaveBeenCalledOnce()
})

test('finalize cleanups run on graceful close', async () => {
  const cleanup = vi.fn()
  const handlerGate = resolvers<void>()

  server.use(
    http.get('http://localhost/cleanup-graceful', async ({ finalize }) => {
      finalize(cleanup)
      await handlerGate.promise
      return HttpResponse.text('done')
    }),
  )

  const responsePromise = fetch('http://localhost/cleanup-graceful')
  await setTimeout(50)

  const closePromise = server.close({ graceful: true, timeout: 5000 })
  handlerGate.resolve()
  await closePromise

  await responsePromise
  await expect.poll(() => cleanup).toHaveBeenCalledOnce()
})

test('close with default (no options) does immediate shutdown', async () => {
  const neverResolve = resolvers<void>()

  server.use(
    http.get('http://localhost/default-close', async () => {
      await neverResolve.promise
      return new Response('should not reach')
    }),
  )

  const responsePromise = fetch('http://localhost/default-close')
  await setTimeout(50)

  server.close()

  const response = await responsePromise
  expect(response.status).toBe(503)
})

test('repeated disable throws when already disabled', () => {
  server.close()

  expect(() => server.close()).toThrow(
    'Failed to call "disable" on the network: already disabled',
  )
})
