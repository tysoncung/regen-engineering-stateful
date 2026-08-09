# Running the Regeneration Test on this system

This is the protocol, and a standing note that **it has not been run for real
here yet.**

What has been run is the harness, with the same implementation on both sides.
That proves the plumbing works and proves nothing about the knowledge. The
[Trigger says so](https://github.com/tysoncung/regen-engineering-stateful/issues/1)
every week, and it is right: *never verified, no Regeneration Test has ever run,
so regenerability is believed rather than known.*

Anyone can run it properly. It takes about an hour.

## The rule that makes it worth anything

**The agent must not see the implementation it is replacing.**

An agent with that code in context reproduces what it remembers and reports that
the knowledge was fine. That is marking your own homework, and it yields exactly
nothing. This project has already made that mistake once: the stateless demo
originally had both its implementations written by the same agent in one session,
which proved nothing at all until an independent one was given the knowledge
alone and immediately failed 14 of 17 contracts.

So the implementation moves out of the repository, physically, rather than the
agent being asked nicely.

## Why the stateful form needs two steps

The ordinary test deletes an implementation and rebuilds it. The stateful test
needs a database populated by the implementation that is *about to be deleted*,
which means the two halves run at different times.

### 1. Populate, before deleting anything

```bash
mkdir -p /tmp/regen && node contracts/stateful.mjs --populate /tmp/regen/billing.db
```

Outside the repository, deliberately. The database has to survive the
implementation being deleted, and anything inside the working tree is at risk
from the next `git clean`.

This writes `ids.json` beside it. Those are the ids a caller held before the
rebuild, and expecting them to still mean something afterwards is the guarantee
under test.

### 2. Remove the implementation

```bash
mv impl/node /tmp/regen/impl-backup
```

Move, not delete, so a failed run is recoverable. Confirm it is gone before
starting the agent, because an agent that can still read it will use it.

### 3. Regenerate from the knowledge alone

Give an agent the contents of `billing/knowledge/` and nothing else. It must not
see `impl/`, `contracts/`, or this file. Contracts are the exam paper: an agent
that reads them writes code shaped to pass them rather than code that implements
the rules.

`regen-test` from the schema package enforces the isolation and prints the prompt:

```bash
npx -p regen-engineering-schema regen-test --impl impl/node --tree . --stack node
```

Ask for a written list of every question it had to guess at, **before** scoring.
A pass with nineteen guesses is a module that got lucky, and the guess list is
usually more valuable than the result: it is an itemised inventory of what nobody
wrote down.

### 4. Score it, twice

```bash
node contracts/run.mjs                                    # empty database
node contracts/stateful.mjs --judge /tmp/regen/billing.db # the populated one
```

Both matter, and the second is the one this system exists for. An implementation
that drops every table at startup passes the first 18 of 18 and the second 1 of
9, which is measured and reproducible: `fixtures/wrong/server.mjs` is that
implementation, one line different from the correct one.

### 5. Restore

```bash
mv /tmp/regen/impl-backup impl/node
```

Then record the result in `billing/knowledge.lock` under `last_regeneration`,
including the guess count, whatever the outcome. A failure recorded honestly is
more useful than a pass, because it names what to write down next.

## What a failure means, and what it does not

A failed regeneration means one of three things, and they are not the same:

- **The knowledge was insufficient.** This is the finding you want, and the guess
  list tells you exactly where.
- **The model was not up to it.** Run it again with a different one before
  booking the debt. A far cheaper model passing where an expensive one failed has
  happened here before, on corrected knowledge.
- **The harness was flaky.** A port collision, a missing runtime, a wrong field
  name. Three of the failures in this project's history looked like application
  bugs and were test-harness bugs.

A red suite is a hypothesis, not a diagnosis.

## Why this file exists rather than a result

I built this system and wrote its implementation, so I cannot run this test on it
honestly. Any regeneration I produce is contaminated by knowing what the code
already says, which is precisely the failure the rule above exists to prevent.

Recording that plainly is better than running it anyway and reporting a number
that means nothing.
