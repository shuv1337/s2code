import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";

export function supportsDirectIosPush(
  environment: Pick<ExecutionEnvironmentDescriptor, "capabilities"> | undefined,
) {
  return environment?.capabilities.iosPushClaimsV1 === true;
}
