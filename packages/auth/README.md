# @tsugimori/auth

`@tsugimori/auth` decides who owns each platform, which chats are allowlisted, and how approval requests are created, answered and turned into grants. It holds no state of its own: everything is read from and written to the [storage](../storage/README.md) interface.

## Where it fits

[`@tsugimori/core`](../core/README.md) creates one `Auth` instance per gateway and calls it for every ownership check, pairing command and approval decision. The [CLI](../cli/README.md) uses it for `tsugimori pair`. Operator grants are a separate layer in core (`operators.ts`); see [Operators and grants](../../docs/chat-commands.md#operators-and-grants).

Depends on `@tsugimori/plugin-sdk` (chat, principal and approval types) and `@tsugimori/storage` (the `Store` interface). Tests use `@tsugimori/storage-sqlite`.

## Public API

| Export               | Purpose                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------- |
| `Auth`               | Owner, allowlist, pairing and approval logic over a `Store`.                             |
| `pairingCodeHours`   | Pairing code lifetime in hours (`24`).                                                   |
| `approvalCallbackId` | Builds the button callback ID for an approval choice.                                    |
| `ApprovalInput`      | Type for a button press (`callbackId`, `messageId`) or a text reply (`replyTo`, `text`). |

### `Auth`

```ts
const auth = new Auth({ store, configuredOwner, now });
```

`configuredOwner(adapterId)` returns the owner from `tsugimori.json`, if any. `now` defaults to `Date.now`.

| Method                                                      | Behavior                                                                                                                      |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `owner(adapterId)`                                          | The configured owner, or else the paired owner from storage.                                                                  |
| `isOwner({ adapterId, userId })`                            | Whether the user owns that adapter.                                                                                           |
| `isAllowlisted(chat)`                                       | Whether the chat is on the allowlist.                                                                                         |
| `createPairingCode(adapterId)`                              | Returns a new code and stores only its SHA-256 digest with a 24-hour expiry. Throws if the adapter already has an owner.      |
| `claimPairing(adapterId, userId, code)`                     | Claims ownership with an unexpired code. Returns `false` for an owned adapter or a malformed code.                            |
| `createApproval(chat, taskId, requester, request, options)` | Creates a pending approval record. Options set a designated `approverId`, a `continuation`, and a `ttlMs`.                    |
| `resolveApproval(input, …checks)`                           | Applies a button press or reply to a pending approval and returns the decision, or `undefined` when the input does not apply. |
| `hasGrant(chat, requester, request, grantedBy?)`            | Consumes a matching stored grant for the request. `grantedBy` defaults to the owner.                                          |

## Pairing codes

A code is 12 random bytes encoded as 16 base64url characters. The store keeps one digest per adapter, so a new code replaces the previous one. Claiming checks the digest and the expiry in one store call. See [Owners and pairing](../../docs/guided-setup.md#owners-and-pairing) for the user flow.

## Approvals

An approval expires 24 hours after creation unless `ttlMs` is shorter. A schedule approval also expires at the schedule's next due time, whichever comes first.

`resolveApproval` accepts:

- **Button presses** with callback IDs of the form `approval:<once|chat|all|deny>:<approvalId>`. The press must come from the card's own message.
- **Text replies** to the card. Approve words are `yes`, `ok`, `once`, `allow`, `allow once`, `approve`, `always`, `好`, `同意`, `允許`, `允許一次` and `一律允許`. Deny words are `no`, `deny`, `不` and `拒絕`. `this chat`/`此聊天室` and `all chats`/`所有聊天室` choose a standing scope. Sandbox cards also accept `no: <reason>`, with the reason capped at 300 characters.

The input must come from the same adapter and chat as the approval. The owner and the designated approver decide directly. Anyone else needs the caller's `canOperate` check to pass, which core uses for operator grants. A `canDecide` callback can override authority per choice; returning `false` on a pending card yields `owner-required`. Standing choices (`chat`, `all`) need `canDecide` to answer. Expired cards return `expired`.

When the owner or designated approver approves, the store records a one-time grant for the requester and resource; operator approvals record none. `hasGrant` consumes such a grant when the resource matches: the same global, project, chat or schedule (including its delivery key), or a path at or, for recursive scopes, under the granted path. Schedule approvals share the `schedule.delivery` action.

User-facing rules for cards, replies and expiry are in [Approvals](../../docs/chat-commands.md#approvals).
