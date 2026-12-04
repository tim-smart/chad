import { Context, Schema, Stream } from "effect"
import { ChatInteraction } from "effect/chat"
import * as Messages from "../Messages.ts"

/**
 * The chat commands as the platform's slash commands. Each does what the typed command of the same name does, and
 * the typed commands still work. `Handler.interactions` answers them, and the Discord connection registers them with
 * Discord when it starts.
 */
export const New = ChatInteraction.command("new", {
  description: Messages.commandDescriptions.new,
})

export const Stop = ChatInteraction.command("stop", {
  description: Messages.commandDescriptions.stop,
})

export const Status = ChatInteraction.command("status", {
  description: Messages.commandDescriptions.status,
})

export const Model = ChatInteraction.command("model", {
  description: Messages.commandDescriptions.model,
  argument: { name: "setting", description: Messages.commandArguments.model },
})

export const Safe = ChatInteraction.command("safe", {
  description: Messages.commandDescriptions.safe,
  argument: { name: "mode", description: Messages.commandArguments.safe },
})

export const Mention = ChatInteraction.command("mention", {
  description: Messages.commandDescriptions.mention,
  argument: { name: "mode", description: Messages.commandArguments.mention },
})

/** The built-in slash commands, in the order the platform lists them. */
export const all = ChatInteraction.group(
  New,
  Stop,
  Status,
  Model,
  Safe,
  Mention,
)

/** An answer to a slash command that only the person who sent it sees. */
export const privately = (markdown: string) =>
  ChatInteraction.respond({ markdown, visibility: "ephemeral" })

/** Discord's global limit on slash commands per application. */
export const limit = 100

const name = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,32}$/))
const description = Schema.NonEmptyString.check(Schema.isMaxLength(100))

/** Fails for a command Discord would refuse, so that it never reaches the call that sets every command. */
export const validate = Schema.decodeUnknownEffect(
  Schema.Struct({
    id: name,
    description,
    argument: Schema.optional(
      Schema.Struct({ name, description, required: Schema.Boolean }),
    ),
  }),
)

export type PluginCommands = ReadonlyArray<ChatInteraction.Command<string>>

/** Starts with the first complete plugin menu, replayed for connections added later. */
export const Menus = Context.Reference<Stream.Stream<PluginCommands>>(
  "chad/SlashCommands/Menus",
  { defaultValue: () => Stream.make([]) },
)
