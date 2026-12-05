---
title: "SPIFFE JWT-SVID client authentication (preview)"
description: "This guide configures Issuerd to accept SPIFFE JWT-SVIDs as OAuth client assertions. The feature is a preview of draft-ietf-oauth-spiffe-client-auth-02 behavior plus Keycloak-compatible subject…"
---

This guide configures Issuerd to accept SPIFFE JWT-SVIDs as OAuth client assertions. The feature is a **preview** of `draft-ietf-oauth-spiffe-client-auth-02` behavior plus Keycloak-compatible subject lookup. It is disabled by default and does not change existing client authentication, token contents, or grant policy.

## Contents

- [Scope and limitations](#scope-and-limitations)
- [Server and provider configuration](#server-and-provider-configuration)
- [Client configuration and identification](#client-configuration-and-identification)
- [Bundle transport, caching, and rotation](#bundle-transport-caching-and-rotation)
- [Replay protection and DPoP](#replay-protection-and-dpop)
- [Cluster operation](#cluster-operation)
- [Troubleshooting and metrics](#troubleshooting-and-metrics)
- [Rollback](#rollback)
- [Verification](#verification)

## Scope and limitations

- Supported assertion algorithms: RS256, RS384, RS512, ES256, and ES384. Other algorithms, including EdDSA, PS*, and ES512, are rejected even if discovery lists them for another client-authentication method.
- No X509-SVID, WIT-SVID, mTLS, Workload API client/server, SVID issuance, or SPIRE replacement is provided.
- SPIFFE metadata in Client ID Metadata Documents is not supported. Client identity and trust come from the administratively registered client and provider, not an assertion-selected metadata document.
- The assertion audience must be exactly the canonical realm issuer as its only value. Token, PAR, CIBA, device, revocation, and introspection endpoint URLs are not alternate audiences.
- A JWT-SVID is a bearer assertion. TLS, exact audience, short lifetime, and optional unique `jti` are the replay controls. DPoP protects the resulting access token; it does not prove possession of the SVID or prevent an attacker from using a stolen SVID with a new DPoP key.
- Open and token-gated dynamic client registration reject both `spiffe_jwt` and `federated-jwt` and strip `jwt.credential.*`. Configure trust through Admin REST, declarative provisioning, or a validated Keycloak partial import, not DCR.
- PostgreSQL and SQLite use partial unique expression indexes for exact federated-subject lookup. Duplicate-preflight checks require cleanup before migration; legacy duplicate ambiguity remains rejected at runtime. In-memory and JSON backends preserve the same two-row ambiguity detection contract.

## Server and provider configuration

Keep the feature disabled during initial binary rollout, then enable it uniformly on every node:

```toml
[spiffe]
enabled = true
max_assertion_lifetime_secs = 600
allow_keycloak_subject_lookup = true

[outbound_http]
extra_ca_bundle = "/etc/issuerd/private-roots.pem"
allow_private_identity_providers = true
```

`max_assertion_lifetime_secs` defaults to 600 and accepts 1–3600 seconds. A provider's `federatedClientAssertionMaxExpiration` may only reduce that cap. `allow_keycloak_subject_lookup=false` disables only reverse lookup; explicit and direct-SPIFFE-ID resolution still work. `allow_private_identity_providers` relaxes address policy only for an explicitly configured internal bundle endpoint: HTTPS, certificate validation, and the no-redirect rule still apply. Never substitute an HTTP endpoint, a disabled trust manager, or global TLS-verification bypasses.

Create an identity provider with `manage-realm`:

```json
{
  "alias": "spire-prod",
  "provider_id": "spiffe",
  "enabled": true,
  "config": {
    "trustDomain": "spiffe://prod.example.org",
    "bundleEndpoint": "https://spire-bundle.example.org/bundle.json",
    "allowedClockSkew": "30",
    "federatedClientAssertionMaxExpiration": "600",
    "keycloakKeyCompatibility": "false",
    "requireUniqueJti": "false"
  }
}
```

`allowedClockSkew` is 0–300 seconds. Strict mode accepts only explicit `use=jwt-svid` keys. `keycloakKeyCompatibility=true` treats missing `use` as eligible, tries `jwt-svid` first, and falls back to `sig` only when that set is empty; it never relaxes algorithm, curve, subject, audience, time, or signature checks. The endpoint must be an absolute HTTPS URL without userinfo or a fragment. It is never inferred from the assertion's `iss`.

## Client configuration and identification

Create a confidential, enabled OIDC client with service accounts enabled and an exact provider/subject mapping:

```json
{
  "client_id": "payments-api",
  "public_client": false,
  "service_accounts_enabled": true,
  "client_authenticator_type": "federated-jwt",
  "attributes": {
    "jwt.credential.issuer": "spire-prod",
    "jwt.credential.sub": "spiffe://prod.example.org/ns/payments/sa/api"
  }
}
```

The subject must be a canonical SPIFFE ID with a non-empty workload path in the provider's trust domain. It must be unique within the realm. Alias renames and deletion with references are rejected. A federated client's service-account username is derived from its internal UUID rather than exposing the workload path.

Authentication supports three identification forms:

1. Explicit `client_id=payments-api` with the exact registered subject.
2. No `client_id`, using the unique reverse-subject mapping (Keycloak compatibility).
3. No `client_id`, with a registered `client_id` equal to the full SPIFFE ID (Issuerd's direct-ID association; the draft requires a recognized-client association but does not mandate Keycloak's reverse mapping).

If both forms resolve different clients, or duplicate rows exist, authentication fails closed. There is no secret fallback while the configured method is `federated-jwt`; rollback to a secret requires an explicit authenticator change.

Example token request:

```bash
curl --fail-with-body \
  --data-urlencode "grant_type=client_credentials" \
  --data-urlencode "client_id=payments-api" \
  --data-urlencode "client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-spiffe" \
  --data-urlencode "client_assertion=${JWT_SVID}" \
  "https://auth.example.com/realms/myrealm/protocol/openid-connect/token"
```

The shared resolver also covers authorization-code and refresh grants, password grant, token exchange, PAR, CIBA initiation and polling, device initiation and polling, revocation, and introspection. Existing client binding, PKCE, approval, pacing, revocation, and grant policies remain in force.

## Bundle transport, caching, and rotation

Bundles are public trust documents, never credentials to embed in logs or audit representations. Transport enforces a 1 MiB response cap, JSON/JWK validation, CA verification, and no redirects. Raw JSON parsing rejects duplicate top-level and per-JWK members rather than accepting last-key-wins trust material. Unknown clients are rejected before any bundle request.

Cached bundles honor `spiffe_refresh_hint`, clamped to 30–3600 seconds (default 300). Warm authentication does not require a bundle request. Unknown `kid` values get a bounded forced refresh, followed by a 60-second distributed cooldown. Failed cold or expired-cache retrieval also gets a shared 60-second failure cooldown; successful peer retrieval clears it. Each process shares per-provider single-flight locks across all request-local refreshers.

Sequence rollback, sequence-less downgrade, and actual equal-sequence content conflicts are rejected. JWK array order alone is not a content conflict. Expired bundles and cache/fetch failures fail closed; there is no stale-grace acceptance in this preview.

For SPIRE authority rotation, publish the new key before activation and allow 3–5 refresh-hint intervals for propagation. Activate only after every node has the new key, and retain the old key until every old SVID has expired or is intentionally rejected. Activating a previously published authority may reorder the same keys without changing `spiffe_sequence`; that is not a conflict. Provider updates, disable/delete, and partial-import invalidation clear bundle and cooldown state.

## Replay protection and DPoP

By default, cached/repeated SVIDs and missing `jti` are accepted for SPIRE interoperability. Set `requireUniqueJti=true` only for providers whose workloads can obtain a fresh SVID for **every** client-authenticated call. In this mode:

- `jti` is required and atomically single-use per realm and internal client UUID.
- Token, refresh, PAR, CIBA, device, revocation, and introspection calls each need a fresh SVID, including retries after a downstream DPoP or grant failure.
- Repeating a `jti` on the same or another Redis-backed node is rejected.
- Replay-marker TTL is `exp - now + allowedClockSkew`, bounded by the maximum remaining acceptance window (`max_assertion_lifetime + 2 * allowedClockSkew`). A marker therefore cannot expire while the same assertion remains valid during clock-skew leeway.
- Replay markers are volatile: an in-memory restart or Redis wipe removes them. Use persistent Redis when replay state must survive those events. Bundle and negative-subject caches are also ephemeral and are rebuilt after recovery.

A DPoP proof can be sent with a valid SPIFFE assertion. The access token then retains its normal `cnf.jkt` binding. DPoP does not make the SVID itself single-use.

## Cluster operation

Use the same feature flag, maximum lifetime, issuer URL, provider configuration, CA roots, and Redis policy on every node. Shared PostgreSQL stores configuration and signing keys; Redis shares bundle state, cooldowns, and replay markers. Endpoint/provider/client mutations invalidate peer cache state. Mixed-flag discovery is tested as a negative rollout case only and must not be used as a production rollout model.

Unique-`jti` enforcement requires a cache that preserves atomic increments across nodes. Cache failures and unavailable bundle retrieval produce generic retryable errors, never unsigned acceptance. Invalid credentials and mappings retain the endpoint's uniform `invalid_client` response.

## Troubleshooting and metrics

`GET /metrics` exposes authentication, bundle-refresh, forced-`kid`-refresh, and replay-rejection counters. Labels are fixed outcome/reason values; no workload identity, client ID, key ID, assertion, or bundle URL is exported. Scrape every node. See [Monitoring](/monitoring/) for the exact series.

Common responses:

- `invalid_client`: malformed/expired assertion, wrong audience or subject, unknown client/provider, disabled configuration, duplicate mapping, unknown key, or replay.
- `temporarily_unavailable`: bundle transport/validation failure, expired cache during an outage, or a storage/cache dependency failure. Retry after the failure cooldown or correct the provider configuration.
- Admin `400`: invalid provider/client configuration, including plain HTTP endpoints.
- Admin `409`: provider alias rename or deletion with client references.

Routine logs and metric labels contain no assertions, raw SPIFFE IDs, bundle bodies, or sensitive bundle URLs. Admin audit representations use the same redaction, and `AdminEvent.auth_client_id` stores the ordinary public client ID only for non-SPIFFE clients; federated and direct-SPIFFE-ID actors use their pseudonymous log label instead.

## Rollback

Disable the affected provider or client for immediate containment. Already-issued access tokens retain their ordinary Issuerd validity rules. Disable the feature flag on every node during a controlled window if the whole preview must be withdrawn.

Refresh, offline, device, and CIBA flows that need new tokens will fail after SPIFFE rollback unless another authentication method is deliberately provisioned. Existing access tokens are not an authentication fallback. An older binary that does not know `federated-jwt` may fail to deserialize those clients; use an explicit, tested migration/downgrade runbook instead of assuming binary rollback is safe.

## Verification

The additive isolated rig in `rig/spiffe/` exercises real SPIRE Workload API SVIDs, native CA-verified bundles, two Issuerd nodes with PostgreSQL/Redis, failure injection, rotation, mixed flags, and legacy authentication. It has separate containers, networks, volumes, realm, and test certificates; it does not modify public demos. See its README for the current commands and evidence limits. Rig evidence is engineering compatibility evidence, not production adoption, external certification, or a GA claim.
