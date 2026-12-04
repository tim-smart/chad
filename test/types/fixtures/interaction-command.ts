import { Effect } from "effect"
import { ChatInteraction } from "effect/chat"
import { Plugin } from "chad"

const Deploy = ChatInteraction.command("deploy", {
  description: "Deploy a build.",
  argument: { name: "build", description: "Build number", required: true },
})

export default Plugin.make(
  Plugin.interactions(ChatInteraction.group(Deploy), {
    deploy: (command) =>
      Effect.succeed(ChatInteraction.respond({ markdown: command.text })),
  }),
)
