// Plugins handed to `runDaemon`, which the daemon builds as it builds a bundled plugin: what a plugin reaches, the
// turns it starts, and its hooks' budgets.
import { join } from "node:path"
import { Deferred, Effect, Layer, Option, Schema } from "effect"
import { Tool, Toolkit } from "effect/ai"
import { Chat, ChatInteraction, ChatThread } from "effect/chat"
import { SqlClient } from "effect/sql"
import { expect, test } from "vitest"
import * as Messages from "../../dist/Messages.js"
import * as Plugin from "../../dist/Plugin.js"
import * as Session from "../../dist/Session.js"
import { Turns } from "../../dist/Turns.js"
import sendFile from "../../dist/plugins/send-file.js"
import sendMessage from "../../dist/plugins/send-message.js"
import { write } from "../support/applied.ts"
import * as Discord from "../support/discord.ts"
import { owner, scenario } from "../support/driver.ts"
import { results, runs } from "../support/model.ts"
import { posted, prompted, rows, says } from "../support/owner.ts"

const tool = <const Name extends string>(name: Name) =>
  Toolkit.make(
    Tool.make(name, {
      description: `The test's ${name}.`,
      parameters: Schema.Struct({}),
      success: Schema.String,
      dependencies: [Session.CurrentSession],
    }),
  )

test("a plugin has its own store and no SqlClient, its tool sees the session and the turn, and its chunk and context reach the model", async () => {
  let sql: boolean | undefined
  const recall = tool("recall")
  const alpha = Plugin.make(
    Plugin.toolkit(recall).pipe(
      Layer.provide(
        recall.toLayer(
          Effect.gen(function* () {
            const { store } = yield* Plugin.PluginContext
            sql = Option.isSome(
              yield* Effect.serviceOption(SqlClient.SqlClient),
            )
            yield* Effect.orDie(store.set("k", "alpha"))
            return recall.of({
              recall: Effect.fnUntraced(function* () {
                const current = yield* Session.CurrentSession
                const turn = yield* current.turn
                const value = yield* Effect.orDie(store.get("k"))
                return `${value ?? "none"} ${current.session.kind} ${Option.isSome(turn)}`
              }),
            })
          }),
        ),
      ),
    ),
    Plugin.prompt(() => Effect.succeed("alpha chunk text")),
    Plugin.beforeTurn(() => Effect.succeed("alpha context text")),
  )
  const beta = Plugin.make(
    Layer.effectDiscard(
      Effect.gen(function* () {
        const { store } = yield* Plugin.PluginContext
        yield* Effect.orDie(store.set("k", "beta"))
      }),
    ),
  )
  const running = await scenario({
    plugins: [
      { name: "alpha", plugin: alpha },
      { name: "beta", plugin: beta },
    ],
  })
  const { fakes } = running
  await fakes.model.script([
    runs("console.log(await recall({}))"),
    { text: "done" },
  ])
  const thread = await fakes.chat.makeThread("direct")
  await says(running, thread, "hello")
  await fakes.chat.answers(thread, 1)

  expect(sql).toBe(false)
  const [first, second] = await fakes.model.calls()
  const sent = JSON.stringify(first?.body)
  expect(sent).toContain("alpha chunk text")
  expect(sent).toContain("alpha context text")
  expect(results(second).join("\n")).toContain("alpha direct true")
  // Each plugin's keys are in its own table, so the same key holds two values.
  const tables = rows(
    running,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'plugin_kv_%' ORDER BY name",
  ).map((row) => row["name"])
  expect(tables).toEqual(["plugin_kv_alpha", "plugin_kv_beta"])
  expect(
    JSON.stringify(rows(running, "SELECT * FROM plugin_kv_beta")),
  ).not.toContain("alpha")
})

test("a plugin's turn runs in another thread with the plugin as its origin, a [SILENT] answer is not posted, and a start in the tool's own thread fails at once", async () => {
  let other: ChatThread.ChatThread | undefined
  const kick = tool("kick")
  const kicker = Plugin.make(
    Plugin.toolkit(kick).pipe(
      Layer.provide(
        kick.toLayer(
          Effect.gen(function* () {
            const turns = yield* Turns
            return kick.of({
              kick: Effect.fnUntraced(function* () {
                const { session } = yield* Session.CurrentSession
                const own = yield* Effect.exit(
                  turns.start({
                    thread: session.thread,
                    prompt: "never",
                    label: "own",
                  }),
                )
                const first = yield* turns.start({
                  thread: other!,
                  prompt: "ping one",
                  label: "kick",
                })
                const second = yield* turns.start({
                  thread: other!,
                  prompt: "ping two",
                  label: "kick",
                })
                return [own._tag, first._tag, second._tag].join(" ")
              }),
            })
          }),
        ),
      ),
    ),
  )
  const running = await scenario({
    plugins: [{ name: "kicker", plugin: kicker }],
  })
  const { fakes } = running
  // The tool's turn waits for each turn it starts, so the calls come in this order.
  await fakes.model.script([
    runs("console.log(await kick({}))"),
    { text: "from the plugin" },
    { text: "[SILENT]" },
    { text: "kicked" },
  ])
  other = await fakes.chat.makeThread("direct")
  const thread = await fakes.chat.makeThread("direct")
  await says(running, thread, "hello")
  await fakes.chat.answers(thread, 1)

  const calls = await fakes.model.calls()
  expect(prompted(calls[1])).toContain("ping one")
  expect(results(calls[3]).join("\n")).toContain("Failure Answered Answered")
  expect(await posted(running, other)).toEqual(["from the plugin"])
  const turns = rows(
    running,
    "SELECT request_key, origin, origin_plugin, origin_label, outcome FROM turns WHERE origin = 'plugin' ORDER BY started_at",
  )
  expect(turns).toHaveLength(2)
  for (const turn of turns) {
    expect(turn).toMatchObject({
      origin: "plugin",
      origin_plugin: "kicker",
      origin_label: "kick",
      outcome: "answered",
    })
    expect(String(turn["request_key"])).toMatch(/^start\/[0-9a-f-]{36}$/)
  }
})

test("the bundled sendFile posts a file the agent wrote, named by a relative path, with its caption in the session's thread before the answer", async () => {
  const running = await scenario({
    plugins: [{ name: "send-file", plugin: sendFile }],
  })
  const { fakes } = running
  // The script writes the file in its working directory and names it as the agent would, relative to it.
  await fakes.model.script([
    runs(
      `await writeFile({ path: "report.txt", content: "the report" }); console.log(await sendFile({ path: "report.txt", caption: "here it is" }))`,
    ),
    { text: "sent" },
  ])
  const thread = await fakes.chat.makeThread("direct")
  await says(running, thread, "send it")
  await fakes.chat.answers(thread, 2)

  expect(await posted(running, thread)).toEqual(["here it is", "sent"])
  const post = (await Effect.runPromise(running.chat.calls)).find(
    (call) =>
      call.op === "post" && call.files !== undefined && call.files.length > 0,
  )
  expect(
    post?.files?.map((sent) => [
      sent.name,
      new TextDecoder().decode(sent.content),
    ]),
  ).toEqual([["report.txt", "the report"]])
  expect(results((await fakes.model.calls())[1]).join("\n")).toContain(
    "sent report.txt",
  )
})

test("the bundled sendMessage posts in the session's thread during the turn, before the answer", async () => {
  const running = await scenario({
    plugins: [{ name: "send-message", plugin: sendMessage }],
  })
  const { fakes } = running
  await fakes.model.script([
    runs(`console.log(await sendMessage("halfway there"))`),
    { text: "done" },
  ])
  const thread = await fakes.chat.makeThread("direct")
  await says(running, thread, "work on it")
  await fakes.chat.answers(thread, 2)

  expect(await posted(running, thread)).toEqual(["halfway there", "done"])
  expect(results((await fakes.model.calls())[1]).join("\n")).toContain("sent")
})

test("a hook past its budget that cannot be interrupted holds up nothing, and the turn carries on without it", async () => {
  const release = Deferred.makeUnsafe<void>()
  const stuck = Plugin.make(
    Plugin.beforeTurn(
      () => Effect.uninterruptible(Effect.as(Deferred.await(release), "late")),
      { timeout: "50 millis" },
    ),
  )
  const running = await scenario({
    plugins: [{ name: "stuck", plugin: stuck }],
  })
  const { fakes } = running
  await fakes.model.script([{ text: "carried on" }])
  const thread = await fakes.chat.makeThread("direct")
  await says(running, thread, "hello")
  // The hook is still running when the answer is posted.
  await fakes.chat.answers(thread, 1)
  expect(await posted(running, thread)).toEqual(["carried on"])
  expect(prompted((await fakes.model.calls())[0])).not.toContain("late")
  await Effect.runPromise(Deferred.succeed(release, undefined))
})

test("a graceful stop lets a running afterTurn hook finish before it closes the plugin's resources", async () => {
  const started = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const events: Array<string> = []
  const plugin = Plugin.make(
    Layer.effectDiscard(
      Effect.addFinalizer(() =>
        Effect.sync(() => {
          events.push("plugin-closed")
        }),
      ),
    ),
    Plugin.afterTurn(() =>
      Effect.gen(function* () {
        events.push("hook-started")
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(release)
        events.push("hook-finished")
      }),
    ),
  )
  const running = await scenario({ plugins: [{ name: "probe", plugin }] })
  await running.fakes.model.script([{ text: "answer" }])
  const thread = await running.fakes.chat.makeThread("direct")
  await says(running, thread, "hello")
  await running.fakes.chat.answers(thread, 1)
  await Effect.runPromise(Deferred.await(started))
  const stop = running.stop()
  await running.logged("stop.started")
  await Effect.runPromise(Deferred.succeed(release, undefined))
  expect(await stop).toBe(0)
  expect(events).toEqual(["hook-started", "hook-finished", "plugin-closed"])
})

test("an owner removed while a plugin's turn runs is not mentioned in its answer", async () => {
  let turns: Turns["Service"] | undefined
  const owner = "700000000000000001"
  const channel = "810000000000000002"
  const plugin = Plugin.make(
    Layer.effectDiscard(
      Effect.gen(function* () {
        turns = yield* Turns
      }),
    ),
  )
  const running = await scenario({
    connections: [
      { name: "home", kind: "discord", token: "home-token", owners: [owner] },
    ],
    plugins: [{ name: "probe", plugin }],
  })
  running.discord.rest.channel(channel, 11)
  const socket = await running.discord.gateway.socket(0)
  socket.receive(Discord.hello)
  await socket.sent(Discord.Op.identify, 1)
  socket.receive(Discord.ready(1, "session-1"))
  await running.fakes.model.script([{ text: "plugin answer", hold: true }])
  const outcome = Effect.runPromise(
    turns!.start({
      thread: ChatThread.make("discord", channel),
      prompt: "plugin says hello",
      label: "probe",
      mention: owner,
    }),
  )
  await running.fakes.model.received(1)
  expect(
    (await running.chad(["owner", "remove", "home", owner, "--force"])).code,
  ).toBe(0)
  await running.fakes.model.release(0)
  await outcome
  const [answer] = await running.discord.rest.answers(channel, 1)
  expect(answer?.body?.content).toBe("plugin answer")
  expect(answer?.body?.allowed_mentions).toMatchObject({ users: [] })
})

test("a plugin's button and slash command obey owners, dispatch to the reloaded plugin, and disabling it removes its command from Discord", async () => {
  const Approve = ChatInteraction.button("deploy-approve", {
    label: "Approve",
    value: Schema.String,
  })
  let chat: Chat.Chat["Service"] | undefined
  let version = 0
  const clicks: Array<string> = []
  const Deploy = ChatInteraction.command("deploy", {
    description: "Deploy a build.",
    argument: { name: "build", description: "Build number", required: true },
  })
  const deployments: Array<string> = []
  const group = ChatInteraction.group(Approve, Deploy)
  const plugin = Plugin.make(
    Plugin.interactions(
      group,
      Effect.gen(function* () {
        chat = yield* Chat.Chat
        const built = ++version
        return group.of({
          deploy: (command) =>
            Effect.sync(() => {
              deployments.push(command.text)
              return ChatInteraction.respond({
                markdown: `v${built} deployed ${command.text}`,
              })
            }),
          "deploy-approve": (click) => {
            // A handler that throws before it returns its Effect.
            if (click.value === "broken") throw new Error("broken handler")
            return Effect.sync(() => {
              clicks.push(`${built} ${click.value} ${click.userId}`)
              return ChatInteraction.ack
            })
          },
        })
      }),
    ),
  )
  const running = await scenario({
    plugins: [{ name: "deploy", plugin }],
    connections: [
      { name: "local", kind: "local", owners: [owner] },
      {
        name: "home",
        kind: "discord",
        token: "home-token",
        owners: ["700000000000000001"],
      },
    ],
  })
  const socket = await running.discord.gateway.socket(0)
  socket.receive(Discord.hello)
  await socket.sent(Discord.Op.identify, 1)
  socket.receive(Discord.ready(1, "session-1"))
  const registrations = (count: number) =>
    running.discord.rest.called(
      "PUT",
      new RegExp(`^/applications/${Discord.application}/commands$`),
      count,
    )
  const [initial] = await registrations(1)
  expect(initial?.body).toContainEqual(
    expect.objectContaining({
      name: "deploy",
      options: [
        expect.objectContaining({ type: 3, name: "build", required: true }),
      ],
    }),
  )
  await running.logged("boot.ready")
  const thread = await running.fakes.chat.makeThread("direct")
  const message = await Effect.runPromise(
    chat!.post(thread, {
      markdown: "Deploy 42 is ready.",
      actions: [Approve.of("42")],
    }),
  )
  const broken = await Effect.runPromise(
    chat!.post(thread, {
      markdown: "Deploy broken is ready.",
      actions: [Approve.of("broken")],
    }),
  )
  const click = (userId: string, on = message.id) =>
    Effect.runPromise(running.click(on, "deploy-approve", userId))

  const deploy = (userId: string) =>
    Effect.runPromise(running.command(thread, "deploy", userId, "42"))
  expect(await deploy("mallory")).toMatchObject({
    _tag: "Respond",
    markdown: Messages.commandNotOwner,
    visibility: "ephemeral",
  })
  expect(deployments).toEqual([])
  expect(await deploy(owner)).toMatchObject({
    _tag: "Respond",
    markdown: "v1 deployed 42",
  })
  expect((await click("mallory"))._tag).toBe("Ack")
  expect(clicks).toEqual([])
  expect((await click(owner))._tag).toBe("Ack")
  expect(clicks).toEqual(["1 42 owner"])
  // A handler that throws before it returns its Effect is answered, and the click does not fail.
  expect((await click(owner, broken.id))._tag).toBe("Ack")
  expect((await running.chad(["plugin", "reload", "deploy"])).code).toBe(0)
  await click(owner)
  expect(clicks).toEqual(["1 42 owner", "2 42 owner"])
  expect(await deploy(owner)).toMatchObject({
    _tag: "Respond",
    markdown: "v2 deployed 42",
  })
  write(join(running.data, "repo/work"), {
    "chad.json": JSON.stringify({ plugins: { deploy: { enabled: false } } }),
  })
  expect((await running.chad(["apply", "-m", "Disable deploy"])).code).toBe(0)
  const [, disabled] = await registrations(2)
  expect(disabled?.body).toEqual(
    (initial!.body as unknown as Array<{ name: string }>).filter(
      ({ name }) => name !== "deploy",
    ),
  )
  expect(await deploy(owner)).toMatchObject({
    _tag: "Respond",
    markdown: Messages.commandUnavailable,
    visibility: "ephemeral",
  })
  expect(deployments).toEqual(["42", "42"])
})

const commandFile = (
  prefix: string,
  count: number,
) => `import { Effect } from "effect"
import { ChatInteraction } from "effect/chat"
import { Plugin } from "chad"

const reply = Effect.succeed(ChatInteraction.respond({ markdown: "ok" }))

export default Plugin.make(
  ${Array.from(
    { length: count },
    (_, i) =>
      `Plugin.interactions(ChatInteraction.group(ChatInteraction.command("${prefix}_${i}", { description: "Run ${prefix}_${i}." })), { ${prefix}_${i}: () => reply })`,
  ).join(",\n  ")},
)
`

test("Discord retries a failed slash menu update without reconnecting, and still sends a corrective PUT if a menu reverts after a lost response", async () => {
  const running = await scenario({
    connections: [
      {
        name: "home",
        kind: "discord",
        token: "home-token",
        owners: ["700000000000000001"],
      },
    ],
  })
  const socket = await running.discord.gateway.socket(0)
  socket.receive(Discord.hello)
  await socket.sent(Discord.Op.identify, 1)
  socket.receive(Discord.ready(1, "session-1"))
  const commandsPath = new RegExp(
    `^/applications/${Discord.application}/commands$`,
  )
  const registrations = (count: number) =>
    running.discord.rest.called("PUT", commandsPath, count)
  const namesOf = (call: Discord.RestCall | undefined) =>
    ((call?.body as unknown as ReadonlyArray<{ name: string }>) ?? []).map(
      ({ name }) => name,
    )

  const [initial] = await registrations(1)
  expect(namesOf(initial)).not.toContain("deploy_0")

  // A transient 503 after an apply retries with backoff while the gateway stays connected.
  running.discord.rest.failNext("PUT", commandsPath, 503, 1)
  write(join(running.data, "repo/work"), {
    "plugins/deploy.ts": commandFile("deploy", 1),
  })
  expect((await running.chad(["apply", "-m", "Add deploy"])).code).toBe(0)
  const [, failed, retried] = await registrations(3)
  expect(namesOf(failed)).toContain("deploy_0")
  expect(namesOf(retried)).toContain("deploy_0")
  expect(running.discord.gateway.sockets()).toHaveLength(1)

  // If a PUT's response is lost and the menu reverts to the previously confirmed list, chad still sends the corrective PUT.
  running.discord.rest.failNext("PUT", commandsPath, "drop", 1)
  const release = running.discord.rest.hold("home-token", commandsPath)
  write(join(running.data, "repo/work"), {
    "plugins/extra.ts": commandFile("extra", 1),
  })
  expect((await running.chad(["apply", "-m", "Add extra"])).code).toBe(0)
  const [, , , dropped] = await registrations(4)
  expect(namesOf(dropped)).toContain("extra_0")
  write(join(running.data, "repo/work"), {
    "chad.json": JSON.stringify({ plugins: { extra: { enabled: false } } }),
  })
  expect((await running.chad(["apply", "-m", "Disable extra"])).code).toBe(0)
  release()
  const [, , , , reverted] = await registrations(5)
  expect(namesOf(reverted)).toContain("deploy_0")
  expect(namesOf(reverted)).not.toContain("extra_0")
  expect(running.discord.gateway.sockets()).toHaveLength(1)
}, 60_000)

test("enforcing Discord's 100-command limit refuses a plugin change that exceeds 100 combined commands and accepts 100", async () => {
  const reply = Effect.succeed(ChatInteraction.respond({ markdown: "ok" }))
  const layers = Array.from({ length: 50 }, (_, i) => {
    const name = `alpha_${i}`
    const group = ChatInteraction.group(
      ChatInteraction.command(name, { description: `Run ${name}.` }),
    )
    return Plugin.interactions(group, { [name]: () => reply })
  }) as [
    Layer.Layer<never, unknown, Plugin.Services>,
    ...Array<Layer.Layer<never, unknown, Plugin.Services>>,
  ]
  const alpha = Plugin.make(...layers)
  const running = await scenario({
    plugins: [{ name: "alpha", plugin: alpha }],
  })
  await running.logged("boot.ready")

  // 6 built-ins + 50 from alpha + 45 from beta = 101 -> refused.
  write(join(running.data, "repo/work"), {
    "plugins/beta.ts": commandFile("beta", 45),
  })
  const refused = await running.chad(["apply", "-m", "Exceed command limit"])
  expect(refused.code).toBe(1)
  expect(refused.stderr).toContain(Messages.tooManyCommands(101, 100, 6))

  // 6 built-ins + 50 from alpha + 44 from beta = 100 -> accepted.
  write(join(running.data, "repo/work"), {
    "plugins/beta.ts": commandFile("beta", 44),
  })
  const accepted = await running.chad(["apply", "-m", "Fit command limit"])
  expect(accepted.code).toBe(0)
}, 60_000)
