# Teams

A team is an orchestrator model plus a roster of [subagent](./subagents.md) members. The
orchestrator runs the thread: it plans, hands hard implementation, investigation, and review to
members, runs independent work in parallel, and combines the results. Since the orchestrator keeps
its own work light, a fast, inexpensive model usually suits it; spend the stronger models on
members.

## Set up a team

- **Default for all threads**: **Settings → Threads → Team**. It starts off. Choose **Create team**,
  pick the orchestrator, then add members. The default belongs to the environment, so it can't be
  set per project.
- **One thread**: open the model picker and choose **Team**. Pick **Use global default**, **Off**,
  or **Custom team**. This works in a new thread before its first message too. When a team is on,
  the picker shows **Team on**.

Each member has:

- A **name**, a **model**, and an **effort** level.
- **When to use**: tells the orchestrator which work to send this member.
- **Instructions**: the orchestrator passes these along with each task it gives the member.
- **Access**: **Inherit thread access** runs at the thread's [permission mode](./permission-modes.md);
  **Pause for human approval** asks you before acting. A member never gets broader access than its
  thread.

Changes apply on the next turn.

## Let the agent set the team

Ask the agent for a team ("split this across a team of three reviewers") and it can save one to
the thread itself. Its current model becomes the orchestrator, and it can add up to eight members.
It can also switch the thread back to the global default or turn the team off. Each change replaces
the whole roster.

The team is saved with the thread and resent every turn, so it survives context compaction.

## Things to know

- **A team is guidance, not a rule.** Every turn, the orchestrator receives the roster with each
  member's model, effort, and instructions. Nothing stops it from doing a task itself or picking
  another model. If a member's model isn't available, the orchestrator is told to report it rather
  than substitute another.
- **The thread's model follows the orchestrator.** Opening a thread that has a team switches its
  model to the orchestrator. If you pick a different model by hand, it switches back the next time
  the thread opens or the team changes. Turn the team off for that thread to keep your own pick.
- **The global default reaches existing threads.** Every thread without its own team choice
  follows the default, including threads created before you set it.
- **Delegated threads have no team.** Subagents work from their own brief, don't inherit the
  default team, and can't set one.
- **Slash commands skip the team.** A message that starts with `/` is sent without the roster.
