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

it("a refresh sent while another of the same token saves its client joins it, a later refresh's tokens are not replaced by the first's late save, and the newest tokens are on the volume", async () => {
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
  // A third refreshes the tokens the second installed, and installs the next, while the first still waits.
  const rotated = fake.access()
  const c = auth(provider, { serverUrl: fake.url, fetchFn })
  await until(
    () => fake.access() !== rotated && oauth.hidden().includes(fake.access()!),
  )
  delete store.paused
  release()

  expect(await Promise.allSettled([a, b, c])).toEqual([
    { status: "fulfilled", value: "AUTHORIZED" },
    { status: "fulfilled", value: "AUTHORIZED" },
    { status: "fulfilled", value: "AUTHORIZED" },
  ])
  expect(fake.exchanges().length - sent).toBe(2)
  const installed = JSON.parse(readFileSync(path, "utf8")).linear.tokens
  expect(installed.access_token).toBe(fake.access())
})
