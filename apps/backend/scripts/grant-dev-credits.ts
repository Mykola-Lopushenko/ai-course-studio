/**
 * Dev-only CLI to grant credits to a workspace for local Task 3B end-to-end
 * testing. This is strictly a thin wrapper around billing.service.ts's own
 * grantCredits() - it does not duplicate or bypass any billing logic, does
 * not touch reservation/charge/release behavior, and does not change the
 * 100-credit stage pricing anywhere. Every credit granted here goes through
 * the same GRANT ledger entry + WorkspaceCreditBalance upsert that any other
 * caller of grantCredits gets (see that function's own doc comment: "Dev/
 * seed/admin credit grant... called directly by a seed script or by
 * tests" - this is that seed-script-equivalent, just standalone rather than
 * wired into `prisma db seed`).
 *
 * Not exposed over HTTP, not called from any startup path, and not an auth
 * bypass - it talks to the database directly, the same way `prisma studio`
 * or a manual psql session would. Intended for local development only.
 *
 * Usage (from apps/backend):
 *   npm run credits:grant -- <email> <amount>
 *
 * Usage (from the repo root):
 *   npm run credits:grant --workspace=apps/backend -- <email> <amount>
 */
import { prisma } from "../src/lib/prisma";
import { grantCredits, getBalance } from "../src/modules/billing/billing.service";

function fail(message: string): never {
  console.error(`grant-dev-credits: ${message}`);
  console.error("Usage: grant-dev-credits <email> <amount>");
  process.exit(1);
}

async function main() {
  const [emailArg, amountArg] = process.argv.slice(2);

  if (!emailArg) {
    fail("missing required argument: <email>");
  }
  if (!amountArg) {
    fail("missing required argument: <amount>");
  }

  const email = emailArg.trim();
  if (!/^\S+@\S+\.\S+$/.test(email)) {
    fail(`"${email}" does not look like a valid email address`);
  }

  const amount = Number(amountArg);
  if (Number.isNaN(amount) || !Number.isInteger(amount) || amount <= 0) {
    fail(`amount must be a positive integer, got "${amountArg}"`);
  }

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    fail(`no user found with email "${email}"`);
  }

  // Task 3A's signup flow provisions exactly one personal Workspace per
  // User (see identity.service.ts's resolveOrCreateUserForProfile), but the
  // schema itself allows a User to own more than one Workspace - so this
  // resolves the same way getPrimaryWorkspaceId's callers implicitly
  // assume, and fails loudly instead of guessing if that assumption ever
  // stops holding for a given user.
  const workspaces = await prisma.workspace.findMany({ where: { ownerId: user.id } });
  if (workspaces.length === 0) {
    fail(`user "${email}" (${user.id}) owns no workspace - nothing to grant credits to`);
  }
  if (workspaces.length > 1) {
    fail(
      `user "${email}" (${user.id}) owns ${workspaces.length} workspaces ` +
        `(${workspaces.map((w) => w.id).join(", ")}) - this script only supports a single, ` +
        `unambiguous workspace per user; resolve which one manually`,
    );
  }
  const workspace = workspaces[0];

  await grantCredits(workspace.id, amount, { reason: "dev_manual_grant", email });

  const balance = await getBalance(workspace.id);
  console.log(
    `Granted ${amount} credit(s) to workspace "${workspace.name}" (${workspace.id}) for ${email}.\n` +
      `New balance: ${balance.availableCredits} available / ${balance.reservedCredits} reserved.`,
  );
}

main()
  .catch((err) => {
    console.error("grant-dev-credits: unexpected error:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
