# motioncut-renderer

Renders MotionCut / CreatorAI clips as animated explainer videos. Azure retired
Sora 2 on 2026-11-02 and has no other video model, so the `creatorai-api` worker
(`../worker`) sends every generation here instead.

```
app → worker POST /api/create/generate   (Firebase sign-in, RevenueCat credits charged)
        → renderer POST /render            (202, queued)
            1. plan scenes      Azure OpenAI gpt-5-mini  (JSON scene plan, server/plan.mjs)
            2. narrate scenes   Azure OpenAI gpt-4o-mini-tts (WAV per scene)
            3. render           Remotion, 1080x1920 30 fps H.264/AAC (src/Explainer.jsx)
            4. upload           Blob Storage videos/<uid>/<job id>.mp4 + .json status
app → worker GET /api/create/status/:id  (reads the .json; refunds failed or stuck jobs)
app → worker GET /api/create/video/:id   (streams the .mp4, supports Range)
```

Scene types: `title`, `bigtext`, `bullets`, `steps`, `stat`, `compare`, `chart`, `cta`.
The model only fills in a JSON plan; it never writes code that gets executed.

## Azure resources (subscription "Azure subscription 1", resource group `motioncut-rg`, eastus2)

| Resource | Name | Notes |
|---|---|---|
| Container App | `motioncut-renderer` | 4 vCPU / 8 GiB, 0–3 replicas, HTTP scaling, 600 s termination grace |
| Container Apps env | `motioncut-env` | logs to `theholylabs-8120-resource-logs` (AR_group) |
| Container registry | `motioncutacraa15c8` | Basic; images `renderer:vN` |
| Storage account | `motioncutvidaa15c8` | container `videos`, lifecycle rule deletes `videos/` after 30 days |
| Azure OpenAI | `theholylabs-8120-resource` (AR_group) | deployments `gpt-5-mini`, `gpt-4o-mini-tts` |

Container App secrets: `aoai-key` (Azure OpenAI key), `blob-sas` (SAS for `videos`,
create+write, expires 2031-12-31), `render-secret` (shared with the worker's
`RENDER_SECRET`). The worker holds a separate read/list/delete SAS (`BLOB_SAS`).

Scale-to-zero caveat: Container Apps scales a replica in after 5 minutes without
incoming requests, even mid-render. While it has work, the server holds a
request open to its own `/keepalive` (via `SELF_URL`) so it stays up. Each
replica renders one job at a time and queues the rest.

## Deploy a new version

```bash
az acr build -r motioncutacraa15c8 -t renderer:v7 --platform linux/amd64 renderer
az containerapp update -g motioncut-rg -n motioncut-renderer --image motioncutacraa15c8.azurecr.io/renderer:v7
```

A revision change (or scale-in) sends SIGTERM to the old replica. It hands its
running and queued jobs to the new revision through the public URL (running ones
restart from scratch, since Remotion stops its browser on SIGTERM); a job nobody
accepts is marked failed and the worker refunds it.

## Local development

```bash
cd renderer && npm install
npm run studio                       # preview the composition with src/sample.js
node server/bundle.mjs && PORT=8787 RENDER_SECRET=dev AZURE_OPENAI_ENDPOINT=... AZURE_OPENAI_KEY=... \
  BLOB_CONTAINER_URL=https://motioncutvidaa15c8.blob.core.windows.net/videos BLOB_SAS=... node server/server.mjs
```

## License note

Remotion is free for individuals and companies with up to 3 employees; larger
companies need a Remotion company license (remotion.dev/license).
