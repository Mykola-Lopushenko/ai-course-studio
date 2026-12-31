/**
 * PROTECTED ADMINISTRATIVE CLI for jobs held in OPERATOR_HOLD (UX-3C.5A.4B.5.4-Fix2B / D41). Not exposed over HTTP, not called from any startup path.
 *
 * TRUST BOUNDARY. This script talks to the database directly (the same boundary as `prisma studio`, a psql session or scripts/grant-dev-credits.ts): the ability to RUN it on a host that holds
 * the database credentials IS the authorization. It never trusts an operator name as proof: the name is only recorded for attribution, together with the OS user and host that ran it. There
 * is no per-operator authentication in this repository; restricting who can execute this script on the production host (SSH / deployment access control) is an infrastructure responsibility.
 *
 * DEFAULT IS READ-ONLY. `list` and `inspect` never write. `resolve` without --execute is a DRY RUN (validation only). A real resolution requires ALL of:
 *   --execute  --confirm <the same job id>  --reason "<8..500 printable characters>"  and an operator reference (--operator <ref> or env OPERATOR_HOLD_OPERATOR).
 * The only possible resolution is OPERATOR_HOLD -> FAILED_VALIDATION with one full validated release and NO charge. Output contains fixed fields only: never snapshots, provider payloads,
 * usage metadata or customer content.
 *
 * Usage (from apps/backend):
 *   npm run holds -- list
 *   npm run holds -- inspect <jobId>
 *   npm run holds -- resolve <jobId> --reason "<why>"                                       (dry run)
 *   npm run holds -- resolve <jobId> --reason "<why>" --execute --confirm <jobId> --operator <ref>
 */
import os from "node:os";
import { prisma } from "../src/lib/prisma";
import { inspectHeldJob, issueHostAuthority, listHeldJobs, normalizeResolutionReason, resolveHeldJob } from "../src/modules/generation/operatorHoldResolution";

function fail(message: string): never {
  console.error(`operator-hold: ${message}`);
  console.error('Usage: operator-hold list | inspect <jobId> | resolve <jobId> --reason "<why>" [--execute --confirm <jobId> --operator <ref>]');
  process.exit(1);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) fail(`--${name} needs a value`);
  return v;
}
const has = (args: string[], name: string) => args.includes(`--${name}`);

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "list") {
    const rows = await listHeldJobs(prisma);
    console.log(JSON.stringify({ count: rows.length, jobs: rows }, null, 2));
    return;
  }
  const jobId = rest[0];
  if (!jobId || jobId.startsWith("--")) fail("missing <jobId>");
  if (command === "inspect") {
    console.log(JSON.stringify(await inspectHeldJob(prisma, jobId), null, 2));
    return;
  }
  if (command !== "resolve") fail(`unknown command "${command ?? ""}"`);

  const reasonArg = flag(rest, "reason");
  if (reasonArg === undefined) fail("--reason is required");
  let reason: string;
  try {
    reason = normalizeResolutionReason(reasonArg);
  } catch {
    fail("--reason must be 8-500 printable characters");
  }
  const execute = has(rest, "execute");
  if (execute) {
    if (flag(rest, "confirm") !== jobId) fail("--confirm <jobId> must repeat the exact job id to execute");
    const operator = flag(rest, "operator") ?? process.env.OPERATOR_HOLD_OPERATOR;
    if (!operator) fail("--operator <ref> (or env OPERATOR_HOLD_OPERATOR) is required to execute");
    const authority = issueHostAuthority({ operatorRef: operator, hostUser: os.userInfo().username, hostName: os.hostname() });
    console.log(JSON.stringify(await resolveHeldJob(prisma, { jobId, reason, authority, dryRun: false }), null, 2));
    return;
  }
  // Dry run: validation only (no write is possible on this path). The authority is still required by the service, with a fixed dry-run reference.
  const authority = issueHostAuthority({ operatorRef: "dry-run", hostUser: os.userInfo().username, hostName: os.hostname() });
  console.log(JSON.stringify({ dryRun: true, ...(await resolveHeldJob(prisma, { jobId, reason, authority, dryRun: true })) }, null, 2));
}

main()
  .catch((e: unknown) => {
    console.error(`operator-hold: failed (${e instanceof Error ? e.name : "error"}). Nothing was changed by a failed or unconfirmed step; inspect the job and re-run if needed.`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
