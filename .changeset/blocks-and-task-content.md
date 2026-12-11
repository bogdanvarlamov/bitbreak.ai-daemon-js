---
'@bitbreak/daemon': minor
---
Add content-addressed block routes (`POST /v1/blocks`, `GET /v1/blocks/{cid}`) and `DaemonClient.putBlock`/`getBlock`. Task summaries gain `confirm_by` and `claimed_by`; `GET /v1/tasks/{task_id}` always includes `payload` and `instructions`, and `GET /v1/tasks?content=true` (`client.tasks(group, { content: true })`) includes them per task. `openapi.yaml` documents dynamic progress `replaced`.
