import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { auth } from "@modelcontextprotocol/sdk/client/auth.js"
import { Duration, Effect, FileSystem, Layer, Logger, References } from "effect"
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

it("a refusal that drops the sign-in is logged once and kept for the status, whether the SDK's retry gets as far as asking for a sign-in or fails to rediscover the authorization server", async () => {
  const fake = await OAuth.make()
  onTestFinished(fake.close)
  const data = mkdtempSync(join(tmpdir(), "chad-unit-"))
  onTestFinished(() => rmSync(data, { recursive: true, force: true }))
  const lost: Array<Record<string, unknown>> = []
  const logger = Logger.make(({ fiber }) => {
    const annotations = fiber.getRef(References.CurrentLogAnnotations)
    if (annotations["event"] === "mcp.oauth-lost") lost.push(annotations)
  })
  const oauth = await Effect.runPromise(
    McpOAuth.make({ data, timeout: Duration.seconds(30) }).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, Logger.layer([logger])),
      ),
    ),
  )
  const target = oauth.target("linear", {
    config: { type: "http", url: fake.url },
    oauth: { redirectUrl: "https://chad.example.com/oauth/callback" },
    values: new Map(),
  })!
  // The authorization server's metadata is answered 503 while `down` is set.
  let down = false
  const fetchFn = (url: string | URL, init?: RequestInit) =>
    down && String(url).includes("/.well-known/")
      ? Promise.resolve(new Response(null, { status: 503 }))
      : oauth.fetch(target)(url, init)

  for (const [error, dropped, rediscovering] of [
    ["invalid_grant", "tokens", false],
    ["invalid_client", "all", true],
  ] as const) {
    const link = await Effect.runPromise(oauth.begin(target))
    await Effect.runPromise(oauth.finish(target, await fake.approve(link)))
    lost.length = 0
    fake.refuse(error)
    down = rediscovering
    await expect(
      auth(oauth.provider(target), { serverUrl: fake.url, fetchFn }),
    ).rejects.toThrow()
    down = false
    const loss = { path: "refresh-refused", status: 400, error, dropped }
    expect(oauth.needsLogin(target)).toBe(true)
    expect(oauth.loss(target)).toEqual(loss)
    expect(lost).toEqual([
      expect.objectContaining({ server: "linear", ...loss }),
    ])
  }
})

it("adds offline access and consent to Google's authorization endpoints without changing other parameters or non-Google endpoints", async () => {
  const fake = await OAuth.make({
    client: { id: "google-client", secret: "google-secret" },
  })
  onTestFinished(fake.close)
  const data = mkdtempSync(join(tmpdir(), "chad-unit-"))
  onTestFinished(() => rmSync(data, { recursive: true, force: true }))
  const oauth = await Effect.runPromise(
    McpOAuth.make({ data, timeout: Duration.seconds(30) }).pipe(
      Effect.provide(NodeServices.layer),
    ),
  )
  const begin = (scopes?: ReadonlyArray<string>) =>
    Effect.runPromise(
      oauth.begin(
        oauth.target("google-maps", {
          config: { type: "http", url: fake.url },
          oauth: {
            clientId: "google-client",
            clientSecret: "google-secret",
            redirectUrl: "https://chad.example.com/oauth/callback",
            ...(scopes === undefined ? {} : { scopes }),
          },
          values: new Map(),
        })!,
      ),
    )

  // Both trusted Google endpoints get access_type=offline and prompt=consent while preserving SDK and endpoint params.
  fake.authorizeAt("https://accounts.google.com/o/oauth2/v2/auth")
  const v2 = new URL(await begin(["https://www.googleapis.com/auth/maps"]))
  expect(`${v2.origin}${v2.pathname}`).toBe(
    "https://accounts.google.com/o/oauth2/v2/auth",
  )
  expect(v2.searchParams.get("access_type")).toBe("offline")
  expect(v2.searchParams.getAll("prompt")).toEqual(["consent"])
  expect(v2.searchParams.get("response_type")).toBe("code")
  expect(v2.searchParams.get("client_id")).toBe("google-client")
  expect(v2.searchParams.get("redirect_uri")).toBe(
    "https://chad.example.com/oauth/callback",
  )
  expect(v2.searchParams.get("scope")).toBe(
    "https://www.googleapis.com/auth/maps",
  )
  expect(v2.searchParams.get("code_challenge_method")).toBe("S256")
  expect(v2.searchParams.get("code_challenge")).toBeTruthy()
  expect(v2.searchParams.get("state")).toBeTruthy()
  expect(v2.searchParams.get("resource")).toBe(fake.url)

  // Existing prompt tokens and query params are preserved, and SDK's offline_access prompt is not duplicated.
  fake.authorizeAt(
    "https://accounts.google.com/o/oauth2/auth?prompt=select_account&hd=example.com",
  )
  const v1 = new URL(await begin(["openid", "offline_access"]))
  expect(v1.searchParams.get("access_type")).toBe("offline")
  expect(v1.searchParams.getAll("prompt")).toEqual(["select_account consent"])
  expect(v1.searchParams.get("hd")).toBe("example.com")
  expect(v1.searchParams.get("scope")).toBe("openid offline_access")
  expect(v1.searchParams.get("state")).toBeTruthy()

  // Non-Google, non-HTTPS, lookalike, and wrong-path endpoints are left unchanged.
  for (const endpoint of [
    undefined,
    "http://accounts.google.com/o/oauth2/v2/auth",
    "https://accounts.google.com.evil.example/o/oauth2/v2/auth",
    "https://accounts.google.com/o/oauth2/v2/auth/extra",
    "https://user@accounts.google.com/o/oauth2/v2/auth",
  ]) {
    fake.authorizeAt(endpoint)
    const link = new URL(await begin())
    expect(link.searchParams.has("access_type")).toBe(false)
    expect(link.searchParams.has("prompt")).toBe(false)
  }
})
