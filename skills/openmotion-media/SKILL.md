---
name: openmotion-media
description: >-
  Generate, poll and inspect individual image, video, speech or music assets through
  openmotion_assets_use after openmotion_media_use discovery (configured Atlas Cloud, fal.ai, WaveSpeedAI or OpenDesign Cloud BYOK
  providers, or a signed-in OpenDesign account), either when delegated by an OpenMotion film workflow or for a standalone
  asset-generation request. Native-only tasks with no new speech or music stay outside generation unless explicitly requested. Not a whole-film entry point: creating, recreating, templating, editing or exporting a whole video
  belongs to the OpenMotion video entries.
---

# OpenMotion Media Generation

Produce verified image, video, speech or music assets that fulfill a specific creative or standalone purpose, returning pinned asset/version identities, provider/model/job identities, measured technical specifications and honest quality observations; import only the selected versions into a film project.

Apply the [shared material policy](../openmotion-production/references/materials.md#tool-selection-and-discovery): choose sources by content need, prefer OpenMotion for matching available capabilities, and use external tools for capability gaps. Inside a film task, retain the asset's creative role, use the [shared edit workflow](../openmotion-production/references/edit.md) for revisions to existing project state, and follow the [runtime adapter](../openmotion-production/references/production.md) when continuing project edits.

Apply the shared [asset naming contract](../openmotion-production/references/materials.md#asset-naming) when assigning names, including standalone media.

Apply the shared [generation boundary](../openmotion-production/references/materials.md#generation-boundary) before discovering or generating media.

Keep credentials strictly isolated: the shared local media service reads saved workspace keys and injects authentication. Never read `secrets.json`, print or log keys, place credentials into prompts or parameters, or ask the user to paste an API key into chat. Keep user-facing setup, consent and delivery messages in plain language in the user's language; never expose internal Skill names, Tool names, guidance file paths, quoted rule text or internal labels (`mg`, `media`, `replaced — not scored`) in any message to the user.

## Provider preference and authorization

Run read-only discovery to inspect configured models, then generate directly once the needed shots and parameters are decided:

**Choose providers and models yourself; do not ask the user to choose.** Inspect available providers and models (`action: "inspect"` and `action: "models", provider, modality, refresh: true`, adding `query` to narrow large catalogs), preferring the workspace default for each modality when it fits, or the model whose documented inputs, aspect ratios and capabilities best match the shot. A provider or model the user names in this conversation overrides this order. Follow [setup](references/setup.md) only when no usable provider or model is available for the requested modality.

**Execute generation directly without a blocking confirmation pause**: Do not stop and wait for spend approval before generating planned AI images, video clips, speech or music. Keep generation quantities disciplined and proportional to the film's shots, state the chosen models briefly in your progress/delivery summary, and report clearly if a requested modality is unavailable on the configured gateway so the remaining work can proceed smoothly with the best available fallback.

## Read for the current operation

Read the applicable references before their operations; reuse complete bodies already in context. For new generation, read planning, setup and jobs as needed (including provider schemas) before submitting, then inspect results. A continuation loads only its affected procedures.

| Operation | Required reference |
| --- | --- |
| Define or revise an asset for a film or standalone request | [Planning and modality](references/planning.md) |
| Craft or improve video BGM / music prompts, entry cuts and mixing (Doubao Music / Mureka V9) | [Music scoring and BGM](../openmotion-music/SKILL.md) (`openmotion://workflow/music/start`) |
| Discover providers, resolve setup or handle the MCP handbook example | [Discovery and setup](references/setup.md); read-only onboarding needs no project or generation |
| Submit a new asset, track/resume an existing job, recover a failure or regenerate | [Submission and job recovery](references/jobs.md); new generation uses assets_use, existing media_use jobs retain their original route |
| Inspect completed candidates, import selected versions or deliver results | [Inspection, adoption and handback](references/inspection.md) |

MCP-only clients read this entry at `openmotion://workflow/media/start`; the references are `media/planning`, `media/setup`, `media/jobs` and `media/inspection`, and each provider guide is `media/<provider ID>`, listed in the job procedure.
