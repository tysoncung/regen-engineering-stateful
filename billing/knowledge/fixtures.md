# The representative dataset

A fixture is knowledge, not test scaffolding, because **what counts as
representative is a domain judgement** and nothing in the code can make it.

[fixtures/representative.json](../../fixtures/representative.json) holds the
data. This file holds the reasoning, which is the part that matters and the part
that would otherwise exist only in whoever chose the rows.

## What it has to contain, and why each one is there

**A subscriber with no given name.** MIG-001's backfill produces this for any
name that had no space in it, roughly one row in forty at the time it ran. It is
a real, permanent state and not a defect, and an implementation that treats a
null `given_name` as missing data will produce a subscriber page reading "null
Prince" for those people. An empty database never contains one.

**A subscriber whose given name has a space in it.** "Maria Consuelo" as a given
name, from a source string with three spaces. This is the row where MIG-001's
split-on-the-last-space rule made a choice that may well be wrong for the person
involved. Keeping one in the fixture makes the cost visible rather than
theoretical.

**A cancelled subscriber holding an ended subscription and a payment method.**
BR-003 says the record survives cancellation. A regenerated implementation that
quietly deletes on cancel, which is the intuitive reading of the word, passes
every empty-database test and destroys this row.

**Two subscribers sharing a plan, where the plan's price has changed since one
of them started.** BR-004 says both report the current price. This is the exact
shape MIG-004 removed the stored copy to fix, and the only way to catch a
regenerated implementation that helpfully reintroduces one.

**A subscriber with three payment methods where the default is not the newest
and not the oldest.** BR-005's invariant is easy to satisfy accidentally when
there is one method, or when the default happens to be first. The middle case is
where an implementation that assumes "default means most recent" breaks.

**A subscriber with no payment methods at all.** The state every subscriber
starts in, and the one where "exactly one default" must mean zero.

## What it deliberately does not contain

No volume. Six subscribers, not six thousand. This fixture exists to catch
behaviour that depends on the *shape* of pre-existing data, and a performance
question needs a different dataset and a different test.

No personal data resembling anyone real. The names are chosen from people long
dead or obviously invented.

## Counting matters as much as checking

Every row above is checked by an assertion that names it. That turned out not to
be enough, and a reader spotted why: assertions that look up specific rows say
nothing about rows nobody asked about.

Deleting Prince's only payment method leaves nine of ten assertions passing. The
null-given-name check reads his names and not his cards; nothing else mentions
him at all.

So the totals are asserted too, derived from this fixture rather than hardcoded:
payment methods and active subscriptions across the whole dataset. A count is a
weak assertion on its own and it covers the thing a named lookup structurally
cannot, which is absence.

## The risk this carries

A fixture can become a second source of truth about behaviour. If a rule is
implicit in the fixture and stated nowhere else, the tests encode something no
knowledge item says, and changing the rule means changing data whose meaning is
undocumented.

The guard is that every row above exists **because of a numbered rule or a
migration**, named here. A row that cannot be justified by pointing at one does
not belong, and adding one without saying why is how this decays.
