import { throwCollectedErrors } from "../infra/error-graph-internal.js";
import { ensureOpenClawCliOnPath } from "../infra/path-env.js";

const DEFAULT_NODE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export function ensureNodePathEnv(): string {
  ensureOpenClawCliOnPath();
  const current = process.env.PATH ?? "";
  if (current.trim()) {
    return current;
  }
  process.env.PATH = DEFAULT_NODE_PATH;
  return DEFAULT_NODE_PATH;
}

export async function settleNodeHostCleanup(
  owners: Array<Promise<unknown> | undefined>,
): Promise<void> {
  const results = await Promise.allSettled(owners.filter((owner) => owner !== undefined));
  const errors = [
    ...new Set(results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))),
  ];
  throwCollectedErrors(errors, "node-host runtime cleanup failed");
}
