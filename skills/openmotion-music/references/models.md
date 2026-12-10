# 豆包音乐与 Mureka 模型指南

通过 `openmotion_media_use` 发现可用 `text-to-audio` 模型后，按实际模型 ID 匹配下述参数与写法，再用 `openmotion_assets_use(action="generate")` 提交。

## 豆包音乐（New API `doubao_music` 插件）

### 1. `doubao-seed-music`（纯音乐 BGM 专用）

- **适用**：绝大多数视频配乐、产品发布 BGM、口播背景垫音。
- **时长硬约束**：`duration` 必须是 **30 到 120 之间的整数秒**；不传时上游默认生成 **60 秒**。
  - 视频时长 ≤ 30 秒：显式传 `duration: 30`（禁止省略，避免白白生成 60 秒且前奏更拖沓；适配器也会将低于 30 的值安全钳位到 30）。
  - 视频时长 31–120 秒：传 `Math.min(120, Math.ceil(视频时长) + 4)`，多留几秒余量方便挑选入点和自然淡出。
- **Prompt 写法要点**：
  - 支持中文或中英专业术语混排，最长 2000 字，**最佳长度 80–260 字**（过短出白开水，过长会稀释重点）。
  - 开头直接交代「流派 + BPM + 前 2 秒快速进入主律动」，末尾固定写明「纯器乐无任何歌词和人声哼唱」。
  - `enable_input_rewrite` 默认 `false`；当你已写出六维度结构化描述时保持关闭，避免上游自动改写把关键约束冲淡。
- **典型 `parameters`**：
  ```json
  {
    "duration": 30
  }
  ```

### 2. `doubao-seed-song`（带人声歌曲）

- **适用**：仅当用户明确要一首带演唱歌词的品牌歌、片尾曲或音乐 MV 时选用；普通 BGM 或带口播解说的视频**不要选它**。
- **时长硬约束**：`duration` 为 **30 到 240 之间的整数秒**（不传默认 120 秒）。
- **字段分工**：
  - `prompt`：写曲风、BPM、歌手声线性别与质感、编曲乐器。
  - `parameters.lyrics`：写带结构标签的歌词（如 `[Verse]`、`[Chorus]`），注意总字数与 `duration` 匹配（30 秒约 40–70 字，避免唱不完被腰斩）。

## Mureka V9（`mureka-*`）

- **适用**：对音色质感、现代流派细节、欧美商业广告/电影管弦质感要求高的纯音乐配乐与歌曲。
- **参数要点**：
  - 纯音乐配乐优先选择 `instrumental` 端点/模型变体（如 `mureka-v9` / `mureka-9.5/instrumental`），并按模型 schema 传递 `instrumental: true`（如支持）。
  - 始终显式传 `n: 1`（适配器在未传时也会默认补 `n: 1`），防止部分网关默认返回 2 条产生双倍计费。
- **Prompt 写法要点**：
  - 严格控制在 **1024 字符以内**（推荐 40–90 个英文词，信息密度高、不堆砌同义词）。
  - 英文音乐制作术语效果最稳，按顺序排布：`Genre / Subgenre` → `BPM & immediate opening cue` → `Key instruments` → `Emotional arc` → `Mix & space` → `strictly instrumental, no vocals`。

## 短片高潮段切入点探测

当视频时长（例如 10–25 秒）明显短于生成出来的音乐时长（≥ 30 秒）时，不要直接从 `0s` 铺入。在宿主支持 `ffmpeg` 时，先按 2 秒窗口检查导入到本地或工作区的音频能量分布：

```sh
ffmpeg -i assets/bgm.wav -af "asetnsamples=n=88200,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-" -f null - 2>/dev/null | head -n 40
```

判断规则：

1. 对比每 2 秒窗口的 `RMS_level`（dB 值越接近 0 越响亮，例如 `-26 dB` 跳升到 `-13 dB` 说明鼓组或主旋律正式进入）。
2. 找到第一次明显抬升的乐句起点（通常在 `4s`–`14s` 之间），再往前留 `0`–`0.5s` 呼吸，把该时间写入 `<audio>` 的 `data-media-start`。
3. 确认 `音频总时长 - data-media-start >= 视频时长`，保证整支片子有完整持续的配乐，不会中途播完断音。
4. 结尾加上 `data-fade-out="1.5"`（中长片可用 `2.0`–`2.5`）实现顺滑收尾；若片尾有明显视觉定版，可在定版后多保留 0.8–1.2 秒自然尾音。
