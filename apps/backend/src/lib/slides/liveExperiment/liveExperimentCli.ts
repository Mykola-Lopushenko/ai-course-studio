import { readFileSync } from "node:fs";
import { buildExperimentPacket } from "./experimentPacket";
import { authorizationTemplate } from "./liveAuthorization";
import { parseExperimentPacket } from "./experimentPacket";
import { createLiveAnthropicClient } from "./anthropicLiveClient";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "../planner/claudeMessagesTransport";
import { runLiveExperiment, type LiveRunResult } from "./liveExperimentRunner";

/**
 * Pre-15C Milestone P3B-2B.1 (READINESS ONLY). Experimental CLI. It is NOT run by this milestone, has no npm script,
 * and is not reachable from the application.
 *
 * Commands:
 *   help                     print usage (no network)
 *   packet [--markdown]      print the experiment packet for the approved fixture (no network)
 *   authorization-template   print a BLANK authorization template: consent fields are empty (no network)
 *   check                    readiness check of packet + authorization + paths (no network, no state change)
 *   run                      only with the explicit argument "--mode LIVE"; refuses on any missing or mismatched input
 *
 * `run` never infers authorization from the environment: the authorization is a separate file that the user writes.
 * Output never contains the API key.
 */
function arg(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function readJson(path: string | undefined, what: string): unknown {
  if (!path) throw new Error(`${what}: a file path is required`);
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    throw new Error(`${what}: the file could not be read as JSON`);
  }
}

const HELP = [
  "P3B-2B.1 live experiment readiness tool (experimental, not wired into the application).",
  "",
  "  help                       this text",
  "  packet [--markdown]        print the experiment packet (no network)",
  "  authorization-template --packet <file>",
  "                             print a blank authorization template (you must fill in consent yourself)",
  "  check --packet <file> --authorization <file> --state-dir <dir> --output-dir <dir>",
  "                             readiness check only (no network, no state change)",
  "  run   (same inputs as check, plus an explicit live-mode argument; see the README)",
  "",
  "Nothing here runs a live request unless every input is supplied and the live mode is stated explicitly.",
].join("\n");

export async function main(argv: readonly string[], out: (s: string) => void): Promise<number> {
  const cmd = argv[0] ?? "help";
  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    out(HELP);
    return 0;
  }
  if (cmd === "packet") {
    const { packet, markdown } = await buildExperimentPacket();
    out(argv.includes("--markdown") ? markdown : JSON.stringify(packet, null, 2));
    return 0;
  }
  if (cmd === "authorization-template") {
    out(
      JSON.stringify(
        authorizationTemplate(parseExperimentPacket(readJson(arg(argv, "--packet"), "packet"))),
        null,
        2,
      ),
    );
    return 0;
  }
  if (cmd !== "check" && cmd !== "run") {
    out(`unknown command\n\n${HELP}`);
    return 2;
  }
  const live = cmd === "run" && arg(argv, "--mode") === "LIVE";
  if (cmd === "run" && !live) {
    out("refused: `run` requires the explicit argument --mode LIVE. Nothing was sent.");
    return 2;
  }
  let packet: unknown;
  let authorization: unknown;
  try {
    packet = readJson(arg(argv, "--packet"), "packet");
    authorization = argv.includes("--authorization")
      ? readJson(arg(argv, "--authorization"), "authorization")
      : null;
  } catch (e) {
    out(`refused: ${e instanceof Error ? e.message : "invalid input"}. Nothing was sent.`);
    return 2;
  }
  const stateDir = arg(argv, "--state-dir");
  const outputDir = arg(argv, "--output-dir");
  if (!stateDir || !outputDir) {
    out("refused: --state-dir and --output-dir are required. Nothing was sent.");
    return 2;
  }
  const res: LiveRunResult = await runLiveExperiment({
    mode: live ? "LIVE" : "DRY_RUN",
    packet,
    authorization,
    stateDir,
    outputDir,
    ...(live
      ? {
          clientFactory: () => createLiveAnthropicClient({ timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS }),
        }
      : {}),
  });
  out(JSON.stringify(res, null, 2));
  return res.status === "REFUSED_BEFORE_DISPATCH" ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2), (s) => process.stdout.write(`${s}\n`)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`failed: ${e instanceof Error ? e.name : "error"}\n`);
      process.exit(2);
    },
  );
}
