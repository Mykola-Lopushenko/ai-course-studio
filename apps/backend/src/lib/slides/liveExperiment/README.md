# Live planning experiment

Development tooling that can send one real, paid model request. Application code cannot import this folder (a test checks
it), no npm script starts it, and only `anthropicLiveClient.ts` uses the SDK or reads the API key.

A request is sent only when all of the following hold:

1. The packet matches the current script, prompt and wire-schema fingerprints, which are recomputed and never trusted.
2. The user has written an authorization file for that exact packet, including the confirmation phrase and a spending cap.
3. The estimated cost is within the local cap, which has a fixed maximum in `experimentPacket.ts`. This is a local
   estimate, not a limit enforced by the provider.
4. The experiment id has not been used before. A record is created exclusively before dispatch and is never reset, even
   after a timeout, because the provider may already have billed the request.
5. The mode is stated explicitly as live.

There are no automatic retries. `packet`, `authorization-template` and `check` never use the network. Output is written
outside the repository; the `sensitive/` part holds the raw response and must not be committed or shared.

The wire-schema fingerprint is `sha256(version + "\n" + canonicalJson(schema))`, where object keys are sorted and array
order is kept. It is part of the experiment id, the authorization and the transport check.
