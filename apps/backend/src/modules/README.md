# Backend modules

`health/` is the pattern every future module
follows: a `*.routes.ts`, `*.controller.ts`, and `*.service.ts` (add
`*.data.ts` once a module needs its own Prisma queries beyond simple
CRUD). Deliberately not scaffolded as empty folders ahead of time -
that would be unnecessary abstraction.

Module responsibilities (existing and planned):

| Module | Owns |
|---|---|
| identity | Users, sessions, verification, preferences |
| workspace | Projects, course graph, versions, permissions |
| workflow | Stage state, staleness, approvals, activity |
| generation | Job planning, prompt assembly, provider adapters, schema validation, retries |
| research | Queries, retrieval, source records, citations, competitor records |
| artifacts | Files, previews, renderers, manifests, signed downloads |
| billing | Plans, entitlements, credit grants/reservations/charges/refunds |
| notifications | In-app and email event handling |
| analytics | Event emission and metric properties |
| admin | Operational search, support actions, provider/feature configuration |

Add a module's folder when a task actually implements it, not before.
