import { Context, Stream } from "effect"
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

/** Discord's global limit on slash commands per application. */
export const limit = 100

export type PluginCommands = ReadonlyArray<ChatInteraction.Command<string>>

/** Starts with the first complete plugin menu, replayed for connections added later. */
export const Menus = Context.Reference<Stream.Stream<PluginCommands>>(
  "chad/SlashCommands/Menus",
  { defaultValue: () => Stream.make([]) },
)
