import { sha256 } from "@noble/hashes/sha2";
import * as Hex from "effect/encoding/Hex";

export function hashIosPushClaim(token: string): string {
  return Hex.encode(sha256(new TextEncoder().encode(`ios-push-claim:v1:${token.toLowerCase()}`)));
}
