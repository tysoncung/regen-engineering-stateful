# A second contract runner, in Python

Same contracts, same eighteen scenarios, no shared code with `contracts/run.mjs`.
Standard library only.

```bash
python3 contracts/python/run.py
python3 contracts/python/run.py --base http://127.0.0.1:8099
```

This exists to answer one question, posed as
[issue #8](https://github.com/tysoncung/regen.engineering/issues/8) on the
methodology: **is the contract vocabulary accidentally shaped by JavaScript?**

The methodology claims knowledge outlives the stack. Until this file existed,
that claim rested on runners written in one language by one person, which is not
evidence of anything.

## The answer: no, and here is the evidence

Every one of the eighteen scenarios translated directly. Not one required
inventing a concept the contract did not contain, and not one required consulting
`run.mjs` to work out what was meant. The `CT-*.md` files were sufficient on
their own.

That is the result, and it is a boring result, which is the good outcome.

The reason it went that way is visible in the contract text itself:

> **Given** a subscriber with methods ending 4242 then 1881, where 4242 is default
> **When** a client DELETEs the method ending 4242
> **Then** the response is HTTP 204
> **And** the method ending 1881 is the default

There is nothing in there but HTTP and domain language. No object shapes, no
framework, no assertion library, no language keyword. REP-0002's rule that
contracts live at the interface boundary is what produces that, and this is the
first evidence that the rule does what it claims rather than merely sounding
right.

## The friction that did exist, recorded rather than smoothed over

**None of it was in the contracts.** All of it was in the plumbing, and it is
worth listing precisely because it is the boring kind:

- `urllib` raises on 4xx and 5xx rather than returning them, so every deliberate
  409 and 404 arrives as an exception. Fifteen of the eighteen scenarios assert
  on an error status, so this is not an edge case, it is the main path. Wrapping
  it took four lines.
- A 204 has no body, and a naive `json.loads` on an empty string throws.
- `urlopen` has no default timeout. The first run of this file hung, and it took
  a probe to establish it was not a deadlock in the service.
- The spawned Node process inherited stderr, which leaked it into whatever pipe
  the script's output went to, so `run.py | tail` waited forever for a writer
  that had outlived the script. That one looked exactly like a hung test suite
  and was not.

Two of those four cost more time than translating all eighteen scenarios
combined. If the contracts had been the hard part, that ratio would be reversed.

## What this does not establish

Python and JavaScript are close relatives. Both have first-class HTTP clients,
JSON as a native shape, and dictionaries. A runner in a language with a static
type system and no dynamic JSON would face real questions that neither of these
had to answer: what type is a field the contract says may be null, and what
happens when a response carries a key the contract never mentioned.

So this is one data point against the vocabulary being JavaScript-shaped, not
proof that it is stack-neutral. [Issue #8](https://github.com/tysoncung/regen.engineering/issues/8)
stays open as an invitation for a third runner in something less similar, and a
finding there would be worth a REP.
