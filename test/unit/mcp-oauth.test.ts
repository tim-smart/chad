import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { auth } from "@modelcontextprotocol/sdk/client/auth.js"
import {
  Duration,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  References,
} from "effect"
import { expect, it, onTestFinished } from "vitest"
import * as McpFile from "../../src/McpFile.ts"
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

it("validates oauth.authorizationParams, updates the sign-in binding, and merges prompt tokens without overwriting SDK parameters", async () => {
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

  const scopes = ["https://www.googleapis.com/auth/maps"]
  const parse = (
    authorizationParams?: unknown,
    serverScopes: ReadonlyArray<string> = scopes,
  ) =>
    McpFile.parse(
      JSON.stringify({
        mcpServers: {
          "google-maps": {
            url: fake.url,
            oauth: {
              clientId: "google-client",
              clientSecret: "google-secret",
              redirectUrl: "https://chad.example.com/oauth/callback",
              scopes: serverScopes,
              ...(authorizationParams === undefined
                ? {}
                : { authorizationParams }),
            },
          },
        },
      }),
    )

  const resolve = async (
    authorizationParams?: unknown,
    serverScopes?: ReadonlyArray<string>,
  ) => {
    const parsed = parse(authorizationParams, serverScopes)
    expect(parsed._tag).toBe("File")
    if (parsed._tag !== "File") throw new Error("expected File")
    const resolved = await Effect.runPromise(
      McpFile.resolveServer(
        parsed.file.get("google-maps")!,
        (name) =>
          Effect.succeed(
            name === "ACCESS_TYPE"
              ? Option.some({ value: "offline", from: "store" as const })
              : Option.none(),
          ),
        data,
      ),
    )
    return oauth.target("google-maps", resolved)!
  }

  // Unsupported keys (including SDK-managed params) and blank values fail config validation.
  expect(parse({ state: "forged" })._tag).toBe("Malformed")
  expect(parse({ prompt: "   " })._tag).toBe("Malformed")

  // Without authorizationParams the URL is unchanged, and an empty block keeps the same binding.
  const plain = await resolve()
  const plainLink = new URL(await Effect.runPromise(oauth.begin(plain)))
  expect(plainLink.searchParams.has("access_type")).toBe(false)
  expect(plainLink.searchParams.has("prompt")).toBe(false)
  await Effect.runPromise(
    oauth.finish(plain, await fake.approve(plainLink.toString())),
  )
  expect(oauth.signedIn(plain)).toBe(true)
  expect(oauth.signedIn(await resolve({}))).toBe(true)

  // Adding authorizationParams (with identical scopes) invalidates the binding, expands ${NAME}, and preserves SDK params.
  const offline = await resolve({
    access_type: "${ACCESS_TYPE}",
    prompt: "consent",
  })
  expect(oauth.signedIn(offline)).toBe(false)
  const link = new URL(await Effect.runPromise(oauth.begin(offline)))
  expect(Object.fromEntries(link.searchParams)).toMatchObject({
    access_type: "offline",
    prompt: "consent",
    response_type: "code",
    client_id: "google-client",
    redirect_uri: "https://chad.example.com/oauth/callback",
    scope: scopes[0],
    code_challenge_method: "S256",
    code_challenge: expect.any(String),
    state: expect.any(String),
    resource: fake.url,
  })

  // Repeated prompt params merge, conflicting none is dropped, SDK's offline_access consent is deduplicated, and endpoint params stay.
  fake.authorizeAt(
    "https://accounts.google.com/o/oauth2/v2/auth?prompt=none&prompt=select_account&hd=example.com",
  )
  const merged = new URL(
    await Effect.runPromise(
      oauth.begin(
        await resolve({ access_type: "offline", prompt: "consent" }, [
          "openid",
          "offline_access",
        ]),
      ),
    ),
  )
  expect(merged.searchParams.get("access_type")).toBe("offline")
  expect(merged.searchParams.getAll("prompt")).toEqual([
    "select_account consent",
  ])
  expect(merged.searchParams.get("hd")).toBe("example.com")
})
