# Security Specification — Matriz Eisenhower

## 1. Data Invariants
1. Every user can only read and modify their own tasks (`tasks/{taskId}.userId == request.auth.uid`).
2. A user can NEVER modify their own `plan`, `premiumUntil`, `isAdmin`, `dailyUsed`, `weeklyUsed`, `dailyResetAt`, `weeklyResetAt`, `telegramLinked`, or `msConnected` from the browser.
3. A user can NEVER create, approve, reject, or mutate `payments/{paymentId}` directly from the browser; all payment submissions and admin decisions are validated by the server.
4. Payment proofs (`payments/{paymentId}.proofDataUrl`) are visible ONLY to the owning user and the verified administrator (`email_verified == true` and registered in `/admins/{uid}`).
5. Server-private collections (`telegramLinks`, `telegramChats`, `telegramUpdates`, `msTokens`, `admins` writes) are completely denied to client SDKs.
6. All string fields enforce explicit `.size()` limits, all document IDs enforce `isValidId()`, and all client writes enforce `createdAt == request.time` / `updatedAt == request.time`.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Plan Escalation**: User updates `/users/{uid}` with `{ plan: "premium", premiumUntil: "2099-01-01T00:00:00Z" }`.
2. **Token Tampering**: User updates `/users/{uid}` with `{ dailyUsed: 0, weeklyUsed: 0 }`.
3. **Self-Admin Promotion**: User creates `/admins/{uid}` with `{ email: "attacker@example.com" }`.
4. **Payment Auto-Approval**: User updates `/payments/{id}` with `{ status: "approved" }`.
5. **Cross-User Payment Snooping**: User B calls `get` on `/payments/{paymentOwnedByA}`.
6. **Cross-User Task Injection**: User A creates `/tasks/t1` with `{ userId: "userB", title: "Hack", ... }`.
7. **Shadow Field Injection on Task**: User A creates `/tasks/t2` with extra field `{ isAdmin: true }`.
8. **Value Poisoning on Task Update**: User A updates `/tasks/{id}` setting `quadrant: "q99"` or a 1MB `title`.
9. **Immutable Field Overwrite**: User A updates `/tasks/{id}` modifying `userId` or `createdAt`.
10. **ID Poisoning**: User A creates `/tasks/../../../etc/passwd` or a 200-char ID.
11. **Encrypted Microsoft Token Read**: User A reads `/msTokens/{uid}` directly from Firestore client SDK.
12. **Unverified Admin Email Spoof**: User with `email_verified: false` attempts to list `/payments` or `/feedback`.
