# AI Assistant API — Client Reference

## Overview

A conversational assistant personalized to each user (name, bio, interests, H3 location, language preference). Replies are always prose text plus an optional `cards` array of structured data that the client renders inline with the chat bubble. Five card types exist:

| Card type      | Source                                              | UI shape                                  |
|----------------|-----------------------------------------------------|-------------------------------------------|
| `places`       | Foursquare Places API                               | Horizontally scrollable list of place tiles |
| `events`       | Google Events (via n8n + Playwright + Azure AI Foundry parser)  | Vertical list of event tiles               |
| `place_detail` | Foursquare Places API (`/places/{id}`)              | Full-bleed detail sheet (one place)        |
| `connections`  | Supabase (the user's accepted connections)          | Chooser list when a named connection is ambiguous |
| `people`       | Supabase (people physically near the user, not yet connected) | Chooser/discovery list ("who's around me") |

Chat history is stored **client-side** for privacy — the server stores no assistant messages. On each turn, the client passes its recent local `history` (up to 60 messages / 30 turns, oldest first), optional compacted `summary`, and `rememberedConnectionIds` to the stateless endpoints:

- `POST /assistant/chat` — send a turn (with optional local history + summary), get a reply + cards + `rememberedConnectionIds`.
- `POST /assistant/compact` — compact older local turns into a concise `summary` when approaching the history window limit.

Provider-side prompt/KV prefix caching (OpenAI / Gemini) handles prompt-prefix reuse across turns automatically when the client appends new turns to `history`.

Transport is HTTPS. All requests and responses are JSON.

---

## Authentication

Every endpoint requires a JWT access token in the `Authorization` header.

```
Authorization: Bearer <access_token>
```

**Token payload:**

| Field   | Type           | Description                  |
|---------|----------------|------------------------------|
| `sub`   | string (UUID)  | Authenticated user ID        |
| `phone` | string         | User's phone number          |
| `type`  | `"access"`     | Must be `"access"`           |
| `iat`   | number         | Issued-at (Unix timestamp)   |
| `exp`   | number         | Expiry (Unix timestamp)      |

**Auth failure — 401 Unauthorized:**

```json
{ "success": false, "error": "common.errors.auth_required" }
```

Returned when the `Authorization` header is missing, malformed, the token is expired, or the token type is not `"access"`.

---

## Common Response Envelope

Every response follows the same outer shape:

**Success:**
```json
{ "success": true, ... }
```

**Failure:**
```json
{ "success": false, "error": <string | object> }
```

`error` is either:
- A **translation key** (e.g. `"common.errors.unable_to_process"`) — show it via your i18n layer.
- A **Zod field-error object** on 400 validation failures — see [Validation Errors](#validation-errors).

---

## Card Type Reference

`cards` is a discriminated union keyed by `type`. The shape of `data` depends on `type`.

### `places` card

```ts
{
  type: "places",
  data: Place[]
}
```

### `events` card

```ts
{
  type: "events",
  data: EventResult[]
}
```

### `place_detail` card

```ts
{
  type: "place_detail",
  data: Place    // single object, not an array
}
```

### `connections` card

Returned only when a connection the user named matches **more than one** accepted
connection. Render a chooser; on tap, send a follow-up `/assistant/chat` turn with
`connectionUserId` set to the chosen `userId` (see [Connection-aware planning](#connection-aware-planning)).

```ts
{
  type: "connections",
  data: ConnectionMatch[]
}

type ConnectionMatch = {
  userId: string;     // accepted-connection user id; echo back as connectionUserId
  name: string;       // "First Last"
  interests: string[];
};
```

### `people` card

Returned when the user asks the assistant to discover people physically around
them ("who's around me", "anyone nearby into climbing?"). The list contains people
the user is **not** already connected to, ranked by shared interests then proximity
(capped at 10). On tap, send a follow-up `/assistant/chat` turn with `personUserId`
set to the chosen `userId` to lock that person in as the planning companion (see
[Nearby-people discovery](#nearby-people-discovery)).

```ts
{
  type: "people",
  data: NearbyPerson[]
}

type NearbyPerson = {
  userId: string;            // discovered user id; echo back as personUserId
  name: string;              // "First Last"
  interests: string[];       // all of their interests
  sharedInterests: string[]; // intersection with the requesting user's interests
  coords: { lat: number; lng: number } | null;  // approximate (H3 cell centroid); null if unknown
  isNearby: boolean;         // true if in the same / a neighboring H3 cell right now
  proximityCount: number;    // how many recent hex-overlap encounters with this person
};
```

> `coords` is derived from a coarse H3 cell, not a precise GPS fix — use it for
> rough distance/sorting hints only, never as a pin-accurate location.

### `Place` object

| Field      | Type     | Required | Notes                                                                  |
|------------|----------|----------|------------------------------------------------------------------------|
| `placeId`  | string   | yes      | Stable Foursquare ID. **Use this when the user taps the card.**        |
| `name`     | string   | yes      | Display name.                                                          |
| `address`  | string   | yes      | Formatted address. May be a single token like `"IN"` for low-detail records — render conservatively. |
| `lat`      | number   | yes      | May be `0` if Foursquare didn't return coords. Treat `0,0` as "missing". |
| `lng`      | number   | yes      | Same caveat as `lat`.                                                  |
| `rating`   | number   | no       | Only present on enriched calls; usually absent on default-tier results. |
| `types`    | string[] | yes      | Foursquare category names, e.g. `["Coffee Shop","Café"]`. May be `[]`. |
| `website`  | string   | no       | URL. Present mostly on `place_detail` results.                         |
| `imageUrl` | string   | no       | Full-size Foursquare photo URL. Sourced from Foursquare's **Premium** `photos` field, so it is **frequently absent** (the server falls back to core fields when photos aren't available/billable). Applies to both `places` and `place_detail` cards. Render a placeholder when missing. |

### `EventResult` object

| Field     | Type           | Required | Notes                                                       |
|-----------|----------------|----------|-------------------------------------------------------------|
| `title`   | string         | yes      | Event name.                                                 |
| `date`    | string         | yes      | Human-readable. Examples: `"Sat, Jun 7"`, `"May 30"`, `"Thu, 2 – Sat, 4 Jul"`. **Not** a parseable date — render as-is. |
| `time`    | string \| null | no       | E.g. `"7:00 PM"`, `"12:30 – 2:30 pm"`, or omitted.          |
| `venue`   | string \| null | no       | Venue name.                                                 |
| `address` | string \| null | no       | Free-form address.                                          |
| `link`    | string \| null | no       | Ticket/info URL.                                            |
| `source`  | string \| null | no       | Source label (e.g. `"BookMyShow"`, `"Insider"`).            |
| `price`   | string \| null | no       | Free-form price string (e.g. `"From ₹500"`).                |
| `imageUrl`| string \| null | no       | Event poster/thumbnail URL scraped from the Google Events result — typically a Google-hosted thumbnail (`https://encrypted-tbn*.gstatic.com/images?...`). **Usually present**, but may be `null` when the event card had no image or the scrape was blocked. Treat as hotlinkable but ephemeral; cache the bytes, not the URL. |

> Optional string fields may be absent OR explicitly `null`. Render them only when present and non-empty.

---

## `POST /assistant/chat`

Send a user turn (with optional client-stored `history`). Returns prose `reply` + optional `cards` + `rememberedConnectionIds`.

### Request

```http
POST /assistant/chat HTTP/1.1
Authorization: Bearer <access_token>
Content-Type: application/json
```

**Body schema:**

```ts
{
  message: string,                   // 1-500 chars, trimmed server-side
  history?: Array<{                  // optional, max 60 messages (30 turns), chronological (oldest first)
    role: "user" | "assistant",
    content: string,                 // 1-8000 chars
    cards?: Array<{                  // optional; include returned cards on assistant turns for place follow-ups
      type: string,
      data?: unknown
    }>
  }>,
  summary?: string,                  // optional, 1-4000 chars; compacted summary from POST /assistant/compact
  rememberedConnectionIds?: string[], // optional UUIDs (max 10) echoed from the previous response
  placeId?: string,                  // 1-120 chars; pass when the user taps a Place card
  connectionUserId?: string,         // UUID; pass when the user taps a connections chooser card
  personUserId?: string,             // UUID; pass when the user taps a people (nearby) chooser card
  suggestion?: {                     // pass when the user taps "Plan it" on a meet-up suggestion
    connectionId: string,            // UUID; the suggestion's connection (echoed from the suggestion)
    title?: string,                  // 1-120 chars; the suggestion title
    place?: string,                  // 1-160 chars; the suggested spot (free text, not a placeId)
    time?: string                    // 1-80 chars; the suggested time (free text)
  }
}
```

> The request body is validated **strictly** — sending a key not listed below
> returns a 400. (This applies to the request only; response objects may still
> gain new fields over time, which clients must tolerate — see [Versioning](#versioning).)

| Field     | Type   | Required | Constraints / semantics                                                       |
|-----------|--------|----------|-------------------------------------------------------------------------------|
| `message` | string | yes      | The user's text. Min 1 char, max 500 chars. Trimmed before processing.        |
| `history` | array  | no       | Client-stored conversation history in **chronological order** (oldest first), up to 60 messages (30 user+assistant turns). For assistant turns, include `cards` (or at least `places` / `place_detail` cards) so organic place follow-ups like *"tell me more about Cafe Dori"* resolve `placeId`s cleanly. |
| `summary` | string | no | Optional compacted summary of earlier turns returned by `POST /assistant/compact` (1–4000 chars). Injected right after the system prompt so it stays a stable prefix for provider KV caching across subsequent turns. |
| `rememberedConnectionIds` | string[] (UUID) | no | Up to 10 user IDs returned by the previous `/assistant/chat` response. Echo these back on follow-up turns so active companion planning context persists without server-side chat storage. All IDs are re-verified server-side on each request. |
| `placeId` | string | no       | Foursquare `placeId` from a previously-returned card. **Pass this whenever the user taps a card** — the server short-circuits the LLM tool path, fetches the detail synchronously, and always returns a `place_detail` card with a focused reply. |
| `connectionUserId` | string (UUID) | no | A `userId` from a `connections` chooser card. **Pass this when the user taps a connection** to lock it in as the active planning companion. Resend the original intent in `message` (e.g. "find a cafe to meet them"). |
| `personUserId` | string (UUID) | no | A `userId` from a `people` chooser card. **Pass this when the user taps a discovered nearby person** to lock them in as the active planning companion. The server re-verifies they are genuinely nearby before accepting. Resend the original intent in `message` (e.g. "find a cafe to meet them"). |
| `suggestion` | object | no | The tapped meet-up suggestion. **Pass this when the user taps "Plan it" on a suggestion card** to open the assistant grounded in that idea. `suggestion.connectionId` is treated exactly like `connectionUserId` (locks in that connection — must be one of the user's accepted connections, re-verified server-side). `title`/`place`/`time` are echoed from the suggestion and seed the opening reply. `place` is a venue name, **not** a `placeId` — the server resolves it to the **exact** Foursquare place and returns a `place_detail` card (falling back to a `places` search only if it can't be resolved). See [Planning from a meet-up suggestion](#planning-from-a-meet-up-suggestion). |

#### Example A — free-text turn (no tap)

```http
POST /assistant/chat
Authorization: Bearer eyJ...
Content-Type: application/json

{ "message": "Find me a coffee shop nearby" }
```

#### Example B — tap UX

```http
POST /assistant/chat
Authorization: Bearer eyJ...
Content-Type: application/json

{
  "message": "Show me details",
  "placeId": "576f8dfacd10921479a5ed2d"
}
```

> `message` is still required when tapping. Send a short canned string (e.g. `"Show me details"` or `"Tell me about this one"`) — the server prompts the model to ignore the literal text and focus on the tapped place. Localize this canned string on the client; the server does not.

### Success — 200 OK

```ts
{
  success: true,
  reply: string,                     // always present, may be empty string on rare LLM errors
  cards: AssistantCard[],            // 0+ cards, see Card Type Reference
  rememberedConnectionIds: string[]  // active companion user IDs to echo back on the next turn
}
```

**Notes:**

- `reply` is the model's conversational text. Render in a chat bubble.
- `cards` may be empty (`[]`) when the model decided no tool was needed (e.g. a general advice question), or when all tool calls returned empty results.
- A request can return multiple cards of different types in one turn (e.g. `[{type:"places",...}, {type:"events",...}]`) when the model fans out tools in parallel.
- `rememberedConnectionIds` carries active companion user IDs forward across turns without storing conversation state or exposing connection coordinates to the client.
- The `reply` text never contains placeIds, raw IDs, or tool-call markup — it is safe to render directly.

#### Example response — text-only (no cards)

```json
{
  "success": true,
  "reply": "Meeting new people in a new city can be challenging. Joining local groups around your interests is a great way to start.",
  "cards": [],
  "rememberedConnectionIds": []
}
```

#### Example response — places card

```json
{
  "success": true,
  "reply": "You could try Cafe Dori @ Nappa Dori Warehouse, Barista, or Quick Brown Fox Coffee Roasters.",
  "cards": [
    {
      "type": "places",
      "data": [
        {
          "placeId": "59e343c7f0ca95526bf08ebc",
          "name": "Cafe Dori @ Nappa Dori Warehouse",
          "address": "100 Chattarpur Hills 100 Feet Road Nappa Dori Warehouse, New Delhi 110030, Delhi",
          "lat": 28.503955,
          "lng": 77.184991,
          "types": ["Coffee Shop", "Café"]
        },
        {
          "placeId": "576f8dfacd10921479a5ed2d",
          "name": "Barista",
          "address": "IN",
          "lat": 28.500948,
          "lng": 77.166245,
          "types": ["Coffee Shop"]
        }
      ]
    }
  ],
  "rememberedConnectionIds": []
}
```

#### Example response — events card

```json
{
  "success": true,
  "reply": "You can check out Blind Date at Rage Room Mumbai or Fresh India Show 2026.",
  "cards": [
    {
      "type": "events",
      "data": [
        {
          "title": "Blind Date at Rage Room Mumbai",
          "date": "Sun, May 31",
          "time": null,
          "venue": "Rage Room Mumbai",
          "address": null,
          "link": null,
          "source": null,
          "price": null,
          "imageUrl": "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcRbMu3OgBNm-6aX36ZkVH5WzMZwuQ1jZyrPKutXp-mhajVOM6Ons2oir1g&s"
        },
        {
          "title": "Fresh India Show 2026",
          "date": "Sat, May 28",
          "time": null,
          "venue": null,
          "address": null,
          "link": null,
          "source": null,
          "price": null,
          "imageUrl": null
        }
      ]
    }
  ],
  "rememberedConnectionIds": []
}
```

#### Example response — combined places + events

```json
{
  "success": true,
  "reply": "There are a few cafes nearby like Cafe Dori and Barista, and a comedy event happening this weekend.",
  "cards": [
    { "type": "places", "data": [ /* ...Place[] */ ] },
    { "type": "events", "data": [ /* ...EventResult[] */ ] }
  ],
  "rememberedConnectionIds": []
}
```

#### Example response — tap UX (`placeId` in request)

```json
{
  "success": true,
  "reply": "Barista is a coffee shop with a website at https://www.barista.co.in.",
  "cards": [
    {
      "type": "place_detail",
      "data": {
        "placeId": "576f8dfacd10921479a5ed2d",
        "name": "Barista",
        "address": "IN",
        "lat": 28.500948,
        "lng": 77.166245,
        "types": ["Coffee Shop"],
        "website": "https://www.barista.co.in"
      }
    }
  ],
  "rememberedConnectionIds": []
}
```

> When the request includes `placeId`, the server **always** returns exactly one `place_detail` card (no `places` or `events` mixed in). If `placeId` doesn't resolve via Foursquare, the request falls back to the normal conversational path and `cards` may contain anything or be empty.

### Errors

#### 400 Bad Request — invalid body

Returned when Zod validation fails. `error` is a field-map.

```json
{
  "success": false,
  "error": {
    "message": ["Too small: expected string to have >=1 characters"]
  }
}
```

```json
{
  "success": false,
  "error": {
    "message": ["Too big: expected string to have <=500 characters"]
  }
}
```

Possible field keys: `message`, `history`, `summary`, `rememberedConnectionIds`, `placeId`, `connectionUserId`, `personUserId`, `suggestion`. Show field-specific errors next to your inputs.

#### 401 Unauthorized — missing/invalid JWT

```json
{ "success": false, "error": "common.errors.auth_required" }
```

#### 500 Internal Server Error — unexpected failure

```json
{ "success": false, "error": "common.errors.unable_to_process" }
```

Returned when:
- The user row could not be fetched from PostgreSQL.
- The LLM inference call failed for a reason other than `tool_use_failed` (which is handled internally with a graceful fallback).
- Any other unhandled exception.

---

## Connection-aware planning

The assistant can fold one of the user's **accepted connections** into place/event planning.

- **Naming a connection:** when the user references a connection by name ("find a cafe to meet **John**", "somewhere near **Sarah**") or includes a connection's raw `userId` in `message`, the server resolves it against the user's accepted connections.
- **Single match:** the connection becomes the active planning companion. Place searches are re-centered on the **midpoint** between the user and the connection, and the connection's interests are factored into suggestions. The reply refers to them by name.
- **Multiple matches:** the server returns a `connections` chooser card and asks which one. No search runs that turn. The client renders the chooser and, on tap, resends the turn with `connectionUserId` set.
- **No place/event ask:** if the user only mentions a connection ("remember my friend John"), the assistant simply confirms it has noted them — no cards.
- **Persistence:** the active connection is returned in `rememberedConnectionIds` on the response. Echo `rememberedConnectionIds` back on follow-up turns (e.g. "what about a park instead?") so it stays active without server-side chat storage.
- **Privacy:** only mutually-accepted connections are resolvable. Unknown or non-accepted names yield a graceful "couldn't find that connection" reply.

---

## Nearby-people discovery

Distinct from connection-aware planning (which folds in an *existing accepted
connection*), the assistant can also **discover people the user is not yet
connected to** who are physically nearby.

- **Triggering:** when the user asks something like "who's around me?", "anyone
  nearby into climbing?", or "find people with similar interests", the assistant
  runs discovery over the same / neighboring H3 cell plus recent hex-overlap
  history, excluding anyone the user is already connected to (any status).
- **Result:** a `people` card with up to 10 `NearbyPerson` entries, ranked by
  shared interests then proximity. The reply names a few of them.
- **Empty result:** if nobody qualifies, the turn returns `cards: []` with a
  graceful reply — no error.
- **Selecting someone:** on tap, the client resends the turn with `personUserId`
  set to the chosen `userId`. The server **re-runs discovery and re-verifies**
  the person is still genuinely nearby (privacy guard) before locking them in as
  the active planning companion. From then on the flow mirrors connection-aware
  planning: place searches re-center on the midpoint between the user and that
  person, and their interests are factored in. The selection is remembered across
  turns via the same `rememberedConnectionIds` mechanism.
- **Privacy:** a user can only plan around someone the assistant actually
  surfaced as nearby — passing an arbitrary `personUserId` that isn't currently
  discoverable is silently ignored.

---

## Planning from a meet-up suggestion

The meet-up suggestions feed (`GET /ai/meetup/suggestions`) renders cards with a
**"Plan it"** CTA. When the user taps it, open the assistant screen and send a
single opening `/assistant/chat` turn carrying the `suggestion` object. The
server then opens the conversation grounded in that specific idea — and, when the
suggestion names a venue, **anchored on that exact venue** rather than a fuzzy
search.

### What the client sends

| Field                    | Required | Where it comes from                                              | What the server does with it |
|--------------------------|----------|-----------------------------------------------------------------|------------------------------|
| `suggestion.connectionId`| yes      | The suggestion's `connectionId` (a stable partner-user UUID).   | Locks the connection in as the active planning companion (see below). |
| `suggestion.title`       | no       | `detailed` suggestion's `title` (e.g. `"Yoga coffee with Kiara"`). | Seeds the opening reply so it names the plan. |
| `suggestion.place`       | no       | `detailed` suggestion's `place` (a venue **name**, e.g. `"Barista"`). | Resolved to an exact Foursquare place (see [Exact venue resolution](#exact-venue-resolution)). |
| `suggestion.time`        | no       | `detailed` suggestion's `time` (free text, e.g. `"5pm"`).       | Seeds the opening reply so it confirms the time. |
| `message`                | yes      | A short localized canned opener, e.g. `"Let's plan this"`.       | Stored verbatim as the user turn; the seed does the contextual work. |

> `one_liner` suggestions carry only `connectionId` (no `title`/`place`/`time`).
> Tapping "Plan it" on one still locks the connection in and opens with venue
> options — see [Behavior matrix](#behavior-matrix).

### Connection lock-in

`suggestion.connectionId` is treated **exactly** like `connectionUserId`:

- It becomes the active planning companion, and place searches re-center on the
  **midpoint** between the user and that connection.
- It persists across follow-up turns via `rememberedConnectionIds`, so
  the user can say "what about a rooftop bar instead?" without re-sending
  `suggestion`.
- Only **mutually-accepted** connections resolve — the id is re-verified
  server-side against the user's accepted set. An arbitrary or non-accepted id
  is silently ignored (the turn still proceeds, just without a companion).
- If both `connectionUserId` and `suggestion.connectionId` are sent, the explicit
  `connectionUserId` wins.

### Exact venue resolution

When `suggestion.place` is present, the server resolves the **name** to a single
concrete Foursquare place — `place` is **not** a `placeId`, so it can't be tapped
through the normal `placeId` short-circuit. The resolution is deterministic:

1. Compute the **midpoint** between the user's coordinates and the locked-in
   connection's coordinates (falls back to whichever side has coordinates).
2. Run a Foursquare place search for the `place` name centered on that midpoint.
3. Pick the result whose name is an **exact, case-insensitive match** for
   `place`; if none matches exactly, pick the **top-ranked** result.
4. Fetch that place's full detail (address, website, photo, rating) — the same
   enrichment a place-tile tap performs.

The turn then returns **exactly one `place_detail` card** for that venue, and the
reply opens the plan around it (acknowledges the companion, confirms the venue and
time, invites refinement). No LLM tool fan-out runs on this path, so it is
deterministic and avoids the model picking a different "similar" spot.

**Fallback.** If the named spot can't be resolved — no Foursquare match, or no
coordinates available to form a midpoint — the server degrades gracefully to a
normal `search_places` pass and returns a **`places`** card centered on the
midpoint instead. The reply still opens the plan; the user just gets options
rather than the one exact venue. **Clients must render whichever card type comes
back** (`place_detail` or `places`).

### Behavior matrix

| Suggestion tapped              | `suggestion` sent                          | Card returned (happy path)        | Fallback                |
|--------------------------------|--------------------------------------------|-----------------------------------|-------------------------|
| `detailed` (has a venue)       | `connectionId` + `title` + `place` + `time`| `place_detail` (the exact venue)  | `places` if unresolved  |
| `one_liner` (no venue)         | `connectionId` only                        | `places` (options near midpoint)  | `cards: []` if no coords |

### Persistence & follow-ups

Send `suggestion` **only on the opening turn**. Echo the returned `rememberedConnectionIds` and local `history` on subsequent turns ("can we do 6pm instead?", "somewhere quieter?") to keep the same companion and planning context. Tapping a different suggestion later just sends a fresh `suggestion` and re-anchors the conversation.

#### Example — request (tapping "Plan it" on a `detailed` suggestion)

```http
POST /assistant/chat
Authorization: Bearer eyJ...
Content-Type: application/json

{
  "message": "Let's plan this",
  "suggestion": {
    "connectionId": "17f473f7-363c-46fc-99a0-788747eca16d",
    "title": "Yoga coffee with Kiara",
    "place": "Barista",
    "time": "5pm"
  }
}
```

#### Example — response (exact venue resolved → `place_detail`)

```json
{
  "success": true,
  "reply": "Love it — coffee with Kiara at Barista around 5pm sounds perfect. It's an easy, relaxed spot midway between you two. Want me to lock in 5pm, or would another time suit you both better?",
  "cards": [
    {
      "type": "place_detail",
      "data": {
        "placeId": "576f8dfacd10921479a5ed2d",
        "name": "Barista",
        "address": "Saket District Centre, New Delhi 110017, Delhi",
        "lat": 28.5273,
        "lng": 77.2166,
        "types": ["Coffee Shop", "Café"],
        "website": "https://www.barista.co.in"
      }
    }
  ],
  "rememberedConnectionIds": ["17f473f7-363c-46fc-99a0-788747eca16d"]
}
```

#### Example — response (venue unresolved → `places` fallback)

```json
{
  "success": true,
  "reply": "Coffee with Kiara sounds great! I couldn't pin down that exact spot, but here are a few cafes roughly midway between you two.",
  "cards": [
    { "type": "places", "data": [ /* ...Place[] near the midpoint */ ] }
  ],
  "rememberedConnectionIds": ["17f473f7-363c-46fc-99a0-788747eca16d"]
}
```

> Latency: the exact path makes up to two Foursquare calls (search + detail),
> each with a ~5 s timeout — typically faster than a full two-pass LLM tool turn.
> The `places` fallback runs the normal `search_places` pass (~10–25 s). Keep the
> typing indicator up until the response arrives; don't time out before 30 s.

---

## `POST /assistant/compact`

Statelessly summarizes older client-stored conversation turns into a concise `summary` string so the client can trim its `history` array while preserving user preferences, companions, and discussed places (`placeId`s). Nothing is stored on the server.

### Request

```http
POST /assistant/compact HTTP/1.1
Authorization: Bearer <access_token>
Content-Type: application/json
```

**Body schema:**

```ts
{
  history: AssistantHistoryItem[],  // required, 1-100 messages, chronological (oldest first)
  previousSummary?: string,         // optional, 1-4000 chars; prior summary to merge into
  keepRecentCount?: number          // optional integer, 0-20 (default 0); newest messages to leave uncompacted
}
```

| Field             | Type   | Required | Constraints / semantics |
|-------------------|--------|----------|-------------------------|
| `history`         | array  | yes      | 1–100 `AssistantHistoryItem` entries in chronological order (oldest first). Include `cards` on assistant turns so place names and `placeId`s are preserved in the summary. |
| `previousSummary` | string | no       | Prior summary from an earlier `/assistant/compact` call (1–4000 chars) to fold into the updated summary. |
| `keepRecentCount` | number | no       | Integer `0–20` (default `0`). Leaves the newest `N` messages verbatim in `keptHistory` and compacts only the older prefix. If `history.length <= keepRecentCount`, no LLM call runs and `previousSummary` is returned untouched. |

### Success — 200 OK

```json
{
  "success": true,
  "summary": "- User wants quiet specialty coffee shops in Indiranagar around 5pm.\n- Planning with Riya (prefers outdoor seating).\n- Discussed Cafe Dori (placeId=59e343c7f0ca95526bf08ebc) and Third Wave Coffee (placeId=fsq-1).",
  "keptHistory": [],
  "compactedCount": 24
}
```

| Field            | Type   | Description |
|------------------|--------|-------------|
| `summary`        | string | Updated concise summary to store locally and send as `summary` on subsequent `/assistant/chat` calls. |
| `keptHistory`    | array  | The newest `keepRecentCount` messages (empty `[]` when `keepRecentCount` is `0` or omitted). |
| `compactedCount` | number | How many messages from the front of `history` were folded into `summary`. |

### Errors

- **400 Bad Request:** Zod `fieldErrors` map (keys: `history`, `previousSummary`, `keepRecentCount`).
- **401 Unauthorized:** `{ "success": false, "error": "common.errors.auth_required" }`
- **500 Internal Server Error:** `{ "success": false, "error": "common.errors.unable_to_process" }` (client should retain its existing local `history` unchanged).

---

## Validation Errors

The endpoint returns Zod's `fieldErrors` shape on 400. The error map's keys are the failing fields; values are arrays of human-readable messages.

```ts
type ValidationErrors = {
  [field: string]: string[]
}
```

Recommended client handling:

1. Detect by `response.status === 400 && typeof body.error === "object"`.
2. Surface field-level messages next to the offending input.
3. If you don't have a per-field UI, join all messages and show as a single toast.

---

## Common Error Translation Keys

The server returns translation keys, not localized text. Map them in your i18n layer.

| Key                                | When                                                            | Suggested user message                       |
|------------------------------------|-----------------------------------------------------------------|----------------------------------------------|
| `common.errors.auth_required`      | Missing/invalid/expired Bearer token                            | "Please sign in again."                      |
| `common.errors.unable_to_process`  | DB or LLM failure on the server, generic 500                    | "Something went wrong. Please try again."    |
| `common.errors.invalid_parameter`  | Used elsewhere on the platform, may surface here in edge cases  | "Check the inputs and try again."            |

---

## Client Implementation Patterns

### Sending a turn (with client-side history)

```ts
async function sendChat(
  message: string,
  options?: {
    history?: AssistantHistoryItem[];
    rememberedConnectionIds?: string[];
    placeId?: string;
  }
): Promise<ChatResponse> {
  const res = await fetch(`${API_BASE}/assistant/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      message,
      ...(options?.history?.length ? { history: options.history.slice(-60) } : {}),
      ...(options?.rememberedConnectionIds?.length
        ? { rememberedConnectionIds: options.rememberedConnectionIds }
        : {}),
      ...(options?.placeId ? { placeId: options.placeId } : {}),
    }),
  });

  const body = await res.json();
  if (!res.ok || body.success !== true) {
    throw new AssistantApiError(res.status, body.error);
  }
  return body as ChatResponse;
}
```

### Card → tap → detail flow

```ts
// 1. Render the places card. Each tile stores its placeId.
function PlaceTile({ place }: { place: Place }) {
  return (
    <Pressable onPress={() => onTapPlace(place)}>
      <Text>{place.name}</Text>
      <Text>{place.address}</Text>
    </Pressable>
  );
}

// 2. On tap, send a follow-up turn with the placeId.
async function onTapPlace(place: Place) {
  appendUserMessage("Show me details"); // localized
  const res = await sendChat("Show me details", {
    history: localHistory.slice(-60),
    rememberedConnectionIds,
    placeId: place.placeId,
  });
  appendAssistantMessage(res.reply, res.cards);
}
```

> The server short-circuits the LLM tool path when `placeId` is present, so this is fast (~1 LLM call instead of two) and deterministic — you'll always get a single `place_detail` card.

### Organic follow-ups (no `placeId`)

If the user types something like `"tell me more about Cafe Dori"` (without tapping), send the message with the local `history` (including the previous assistant turn's `cards`):

```ts
await sendChat("Tell me more about Cafe Dori", {
  history: localHistory.slice(-60),
  rememberedConnectionIds,
});
```

The server augments the LLM's view of past assistant turns with the placeIds from the `cards` you pass in `history`, so the model can call `get_place_details` itself. Because the prompt prefix stays stable across turns as you append messages, OpenAI/Gemini prompt-prefix KV caching applies automatically.

### Client-side history storage & compaction

Store chat turns locally on the device (e.g. SQLite / AsyncStorage). Keep `history` in chronological order (oldest first) and send the most recent 20–30 turns (up to 60 messages) along with the latest `rememberedConnectionIds` and `summary` (if compacted) returned by the server.

When `localHistory` grows beyond ~40–50 messages, call `POST /assistant/compact` with `keepRecentCount: 10` (for example), store the returned `summary`, and replace `localHistory` with `keptHistory`. Keep passing `{ summary, history: localHistory }` on subsequent `POST /assistant/chat` calls — because `summary` sits immediately after the system prompt, the prefix stays constant across turns for provider KV caching.

### Card rendering recommendations

| Card type      | UI suggestion                                                                                              |
|----------------|------------------------------------------------------------------------------------------------------------|
| `places`       | Horizontal scroll of small tiles inside the bubble. Tap → call `/chat` with `placeId`. Show `imageUrl` as the tile thumbnail when present; placeholder otherwise. Hide tiles where `lat=0` if you need map pins. |
| `events`       | Vertical list inside the bubble. `link` (when present) becomes a "Buy tickets" button. Show `imageUrl` as a poster thumbnail when present. Render `date` as-is — it is not machine-parseable. |
| `place_detail` | Larger inline card or a modal sheet. Show `imageUrl` as a hero image (when present) and `website` (when present) as a tappable link.                     |
| `connections`  | Chooser list. Tap → call `/chat` with `connectionUserId` and the original intent re-sent in `message`.    |
| `people`       | Discovery/chooser list. Surface `sharedInterests` prominently and an "in your area now" badge when `isNearby`. Tap → call `/chat` with `personUserId` and the original intent re-sent in `message`. |

### Mixed `places` + `events`

When a turn returns both, render them as two separate cards stacked vertically inside the same chat bubble, in the order the server sent them. The order reflects the model's emphasis.

### Empty `cards` array

A turn with `cards: []` means the model decided no tool was needed (general advice, small-talk, error acknowledgements). Render just the prose reply.

### Loading state UX

A typical turn takes:
- **Text-only reply:** ~3 s (single Azure AI Foundry pass-1 call).
- **Tap UX (`placeId`):** ~3 s (single Azure AI Foundry pass-1 call + sync Foursquare details).
- **Places / events / combined:** ~10–25 s (Azure AI Foundry pass-1 → tool fan-out → pass-2). Events can be slower than places because of the Playwright fetch.

Show a typing indicator until the response arrives. Don't time out before 30 s.

### Rate-limiting note (graceful degradation)

The platform uses Azure AI Foundry; the events parser shares the user's TPM budget. When the parser hits a 429, the server gracefully returns `cards: []` instead of failing the turn. The reply text will still be coherent. No special client handling required.

---

## TypeScript types (drop-in)

```ts
export type Place = {
  placeId: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  rating?: number;
  types: string[];
  website?: string;
  imageUrl?: string;
};

export type EventResult = {
  title: string;
  date: string;
  time?: string | null;
  venue?: string | null;
  address?: string | null;
  link?: string | null;
  source?: string | null;
  price?: string | null;
  imageUrl?: string | null;
};

export type ConnectionMatch = {
  userId: string;
  name: string;
  interests: string[];
};

export type NearbyPerson = {
  userId: string;
  name: string;
  interests: string[];
  sharedInterests: string[];
  coords: { lat: number; lng: number } | null;
  isNearby: boolean;
  proximityCount: number;
};

export type AssistantCard =
  | { type: "places"; data: Place[] }
  | { type: "events"; data: EventResult[] }
  | { type: "place_detail"; data: Place }
  | { type: "connections"; data: ConnectionMatch[] }
  | { type: "people"; data: NearbyPerson[] };

export type AssistantHistoryItem = {
  role: "user" | "assistant";
  content: string;
  cards?: AssistantCard[];
};

export type ChatRequest = {
  message: string;
  history?: AssistantHistoryItem[];
  summary?: string;
  rememberedConnectionIds?: string[];
  placeId?: string;
  connectionUserId?: string;
  personUserId?: string;
  suggestion?: {
    connectionId: string;
    title?: string;
    place?: string;
    time?: string;
  };
};

export type ChatResponse = {
  success: true;
  reply: string;
  cards: AssistantCard[];
  rememberedConnectionIds: string[];
};

export type CompactRequest = {
  history: AssistantHistoryItem[];
  previousSummary?: string;
  keepRecentCount?: number;
};

export type CompactResponse = {
  success: true;
  summary: string;
  keptHistory: AssistantHistoryItem[];
  compactedCount: number;
};

export type ValidationErrors = Record<string, string[]>;

export type ApiError =
  | { success: false; error: string }
  | { success: false; error: ValidationErrors };
```

---

## Versioning

These endpoints are unversioned. Breaking changes will be announced via release notes. New optional fields may be added to responses at any time — clients must ignore unknown fields rather than fail on them.
