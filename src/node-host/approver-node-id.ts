import { loadDeviceIdentityIfPresentAsync } from "../infra/device-identity-async.js";

/**
 * The id approvals bind to: the node's device id, the one the Gateway lists and routes
 * invokes by. The node-host config's nodeId is only the instance id and is not visible
 * to a phone looking the node up.
 */
export async function loadApproverNodeId(): Promise<string | undefined> {
  return (await loadDeviceIdentityIfPresentAsync())?.deviceId;
}
