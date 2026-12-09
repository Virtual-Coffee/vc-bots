# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

**Layout: single-context.** One `CONTEXT.md` and one `docs/adr/` at the repo root.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root: the glossary of domain terms.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

Note that `CLAUDE.md` at the repo root already carries the architectural orientation (request flow, invariants, the co-working Durable Object, reminders, conventions). Read it alongside these; `CONTEXT.md` is for domain vocabulary, not a duplicate of it.

## File structure

```
/
├── CONTEXT.md
├── docs/
│   ├── adr/
│   │   └── NNNN-<slug>.md
│   └── agents/          ← this file, plus issue-tracker.md and triage-labels.md
└── src/
```

The code reviewer (CodeRabbit) reads every `docs/adr/*.md` through the `knowledge_base.code_guidelines` glob in `.coderabbit.yaml`, so a new ADR needs no registration step.

If this repo ever splits into genuinely separate contexts, add a root `CONTEXT-MAP.md` pointing at one `CONTEXT.md` per context, with context-scoped decisions under `src/<context>/docs/adr/`.

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `CONTEXT.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0003 (Zoom events serialized in the DO), but worth reopening because…_
