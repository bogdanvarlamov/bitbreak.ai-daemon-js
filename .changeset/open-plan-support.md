---
'@bitbreak/daemon': minor
---

Add open-plan support to the local control API: accept `open` on `POST /v1/plans`, add `POST /v1/plans/:id/tasks` and `POST /v1/plans/:id/close`, return open/closed lifecycle and dynamic progress on plan endpoints, and expose matching `DaemonClient` operations.
