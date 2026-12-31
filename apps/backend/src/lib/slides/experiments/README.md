# Offline slide-planning experiments

Development tooling. It is not connected to any route, worker or service. The offline runner replays a scripted planner
response (test data, not model output) through the real pipeline: script fingerprint, sentence index, prompt, draft parse,
sentence resolution, assembly, plan validation, review packet and evaluation render. It opens no network connection and
reads no API key.

## Trust boundaries

- The model refers to lesson text only through application-generated sentence ids. Offsets, quotes, fingerprints,
  validation states and approvals supplied by a model are rejected.
- `FAIL` and `INCONCLUSIVE` validation results block rendering. No decision file overrides them.
- Offline review decisions are a simulation. A reviewer id in a local file is not an authenticated identity.
- The lessons in `syntheticLesson.ts` are synthetic test fixtures.

## Running (from `apps/backend`)

```bash
npx tsx src/lib/slides/experiments/runOfflinePlanningExperiment.ts \
  --fixture synthetic-customer-support --scenario A --output "/absolute/path/outside/the/repository"
```

- `--output` must be an absolute path outside the repository that does not exist or is empty. Links that lead back into the
  repository are rejected, and nothing is overwritten.
- `--scenario` is one of `A B C D E F F-fail G`; `--mode` is `evaluation` (default) or `strict`;
  `--decisions <file>` loads offline review decisions.

`realPlanningDryRunCli.ts` prints the estimated cost and request details for a real planning call without sending one.
Code that can send a real request lives in [`../liveExperiment`](../liveExperiment/README.md).
