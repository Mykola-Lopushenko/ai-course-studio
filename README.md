# AI Agent Course Builder

AI Agent Course Builder is a course production platform that coordinates AI-assisted research, instructional design, curriculum development, and lesson production in a single workspace.

The application models course creation as a sequence of dependent, reviewable artifacts rather than a single generation request. Each stage preserves its inputs and outputs, allowing creators to revise content, approve intermediate results, and regenerate dependent materials as the course evolves.

## Course production workflow

```mermaid
flowchart LR
    Intake[Course intake] --> Brief[Course brief]
    Brief --> Research[Research]
    Research --> Strategy[Instructional strategy]
    Strategy --> Outline[Curriculum outline]
    Outline --> Script[Lesson scripts]
    Script --> Slides[Slide decks]
    Script --> Voice[Narration]
    Slides --> Video[Video]
    Voice --> Video
```

The workflow includes course-level planning and lesson-level production. Content generation, review, editing, approval, and regeneration are distinct operations.

| Capability | Current implementation |
| --- | --- |
| Course management | Course library, multi-step intake, editable briefs, source management, archive and restore |
| Course development | Research, instructional strategy, curriculum outlines, and lesson scripts |
| Editing and review | Version history, approval states, dependency freshness, autosave, rich-text editing, navigation protection |
| AI generation | Claude-backed structured text generation and deterministic mock providers |
| Presentations | Structured slide decks, slide planning foundations, and editable PowerPoint export |
| Narration | ElevenLabs text-to-speech integration and versioned audio artifacts |
| Video | Domain and generation-job foundation; mock renderer |
| Billing | Generation quotes, credit accounting, provider-spend controls, and Stripe Checkout integration |

**Development status:** Active development. Core workflows and provider integrations are implemented. Presentation, media, and user experience improvements remain in progress; production release validation is not complete.

## System architecture

The repository is a TypeScript monorepo with a React client, an Express API, a PostgreSQL-backed domain model, and shared runtime schemas. External services are accessed through provider interfaces rather than directly from UI components or domain entities.

```mermaid
flowchart TB
    Client[React application] --> API[Express REST API]
    API --> Services[Domain services]
    API --> Auth[Identity and sessions]
    Services --> DB[(PostgreSQL / Prisma)]
    Auth --> DB
    Services --> Worker[Generation jobs and worker]
    Worker --> DB
    Worker --> Adapters[Provider adapters]
    Adapters --> Claude[Claude or mock AI]
    Adapters --> Media[Presentation and media providers]
    Worker --> Storage[Artifact storage]
    Services --> Storage
    Services --> Billing[Credit accounting]
    Billing --> DB
    Billing --> Stripe[Stripe]
    Shared[Shared Zod schemas and types] -.-> Client
    Shared -.-> API
```

### Design principles

- **Explicit domain boundaries.** Identity, courses, research, strategy, outline, scripts, slides, voice, generation, and billing are organized as backend modules.
- **Structured generation.** Provider-specific requests and responses are isolated behind adapters. Zod schemas define expected output contracts and validate data before it is persisted.
- **Durable execution.** Generation jobs are persisted in PostgreSQL. Worker ownership, recovery paths, and checkpointing support interruption handling and reduce the risk of duplicate paid execution.
- **Versioned artifacts.** Generated content is associated with its source versions. Approval and freshness rules capture which materials may need review or regeneration when upstream inputs change.
- **Cost-aware operations.** Generation quotes, credit reservations, settlement, and provider-spend tracking are modeled separately from content generation.
- **Shared contracts.** Common TypeScript types and Zod schemas are consumed by both frontend and backend workspaces.

### Generation lifecycle

```mermaid
flowchart LR
    Request[Generation request] --> Quote[Quote and eligibility]
    Quote --> Job[Job creation]
    Job --> Worker[Worker execution]
    Worker --> Provider[Provider / renderer]
    Provider --> Validation[Output validation]
    Validation --> Persist[Persist version or artifact]
    Persist --> Review[Human review]
    Worker -.-> Recovery[Failure / recovery handling]
```

Generation stages share a common job infrastructure, with stage-specific validation and persistence. The accounting lifecycle is tracked alongside jobs; failures and recovery are handled explicitly rather than treating every retry as a new request.

### Identity and access

Authentication uses Google OAuth/OIDC and server-side sessions. The API includes workspace-scoped resource access, CSRF protection for state-changing requests, and rate limiting. A development-only mock identity provider supports local workflows and automated testing without external credentials.

## Technology stack

| Layer | Technologies |
| --- | --- |
| Frontend | React, TypeScript, Vite, React Router, Tailwind CSS, TanStack Query, React Hook Form, Lexical, Motion |
| Backend | Node.js, Express, TypeScript, REST, Zod |
| Persistence | PostgreSQL, Prisma ORM |
| External integrations | Anthropic Claude API, ElevenLabs, PptxGenJS, Stripe, Google OAuth |
| Verification | Vitest, React Testing Library, Supertest, Playwright |
| Development tools | npm workspaces, Docker Compose, ESLint, Prettier |

## Repository structure

```text
apps/
  frontend/          Web application, editors, routing, hooks
  backend/
    prisma/          Database schema and migrations
    src/modules/     Domain services and API endpoints
    src/providers/   External service adapters
packages/
  shared/            Shared schemas and TypeScript types
e2e/                 Cross-application Playwright tests
docs/                Technical design and implementation notes
docker-compose.yml   Local PostgreSQL
```

## Local development

### Prerequisites

- Node.js 20 or later
- npm 10 or later
- Docker with Compose, or an existing PostgreSQL instance

### Setup

```bash
npm install
cp apps/backend/.env.example apps/backend/.env
cp apps/frontend/.env.example apps/frontend/.env
docker compose up -d
npm run prisma:migrate
npm run dev
```

To sign in locally without Google credentials, set `DEV_MOCK_AUTH_ENABLED="true"` in `apps/backend/.env`. This sign-in accepts any email address, works only with `NODE_ENV=development`, and must never be reachable from a network you do not control.

| Service | Local URL |
| --- | --- |
| Web application | http://localhost:5173 |
| API health endpoint | http://localhost:4000/api/health |

The root development command builds the shared workspace before launching the frontend and backend. If running the applications separately:

```bash
npm run build --workspace=packages/shared
npm run dev:backend
npm run dev:frontend
```

### Configuration

Use the application-specific environment examples as the configuration reference. The backend validates configuration during startup.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection |
| `NODE_ENV` | Required, no default: `development`, `test`, or `production` |
| `SESSION_SECRET` | Server-side session protection. In production the backend refuses to start without a random value of at least 32 characters |
| `DEV_MOCK_AUTH_ENABLED` | Development-only sign-in without credentials; off by default and refused in production |
| `AI_PROVIDER` | Text generation provider: `mock` or `anthropic` |
| `ANTHROPIC_API_KEY` | Required when Anthropic generation is selected |
| `TTS_PROVIDER` | Narration provider: `mock` or `elevenlabs` |
| `ELEVENLABS_API_KEY` | Required when ElevenLabs narration is selected |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth credentials |
| `GOOGLE_OAUTH_REDIRECT_URI` | OAuth callback URI |
| `VITE_API_BASE_URL` | Frontend API base URL |

For local development, use mock generation and narration providers with the development-only mock sign-in. Real provider calls require credentials and may incur charges. Never commit populated environment files or credentials.

Prices, the target margin, and spend limits in this repository are example values. Set them in `apps/backend/.env` and in the credit catalog (`packages/shared/src/schemas/catalog.ts`) before accepting payments.

For local Google sign-in, configure the OAuth application's authorized redirect URI as `http://localhost:4000/api/identity/oauth/google/callback` and set the corresponding backend environment variables.

## Verification

```bash
npm run typecheck
npm run lint
npm test
npm run test:e2e
npm run build
```

The test suite includes unit, API, component, and end-to-end coverage for domain behavior, schema validation, authentication, job processing, accounting, editing, and navigation. End-to-end tests require the appropriate local environment and Playwright browsers. Live provider integrations and release-specific configuration require separate verification.

`npm test` skips the PostgreSQL integration suites unless `SLIDE_PLAN_DB_TEST_URL` names a dedicated, disposable test database with all migrations applied. Use a server set to UTC; the required database name is stated at the top of each suite. The Playwright suite currently contains one smoke test for the public landing page.

## Technical documentation

- [AI provider integration](docs/ai-providers.md)
- [Presentation rendering pipeline](docs/presentation-pipeline.md)
- [Voice generation](docs/voice-generation.md)
- [Video generation foundation](docs/video-generation.md)

These documents describe implementation decisions at their respective milestones; current code and configuration are authoritative where behavior has evolved.

## Security

See [SECURITY.md](SECURITY.md) for configuration safeguards, known limitations, and how to report a vulnerability.

## License

All rights reserved. See [LICENSE](LICENSE). Third-party components keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
