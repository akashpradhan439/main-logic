import { Oprf, OPRFServer, EvaluationRequest, randomPrivateKey } from "@cloudflare/voprf-ts";

const SUITE = Oprf.Suite.P256_SHA256;

export class InvalidBlindedElementError extends Error {
  constructor() {
    super("Invalid blinded element");
    this.name = "InvalidBlindedElementError";
  }
}

/**
 * Generates a random 32-byte seed for the server's OPRF key.
 */
export async function generateOprfSeed(): Promise<Uint8Array> {
  return randomPrivateKey(SUITE);
}

function parseBlindedElement(blindedElementBytes: Uint8Array): EvaluationRequest {
  try {
    return EvaluationRequest.deserialize(SUITE, blindedElementBytes);
  } catch {
    // Accept clients that send the compressed P-256 element itself instead of
    // the full serialized EvaluationRequest. Wrap it with the protocol's
    // u16 big-endian element count (1 element).
    if (blindedElementBytes.length !== 33) {
      throw new InvalidBlindedElementError();
    }
    const wrapped = new Uint8Array(2 + blindedElementBytes.length);
    wrapped[0] = 0x00;
    wrapped[1] = 0x01;
    wrapped.set(blindedElementBytes, 2);
    try {
      return EvaluationRequest.deserialize(SUITE, wrapped);
    } catch {
      throw new InvalidBlindedElementError();
    }
  }
}

/**
 * Validates a blinded element payload without performing OPRF evaluation.
 * Throws InvalidBlindedElementError if malformed.
 */
export function validateBlindedElement(blindedElementBytes: Uint8Array): void {
  parseBlindedElement(blindedElementBytes);
}

/**
 * Evaluates the blinded element sent by the client using the server's OPRF seed.
 * 
 * @param blindedElementBytes The serialized EvaluationRequest from the client
 * @param oprfSeed The server's secret seed for this user
 * @returns The serialized Evaluation to send back to the client
 */
export async function oprfEvaluate(
  blindedElementBytes: Uint8Array,
  oprfSeed: Uint8Array
): Promise<Uint8Array> {
  const server = new OPRFServer(SUITE, oprfSeed);
  const evalReq = parseBlindedElement(blindedElementBytes);
  const evaluation = await server.blindEvaluate(evalReq);
  return evaluation.serialize();
}
