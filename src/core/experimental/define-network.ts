import { invariant } from 'outvariant'
import { Emitter, type DefaultEventMap } from 'rettime'
import {
  NetworkSource,
  type ExtractSourceEvents,
} from './sources/network-source'
import type { NetworkFrameResolutionContext } from './frames/network-frame'
import type { UnhandledFrameHandle } from './on-unhandled-frame'
import {
  HandlersController,
  InMemoryHandlersController,
  type AnyHandler,
} from './handlers-controller'
import { toReadonlyArray } from '../utils/internal/to-readonly-array'
import { Disposable } from '../utils/internal/disposable'
import type { UnionToIntersection } from '../type-utils'

type MergeEventMaps<Sources extends Array<NetworkSource<any>>> =
  UnionToIntersection<ExtractSourceEvents<Sources[number]>> extends infer R
    ? R extends Record<string, any>
      ? R
      : DefaultEventMap
    : DefaultEventMap

type MaybePromise<T> =
  Extract<T, Promise<unknown>> extends never ? void : Promise<void>

export interface DefineNetworkOptions<
  Sources extends Array<NetworkSource<any>>,
> {
  /**
   * List of the network sources.
   * Every network source emits frames, and every frame describes how
   * to handle the various network scenarios, like mocking a response,
   * erroring the request, or performing it as-is.
   */
  sources: Sources
  /**
   * List of handlers to describe the network.
   */
  handlers?: Array<AnyHandler> | HandlersController
  context?: NetworkFrameResolutionContext
  onUnhandledFrame?: UnhandledFrameHandle
}

/**
 * Options for disabling the network.
 */
export interface DisableOptions {
  /**
   * Wait for in-flight requests to complete before disabling.
   * Defaults to `false` (immediate shutdown), which aborts all
   * pending requests immediately.
   */
  graceful?: boolean
  /**
   * Maximum time in milliseconds to wait for in-flight requests
   * during graceful shutdown. Defaults to 5000.
   */
  timeout?: number
}

export interface NetworkApi<
  Sources extends Array<NetworkSource<any>>,
> extends NetworkHandlersApi {
  readyState: NetworkReadyState
  /**
   * Enable the network interception and handling.
   */
  enable: () => MaybePromise<ReturnType<Sources[number]['enable']>>
  /**
   * Disable the network interception and handling.
   */
  disable: (
    options?: DisableOptions,
  ) => MaybePromise<ReturnType<Sources[number]['disable']>>
  /**
   * Configure the network instance with additional options.
   * The options provided in the `.configure()` call will override the same
   * options in the `defineNetwork()` call.
   */
  configure: (options: Partial<DefineNetworkOptions<Sources>>) => void
  events: Emitter<MergeEventMaps<Sources>>
}

interface NetworkHandlersApi {
  use: (...handlers: Array<AnyHandler>) => void
  resetHandlers: (...handlers: Array<AnyHandler>) => void
  restoreHandlers: () => void
  listHandlers: () => ReadonlyArray<AnyHandler>
}

function colorlessPromiseAll<T>(values: Array<T>): MaybePromise<T>
function colorlessPromiseAll(values: Array<unknown>): Promise<void> | void {
  const promises: Array<Promise<void>> = []

  for (const value of values) {
    if (value instanceof Promise) {
      promises.push(value)
    }
  }

  if (promises.length > 0) {
    return Promise.all(promises).then(() => {})
  }
}

export enum NetworkReadyState {
  DISABLED,
  ENABLED,
}

/**
 * Define a network instance with the given configuration.
 * @example
 * import { InterceptorSource } from 'msw/experimental'
 * import { handlers } from './handlers'
 *
 * const network = defineNetwork({
 *   sources: [new InterceptorSource({ interceptors })],
 *   handlers,
 * })
 * await network.enable()
 */
function createResolvers<T>(): PromiseWithResolvers<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function defineNetwork<Sources extends Array<NetworkSource<any>>>(
  options: DefineNetworkOptions<Sources>,
): NetworkApi<Sources> {
  let readyState: NetworkReadyState = NetworkReadyState.DISABLED
  const events = new Emitter<MergeEventMaps<Sources>>()
  const disposable = new Disposable()

  const deriveHandlersController = (
    handlers: DefineNetworkOptions<Sources>['handlers'],
  ) => {
    return handlers instanceof HandlersController
      ? handlers
      : new InMemoryHandlersController(handlers || [])
  }

  let resolvedOptions: DefineNetworkOptions<Sources> = {
    ...options,
  }

  /**
   * @note Create the handlers controller immediately because
   * certain setup APIs, like `setupServer`, don't await `.enable` (`.listen`).
   */
  let handlersController = deriveHandlersController(resolvedOptions.handlers)

  /**
   * Track pending frame count for graceful shutdown.
   */
  let pendingFrameCount = 0
  let allFramesSettled = createResolvers<void>()

  return {
    get readyState() {
      return readyState
    },
    events,
    configure(options) {
      invariant(
        readyState === NetworkReadyState.DISABLED,
        'Failed to call "configure()" on the network: cannot configure an already enabled network.',
      )

      if (
        options.handlers &&
        !Object.is(options.handlers, resolvedOptions.handlers)
      ) {
        handlersController = deriveHandlersController(options.handlers)
      }

      resolvedOptions = {
        ...resolvedOptions,
        ...options,
      }
    },
    enable() {
      invariant(
        readyState === NetworkReadyState.DISABLED,
        'Failed to call "enable" on the network: already enabled',
      )

      readyState = NetworkReadyState.ENABLED

      /**
       * @note Reset the pending frame tracking for the new session.
       */
      pendingFrameCount = 0
      allFramesSettled = createResolvers<void>()

      /**
       * @note Use a session object scoped to the current "enable()"
       * to prevent "frame.events" listeners from surviving across enable/disable cycles.
       * @see The note about `AbortController` below.
       */
      const session = { active: true }
      disposable['subscriptions'].push(() => {
        session.active = false
      })

      const result = resolvedOptions.sources.map((source) => {
        /**
         * @note Preemptively disable the network source before enabling.
         * This intentionally calls only the prototype method that clears the
         * event listeners and nothing else. This prevents the "frame" listeners
         * from accumulating across enable/disable in case the source is a singleton.
         */
        NetworkSource.prototype.disable.call(source)

        source.on('frame', async ({ frame }) => {
          pendingFrameCount++

          frame.events.on('*', (event) => {
            /**
             * @note Prevent event forwarding manually and not via an AbortController
             * because certain runtimes, like Cloudflare, throw when referencing an
             * AbortController created in a different context. Bear in mind that the frame
             * events run in the patched request client context while the AbortController
             * is created outside, in the "defineNetwork" closure, which is a test context.
             */
            if (!session.active) {
              return
            }

            events.emit(event)
          })

          try {
            const handlers = frame.getHandlers(handlersController)

            await frame.resolve(
              handlers,
              resolvedOptions.onUnhandledFrame || 'warn',
              resolvedOptions.context,
            )
          } finally {
            pendingFrameCount--
            if (pendingFrameCount === 0) {
              allFramesSettled.resolve()
            }
          }
        })

        return source.enable(resolvedOptions.context)
      })

      return colorlessPromiseAll(result) as MaybePromise<
        ReturnType<Sources[number]['enable']>
      >
    },
    disable(options?: DisableOptions) {
      invariant(
        readyState === NetworkReadyState.ENABLED,
        'Failed to call "disable" on the network: already disabled',
      )

      // Set readyState synchronously for immediate close so
      // re-enabling right after sees the correct state.
      if (!options?.graceful) {
        readyState = NetworkReadyState.DISABLED
      }

      const doDisable = async () => {
        // In graceful mode, wait for in-flight requests to settle before
        // tearing down. This gives ongoing handlers a chance to complete
        // and return responses to their callers.
        if (options?.graceful && pendingFrameCount > 0) {
          const timeout = options.timeout ?? 5000
          await Promise.race([
            allFramesSettled.promise,
            new Promise<void>((resolve) => setTimeout(resolve, timeout)),
          ])
        }

        if (options?.graceful) {
          readyState = NetworkReadyState.DISABLED
        }

      // Let the handlers release the resources they hold before
      // tearing down the network itself. Handlers may still need the
      // network while disposing of themselves (e.g. to close the
      // connections they own).
      const handlersDisposal = handlersController.dispose()
      disposable.dispose()

      /**
       * @note Tear down the sources synchronously, never behind the
       * handlers disposal. `disable()` is not always awaited (e.g.
       * `server.close()` is synchronous), and a deferred teardown would
       * race any `enable()` that follows, disabling the sources that the
       * new session has just enabled.
       */
      const sourcesDisposal = colorlessPromiseAll(
        resolvedOptions.sources.map((source) => source.disable()),
      )

      /**
       * @note Await both disposals so neither rejection goes unobserved.
       * Chaining them would leave the source disposal floating whenever
       * the handlers disposal rejects.
       */
        return (
          handlersDisposal instanceof Promise
            ? Promise.all([handlersDisposal, sourcesDisposal]).then(() => {})
            : sourcesDisposal
        ) as MaybePromise<ReturnType<Sources[number]['disable']>>
      }

      return doDisable()
    },
    use(...handlers) {
      handlersController.use(handlers)
    },
    resetHandlers(...handlers) {
      handlersController.reset(handlers)
    },
    restoreHandlers() {
      handlersController.restore()
    },
    listHandlers() {
      return toReadonlyArray(handlersController.listHandlers())
    },
  }
}
