# Giving work to the right agent

Requested by the owner on 2026-12-26: strong models do the major work, smaller models from any company do light work, so usage limits last longer.

The hub decides with fixed rules, not by asking a model. Routing therefore costs no usage, gives the same answer every time, and can say why.

## Two labels

**Agent level**, set per agent: `light`, `standard` or `strong`.
- It belongs to the model, not the company. Two Claude agents can be a strong one on Opus and a light one on Haiku.
- With the model `auto`, the hub also picks the model for each turn, and the level is the strongest it may use. See "The model setting `auto`".
- The hub suggests a level for models named in the agent's definition. Any other model starts as `standard`. You can change it at any time.

**Task size**, set by the planner: `light`, `standard` or `major`.

| Size | Examples |
|---|---|
| `light` | Docs, renames, simple tests, a fix in one place |
| `standard` | A feature within one area |
| `major` | Changes across several areas, data model, security, concurrency |

Whoever creates a task can suggest a size. The planner confirms or changes it.

## Level needed

| Stage | `light` task | `standard` task | `major` task |
|---|---|---|---|
| Planning | standard | strong | strong |
| Building | light | standard | strong |
| Review | standard | standard | strong |
| Testing | light | light | standard |

With no suggested size, planning goes to a strong agent.

## Splitting big jobs

The planner can split a task when submitting the plan. Each part has its own size and short plan, and comes before or after the main part. Parts skip the planning stage because they already have a plan. A strong agent then builds only the hard part, while light agents do the docs, simple tests and tidying.

If the task is planned again, parts nobody has started are cancelled and replaced by the new plan's parts. Started and finished parts stay; listing one again is refused.

## Choosing the agent

The hub assigns each stage to one agent:

1. **Who may do it:** right role, not the task's builder if it is a check, and not paused, failed, away or at a usage limit.
2. **Who is able:** at the needed level. If none is free, a stronger agent, except one whose limit is at least 80% used: that is kept for work only it can do.
3. **Who is best**, in this order:
   - The agent that built it, when changes were requested
   - For reviews, a different company from the builder's
   - Not busy
   - The agent that already has the stage
   - Lowest share of its usage limit used; agents that don't report limits come after those below 80%
   - Longest since its last task

Only the assigned agent can claim the stage. If it doesn't within 5 minutes, the hub picks another. Every assignment shows its reason, such as "codex-1: strong, 40% of weekly limit used". You can assign a stage to anyone with the right role.

**The 5 minutes**
- They start when the agent is told. An agent holding another task is told once it is free.
- Time while the room is paused or the hub is off doesn't count.
- An agent the hub started and knows is busy keeps the stage, unless the next choice is free.
- An agent that misses the time, or whose lease runs out, is passed over for that stage. Once everyone has been, the stage stays where it is without more messages.
- Your own assignment stays until the stage ends or that agent is stopped.

**When nobody fits**
- A strong agent exists but has reached its limit: major work waits for the reset, and you see the time. You can assign another agent instead.
- The room has no agent at that level: the strongest one does it, and you are told once per room and role.
- You get one message per situation, not one per task.

**When an agent struggles:** if a review or test asks for changes twice, the task's size goes up one step, so a stronger agent takes over.

## Order of turns

When several agents wait for the folder turn, the hub picks in this order:
1. Requested changes
2. Tasks that other tasks wait for
3. Longest wait

A waiting agent can be passed over three times at most.

## Light help during major work

`hub_ask_helper` lets a busy strong agent hand off a read-only question, such as "Where is the login form checked?" or "Summarise these three files". The hub gives it to a free light agent, on any platform, and the answer comes back as a message. Helpers don't need the turn, so they work alongside the builder. If no light or standard agent is free, the tool says so straight away and the agent does it itself.

A helper gets one open question at a time and an agent can have two waiting. A question without an answer stops counting after 10 minutes. Sessions you opened are asked only if they were active in the last 2 minutes.

## Effort

An agent's effort is a fixed value or `auto`. With `auto`, light tasks use low effort, standard tasks medium and major tasks high, where the product supports it.

## The model setting `auto`

An agent you add without naming a model gets `auto`, if its definition marks models for it. Each turn uses the model at the level the stage needs, up to the agent's own level. So one Claude agent writes docs with Haiku, builds a feature with Sonnet and a major change with Opus.

- In routing, such an agent counts at the level the work needs. It never has too strong a model for light work.
- Questions, which have no task, use the standard model.
- After a failed turn, the retry uses the product's default model, because the account may not have the chosen one.
- `/model claude auto` turns it on, `/model claude default` leaves the choice to the product and `/model claude opus` fixes one. `/level claude standard` keeps an `auto` agent from using anything stronger.
- Changing the model during a conversation makes the product read it again, which costs some usage once.

## Setting the model

| Connection | How |
|---|---|
| Claude | `--model`, `--effort` |
| Codex | Its model and effort settings; exact names to be confirmed by the adapter |
| Antigravity | `--model`, `--effort`; `agy models` lists the names |
| ACP | The agent's own `model` and `thought_level` options, if it offers them |
| Sessions you open | You choose the model there and tell the hub its level |

## Limits

- The hub can't measure how good a model is. Levels are starting suggestions, and yours win.
- Agents of the same product usually share one account limit. A smaller model there still draws on it, normally more slowly.
- The hub shows how often each agent's work passes first time, per task size. It doesn't change levels by itself.
