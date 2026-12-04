/**
 * The seed prompts of a "configure" session: "New skill", "Edit", … The web
 * opens one in a composer with its `[placeholder]` selected, so the person
 * types over it before sending (KRTX-5328). The agent edits the project config
 * on a branch and opens a change request. apps/mobile sends the agent prompt
 * as is (the model sheet's Agent tab), so that one has no placeholder.
 */

export const CONFIGURE_KINDS = ["agent", "skill", "command", "connector", "trigger", "secret"] as const;

export type ConfigureKind = (typeof CONFIGURE_KINDS)[number];

const NEW_PROMPTS: Record<ConfigureKind, string> = {
  agent:
    "I want to configure a new agent for this project. Ask me what it should " +
    "own and how it should behave. If a skill (a better way to do a job) or a " +
    "trigger on an existing agent (the same job on a schedule) does the job, " +
    "propose that instead. Otherwise write its prompt at `agents/<name>.md`, " +
    "declare it in `kortix.yaml` under `agents:` with `prompt_file: agents/<name>.md` " +
    "and only the access its job needs: the fewest skills, connectors, secrets, " +
    "tools and Kortix permissions. Add `primary: true` only when I say I will " +
    "talk to it directly: it then shows in the sidebar. Every agent can be " +
    "started by people, triggers, channels, Apps and other agents. Then open a " +
    "change request so I can review and merge it.",
  skill:
    "I want to add a new skill to this project that [describe what it should do and when it should trigger]. " +
    "Ask me anything that is still unclear, then scaffold `skills/<name>/SKILL.md` and open a change " +
    "request so I can review and merge it.",
  command:
    "I want to create a new slash command for this project that [describe what it should do]. Ask me " +
    "anything that is still unclear, then register it under `commands:` in `kortix.yaml`, enable it on the " +
    "agent that runs it (`agents.<name>.commands`), and open a change request so I can " +
    "review and merge it.",
  connector:
    "I want to connect [name the service and what the agents should do with it] to this project. Ask me " +
    "anything that is still unclear, then add the connector with the Kortix CLI and tell me what still " +
    "needs authorizing.",
  secret:
    "I want to add a secret to this project for [describe what it is for and which agents need it]. " +
    "Never ask me to paste the value in chat. Create the secret with the Kortix CLI, grant it to those " +
    "agents, and tell me where to enter the value.",
  trigger:
    "I want to set up a trigger for this project that [describe what should happen and when]. Ask me " +
    "anything that is still unclear, such as which agent should run it, then create it with the " +
    "Kortix CLI and show me the result.",
};

export function newConfigPrompt(kind: ConfigureKind): string {
  return NEW_PROMPTS[kind];
}

export function editConfigPrompt(kind: ConfigureKind, name: string, path: string): string {
  return (
    `I want to update the "${name}" ${kind} (its config lives at \`${path}\`): [describe the change]. ` +
    `Ask me anything that is still unclear, then make the edit and open a change request so I can review and merge it.`
  );
}
