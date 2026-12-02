import { Duration } from "effect"
import { expect, onTestFinished, test } from "vitest"
import { scenario, type Scenario } from "../support/driver.ts"
import { printed, runs } from "../support/model.ts"
import { lines as waitForLines, says, sessions } from "../support/owner.ts"

/** The system prompt a model call carries. */
const system = (call: { readonly body: unknown } | undefined) => {
  const body = call?.body as
    { messages: ReadonlyArray<{ role: string; content: unknown }> } | undefined
  return (body?.messages ?? [])
    .filter((message) => message.role === "system")
    .map((message) => message.content)
}

/** The lines of one event that a scenario has logged so far. */
const lines = (running: Scenario, event: string) =>
  running.log().filter((line) => line.annotations["event"] === event)

test(
  "an idle session leaves memory after the idle time, and the next message restores it from SQLite: the same history, the same environment and the same system prompt, byte for byte",
  { timeout: 20_000 },
  async () => {
    const handlers = () => process.listeners("uncaughtException")
    const unrelated = () => {}
    process.on("uncaughtException", unrelated)
    onTestFinished(() => {
      process.off("uncaughtException", unrelated)
    })
    const baseline = handlers()

    // Cluster looks for idle entities every five seconds at the least, so the session leaves memory at its next look.
    const running = await scenario({
      timings: { sessionIdle: Duration.millis(300) },
    })
    const { fakes } = running
    await fakes.model.script([
      runs('await run("mkdir -p work"); await changeDirectory("work")'),
      { text: "one", hold: true },
      { text: "other", hold: true },
      runs('console.log((await run("pwd")).trim())'),
      { text: "two" },
    ])
    const thread = await fakes.chat.makeThread("direct")
    await says(running, thread, "remember the word heron")
    await fakes.model.received(2)
    const first = handlers()
    const other = await fakes.chat.makeThread("direct")
    await says(running, other, "wait here")
    await fakes.model.received(3)
    const overlap = handlers()
    const active = overlap.filter((listener) => !first.includes(listener))
    await fakes.model.release(1)
    await fakes.chat.answers(thread, 1)
    const [session, otherSession] = sessions(running)
    const id = String(session?.["id"])
    expect(lines(running, "session.restored")).toEqual([])

    const passivated = await running.logged("session.passivated")
    expect(passivated.level).toBe("INFO")
    expect(passivated.annotations["session"]).toBe(id)
    expect(first).toHaveLength(baseline.length + 1)
    expect(overlap).toEqual([...first, ...active])
    expect(active).toHaveLength(1)
    expect(handlers()).toEqual([...baseline, ...active])
    await fakes.model.release(2)
    await fakes.chat.answers(other, 1)
    await running.logged(
      "session.passivated",
      (line) => line.annotations["session"] === otherSession?.["id"],
    )
    expect(handlers()).toEqual(baseline)
    const frozen = sessions(running)[0]

    await says(running, thread, "which word")
    await waitForLines(running, "turn.ended", 3)
    await fakes.chat.answers(thread, 2)
    const restored = await running.logged("session.restored")
    expect(restored.level).toBe("INFO")
    expect(restored.annotations).toMatchObject({ session: id, messages: 4 })
    expect(sessions(running)).toHaveLength(2)

    const calls = await fakes.model.calls()
    expect(calls).toHaveLength(5)
    // The history clanka sends is the one that was stored, and the script starts where the last one left.
    expect(JSON.stringify(calls[3]?.body)).toContain("remember the word heron")
    expect(printed(calls[4]).at(-1)?.trim()).toBe(
      `${running.data}/sessions/${id}/work`,
    )
    // The prompt is the frozen one, and the row still holds it under the same fingerprint.
    expect(system(calls[3])).toEqual(system(calls[0]))
    expect(system(calls[3])).toEqual([frozen?.["system"]])
    expect(sessions(running)[0]).toMatchObject({
      system: frozen?.["system"],
      fingerprint: frozen?.["fingerprint"],
    })

    // A daemon that stops takes the session out of memory too.
    const count = lines(running, "session.passivated").length
    expect(handlers()).toHaveLength(baseline.length + 1)
    await running.stop()
    expect(handlers()).toEqual(baseline)
    expect(lines(running, "session.passivated")).toHaveLength(count + 1)
  },
)
