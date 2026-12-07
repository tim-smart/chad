import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { auth } from "@modelcontextprotocol/sdk/client/auth.js"
import { Duration, Effect, FileSystem, Layer } from "effect"
import { expect, it, onTestFinished } from "vitest"
import * as McpOAuth from "../../src/daemon/McpOAuth.ts"
import * as OAuth from "../support/oauth.ts"

const until = async (done: () => boolean) => {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 5))
}

/** A store of its own on a fresh volume, and chad signed in to the fake as a client it registered itself. */
const signedIn = async () => {
  const fake = await OAuth.make()
  onTestFinished(fake.close)
  const data = mkdtempSync(join(tmpdir(), "chad-unit-"))
  onTestFinished(() => rmSync(data, { recursive: true, force: true }))

  // Writes of the store wait while `paused` is set, and `writing` says one has begun.
  const store: { paused?: Promise<void>; writing: boolean } = {
    writing: false,
  }
  const files = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) =>
      FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (path, text, options) =>
          Effect.andThen(
            Effect.promise(async () => {
              if (store.paused === undefined) return
              store.writing = true
              await store.paused
            }),
            fs.writeFileString(path, text, options),
          ),
      }),
    ),
  ).pipe(Layer.provide(NodeServices.layer))
  const make = () =>
    Effect.runPromise(
      McpOAuth.make({ data, timeout: Duration.seconds(30) }).pipe(
        Effect.provide(files),
      ),
    )
  const resolved = {
    config: { type: "http" as const, url: fake.url },
    oauth: { redirectUrl: "https://chad.example.com/oauth/callback" },
    values: new Map<string, string>(),
  }

  // chad registers itself and signs in.
  const first = await make()
  const signing = first.target("linear", resolved)!
  const link = await Effect.runPromise(first.begin(signing))
  await Effect.runPromise(first.finish(signing, await fake.approve(link)))

  const path = McpOAuth.file(data)
  return { fake, store, make, resolved, path }
}

it("a refresh sent while another of the same token saves its client joins it, later refreshes' tokens are not replaced by the first's late save, which leaves a refresh still sent to be shared, the newest tokens are on the volume and refresh after a start, and nothing of the refreshes is kept", async () => {
  const { fake, store, make, resolved, path } = await signedIn()

  // A client stored before the SDK stamped its issuer, which the SDK saves with the stamp after its next refresh and
  // before it saves the tokens that refresh gave.
  const saved = JSON.parse(readFileSync(path, "utf8"))
  expect(saved.linear.client).toHaveProperty("issuer")
  delete saved.linear.client.issuer
  writeFileSync(path, JSON.stringify(saved))
  const oauth = await make()
  const target = oauth.target("linear", resolved)!
  const provider = oauth.provider(target)
  const fetchFn = oauth.fetch(target)

  // The first refresh gets its answer and waits on the store as it saves the client. The second is sent then, with
  // the refresh token the first has spent.
  const sent = fake.exchanges().length
  let release = () => {}
  store.paused = new Promise((resolve) => {
    release = resolve
  })
  const a = auth(provider, { serverUrl: fake.url, fetchFn })
  await until(() => store.writing)
  const b = auth(provider, { serverUrl: fake.url, fetchFn })
  // The second either has the first's tokens or has dropped them for its refusal.
  await until(
    () => !oauth.signedIn(target) || oauth.hidden().includes(fake.access()!),
  )
  // A third refreshes the tokens the second installed, and the endpoint gives the same tokens again. It saves them,
  // which changes nothing, or drops what was known of them.
  fake.reuse("both")
  let third = false
  const c = auth(provider, { serverUrl: fake.url, fetchFn }).finally(() => {
    third = true
  })
  await until(() => third || target.trail.issued.size === 0)
  // A fourth refreshes them and its refresh token is spent, but the body of its answer has not come when the first
  // saves at last. The fourth's refresh is still the one a fifth of the same tokens shares.
  fake.reuse(undefined)
  const body = fake.hold("/token", { headers: true })
  const d = auth(provider, { serverUrl: fake.url, fetchFn })
  await body.taken
  delete store.paused
  release()
  await Promise.allSettled([a, b])
  expect(target.trail.sending.size).toBe(1)
  let refreshing = false
  const e = auth(provider, {
    serverUrl: fake.url,
    fetchFn: (url, init) => {
      if (new URL(url).pathname === "/token") refreshing = true
      return fetchFn(url, init)
    },
  })
  await until(() => refreshing)
  body()

  expect(await Promise.allSettled([a, b, c, d, e])).toEqual(
    Array.from({ length: 5 }, () => ({
      status: "fulfilled",
      value: "AUTHORIZED",
    })),
  )
  expect(fake.exchanges().length - sent).toBe(3)
  const installed = JSON.parse(readFileSync(path, "utf8")).linear.tokens
  expect(installed.access_token).toBe(fake.access())
  expect(target.trail.issued.size + target.trail.sending.size).toBe(0)
  // The next start refreshes with the tokens on the volume.
  const next = await make()
  const restarted = next.target("linear", resolved)!
  expect(
    await auth(next.provider(restarted), {
      serverUrl: fake.url,
      fetchFn: next.fetch(restarted),
    }),
  ).toBe("AUTHORIZED")
})

it("a refresh that gives the same access token with a new refresh token installs both, and the next start refreshes with them", async () => {
  const { fake, make, resolved, path } = await signedIn()
  fake.reuse("access")
  // Each start reads the store anew, so the second refresh sends what the first saved.
  for (const _ of [1, 2]) {
    const oauth = await make()
    const target = oauth.target("linear", resolved)!
    expect(
      await auth(oauth.provider(target), {
        serverUrl: fake.url,
        fetchFn: oauth.fetch(target),
      }),
    ).toBe("AUTHORIZED")
  }
  const installed = JSON.parse(readFileSync(path, "utf8")).linear.tokens
  expect(installed.refresh_token).toBe(fake.issued().at(-1))
  // Every refresh gave the access token of the sign-in again.
  expect(
    new Set(fake.issued().filter((token) => token.startsWith("access"))).size,
  ).toBe(1)
})
