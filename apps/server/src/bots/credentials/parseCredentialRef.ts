import {
  CredentialRef,
  CredentialRefInvalid,
  isBotCredentialReferenceName,
} from "@t3tools/contracts/bots";

export function parseCredentialRef(value: string): CredentialRef | CredentialRefInvalid {
  return isBotCredentialReferenceName(value)
    ? CredentialRef.make(value)
    : new CredentialRefInvalid({});
}
