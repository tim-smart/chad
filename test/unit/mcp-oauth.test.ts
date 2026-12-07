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

it("a refresh sent while another of the same token saves its client joins it, later refreshes' tokens are not replaced by the first's late save, which leaves a refresh still sent to be shared, and the newest tokens refresh after a start", async () => {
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

  // A client stored before the SDK stamped its issuer, which the SDK saves with the stamp after its next refresh and
  // before it saves the tokens that refresh gave.
  const path = McpOAuth.file(data)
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
  const paused = Promise.withResolvers<void>()
  store.paused = paused.promise
  const a = auth(provider, { serverUrl: fake.url, fetchFn })
  await until(() => store.writing)
  const b = auth(provider, { serverUrl: fake.url, fetchFn })
  // The second either has the first's tokens or has dropped them for its refusal.
  await until(
    () => !oauth.signedIn(target) || oauth.hidden().includes(fake.access()!),
  )
  // A third refreshes the tokens the second installed and installs its own, which the first's late save must leave.
  const c = auth(provider, { serverUrl: fake.url, fetchFn })
  await until(
    () =>
      fake.exchanges().length - sent === 2 &&
      oauth.hidden().includes(fake.access()!),
  )
  // A fourth refreshes them and its refresh token is spent, but the body of its answer has not come when the first
  // saves at last. The fourth's refresh is still the one a fifth of the same tokens shares.
  const body = fake.hold("/token", { headers: true })
  const d = auth(provider, { serverUrl: fake.url, fetchFn })
  await body.taken
  delete store.paused
  paused.resolve()
  await Promise.allSettled([a, b])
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
