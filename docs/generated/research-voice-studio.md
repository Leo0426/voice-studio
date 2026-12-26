# Voice Studio 同类产品核心能力调研

2026-12-26 · 对照改造前的仓库提交 `87d2773`。当前用法见 [README](../../README.md)。本次核对产品方文档、公开源码和格式规范，未实测各家音质、识别率或付费套餐。

**建议先补配音工程恢复和转写稿校正，再补发音、节奏与同步字幕。** 配音用户可以[逐句重配并合成整篇 WAV][dub]，离开页面时会[丢失台词与音色之间的关联][close]。转写用户可以[按时间码回听][cues]，发现错误后还要[导出原结果][out]再到别处修改。前两项能直接减少重复操作，后三项让配音和字幕可以一起交付。

下表按用户任务对照。优先考虑多款产品都提供、且能在现有工作流中直接使用的能力。离线配音另按项目的[本机优先定位](../../CONTEXT.md)评估。Final Cut Pro 仅作字幕时序操作参考。

## 脚本配音

| 用户任务 | 一手资料中的做法 | Voice Studio 改造前的表现与建议 |
| --- | --- | --- |
| 给长稿分角色配音 | [Murf][mm] 支持按角色选音、试听和合并导出。[ElevenLabs][txt] 与 [Microsoft][az] 都支持导入文本文件。 | [现有配音台][panel] 支持粘贴稿件、选模型及按角色试听，[重新拆稿][dub]可保留匹配的句子。建议补充 TXT 导入，沿用原有拆分与校对。 |
| 关掉窗口，明天接着配 | [Microsoft][az] 可保存后继续修改。[Voicebox][vb] 将故事中的片段关联到已生成的音频。[ElevenLabs][el] 可试听并恢复段落旧版本。 | [任务历史][task]保存的是单次生成结果。[台词及音色映射][panel]只在页面存活期间有效。优先按账号保存工程，记录原稿、台词顺序、音色、模型、朗读指导和可复用的音频。 |
| 统一品牌名、缩写和多音字读法 | [讯飞配音][xb] 支持指定单字拼音。[ElevenLabs][el] 支持发音别名。[Murf][ma] 支持替代拼写，其企业版词库更新后只需重做受影响的段落。 | [现有关键词][sttui]用于识别语音，[配音请求][panel]直接读取台词原文。建议将原文和朗读文本分开，按读法[校对][dub]，字幕保留原词。 |
| 调整两个角色之间的停顿 | [Murf][mp] 可插入指定时长的停顿。[讯飞配音][xb] 可指定短停顿与长停顿。 | [整篇 WAV][wave] 将每句音频直接拼接。建议按句设置额外静音时长，试听和交付文件共用时间安排，只改停顿时复用已有录音。 |
| 交付与音频同步的字幕 | [讯飞配音][xs] 提供 SRT 选项。[Murf][ms] 可从配音工程下载 SRT 或 VTT。[ElevenLabs 更新记录][e2] 明确字幕时间要随音频裁剪更新。 | [配音导出][dub]只生成 WAV，[SRT 和 VTT 下载][out]位于录音转写页。建议根据合成音频的实际采样数及停顿生成逐句时间码，省去把成品再上传转写的步骤。 |
| 只用本机完成配音 | [Voicebox][v] 支持本机 Qwen 和多角色故事编辑，[故事编辑器][vo]能复用生成历史。 | [主页面][base]可用 Qwen，[原生设备工具][native]也支持多角色。[网页脚本配音][access]却要求 OpenAI 合成权限。建议在本地引擎可用时复用 [Qwen 接口][bridge]，仅发送它支持的参数，云端校对由用户明确选择。 |

## 转写与字幕

| 用户任务 | 一手资料中的做法 | Voice Studio 改造前的表现与建议 |
| --- | --- | --- |
| 一次纠正全篇反复听错的人名 | [讯飞听见][xf] 支持对照录音编辑、检索替换。[Descript][dc] 允许只修文字而保留原声，并可[批量处理搜索结果][ds]。[Buzz][bu] 在离线场景支持搜索、回放和行内编辑。 | [普通转写][sttui]结果为只读，[长录音页][cues]用静态段落展示。建议支持改字、查找、替换、撤销，复制及导出均采用修订稿，原始识别结果仍可找回。 |
| 把“说话人 1”改成姓名，单独纠正误分的一句 | [MacWhisper][md] 支持重命名、合并说话人及单段改派。[Descript][dl] 的说话人修改可限定在当前项目。 | [本地字幕引擎][local]已能区分说话人，另有“同时发言”和“未分配”标签。[结果视图][cues]只能显示。建议分别提供全稿改名和逐段改派，避免修改一条时误改整组。 |
| 改字幕的起止时间、拆分或合并相邻字幕 | [Final Cut Pro 字幕编辑指南][apple]展示了修改起止点、拆分和接合字幕的操作。[MacWhisper][mk] 也支持在编辑时拆行。 | [本地模式][long]输出字幕时间码，[云端模式][long]只返回长音频分块和文字。建议让字幕时间可修订并立即回听，云端纯文字可修订导出 TXT，避免把分块边界当成逐句对齐结果。 |

## 如何判断补齐了关键能力

以下是针对本项目的验收建议。

1. **恢复工程不重复生成。** 两个角色完成三句后保存并重开，只改第二句，第一句和第三句仍可试听。历史音频被删除时只提示对应句子待重配。另一个账号无法取得这些内容。现有[合成接口][track]返回任务编号，[历史下载和删除][owner]按账号过滤。Mac 的[工作台][webview]使用 [WebKit 内存存储][wk]，跨启动恢复需要把工程保存在页面之外。
2. **音频和字幕共用一个时钟。** 在[现有 24 kHz 输出][wave]下，第一句 24,000 个样本、额外停顿 500 毫秒、第二句 48,000 个样本，第二句字幕应从 1.500 秒到 3.500 秒。将停顿改为零，第二句应提前 500 毫秒，两次导出都不需要重新合成。
3. **改读法时保留原稿。** 设定“AI”读作“人工智能”，检查命中台词的合成输入与自动校对采用相同读法，字幕仍保留“AI”。对照 [Murf 的词库更新规则][ma]，未命中的句子应能继续使用。
4. **回听和导出都采用修订稿。** 同一份访谈中批量改名、改派一句、调整时间后，核对 TXT、SRT、VTT 的文字和说话人，以及两种字幕的时间码。按 [W3C WebVTT][vtt]，毫秒精度下结束须晚于开始，起始时间不可倒退，不同字幕可以重叠。延续[临时录音清理][clean]与[个人转写历史][task]的约定，避免为保存修订稿默认留存原始录音。

## 本次落地

| 能力 | 实现与边界 |
| --- | --- |
| 按账号继续编辑 | [服务端项目存储](../../web/backend/studio-projects.mjs)与[项目操作栏](../../web/public/studio-projects.js)提供手动保存、另存、打开、删除和并发版本检查。配音关联历史任务，转写项目不存原录音。 |
| 配音到字幕 | [脚本配音](../../web/public/dubbing.js)支持 TXT、本机 Qwen、云端配音校对和整篇试听。[别名与时间轴](../../web/public/dubbing-tools.js)分别处理原稿读法和 24 kHz 采样数。发音采用文本别名，未提供音素级控制。 |
| 核对文字和时间 | [普通转写](../../web/public/app.js)可修订、恢复、复制及下载。[长录音工作台](../../web/public/transcript-studio.js)接入了[字幕编辑器](../../web/public/transcript-editor.js)，支持导入、改字、改名、拆分、合并、时间码与批量替换。拆分时按字数估算时间，需回听校正。 |

[自动化用例](../../web/test/studio-projects.test.mjs)覆盖账号隔离、版本冲突、词典、时序、字幕往返和编辑。操作步骤见 [README](../../README.md#创作工作室)。

## 可独立评估的扩展

[MacWhisper 的批量转写][mb]针对一次处理多份录音的场景，项目基线的[普通转写][stt]与[长录音][out]每次只读取一个文件。[Voicebox 多轨剪辑][vo]和 [ElevenLabs 多人审阅][el]又分别涉及混音与外部协作。建议把这些能力与上述单篇交付分开评估，保留已有的[录音分析、实时字幕、同传与对练][more]。

[mm]: https://help.murf.ai/how-to-create-project-with-multiple-characters
[txt]: https://elevenlabs.io/docs/help-center/product/studio/studio/which-file-formats-can-i-import-with-studio
[az]: https://learn.microsoft.com/zh-cn/azure/ai-services/speech-service/how-to-audio-content-creation
[vb]: https://github.com/jamiepine/voicebox/blob/main/docs/content/docs/developer/stories.mdx
[el]: https://elevenlabs.io/docs/eleven-creative/products/studio
[xb]: https://peiyin.xunfei.cn/info/tts-mark.html
[ma]: https://help.murf.ai/pronunciation
[mp]: https://help.murf.ai/pause
[xs]: https://peiyin.xunfei.cn/make/origin
[ms]: https://help.murf.ai/how-to-download-subtitles
[e2]: https://elevenlabs.io/docs/changelog/2026/11/9
[v]: https://github.com/jamiepine/voicebox
[vo]: https://github.com/jamiepine/voicebox/blob/main/docs/content/docs/overview/stories-editor.mdx
[xf]: https://www.iflyrec.com/helpCenter_features_xftj/helpCenter_features_xftj.html
[dc]: https://help.descript.com/script-editing/correct-your-transcript
[ds]: https://help.descript.com/script-editing/search-in-script-tool
[bu]: https://buzzcaptions.com/
[md]: https://docs.macwhisper.com/article/32-automatic-speaker-recognition-in-macwhisper
[dl]: https://help.descript.com/script-editing/speakers
[apple]: https://support.apple.com/zh-cn/guide/final-cut-pro/verf8d5b6e49/mac
[mk]: https://docs.macwhisper.com/article/28-keyboard-shortcuts
[wk]: https://developer.apple.com/documentation/webkit/wkwebsitedatastore/nonpersistent%28%29
[vtt]: https://www.w3.org/TR/webvtt/#webvtt-cue-timings
[mb]: https://docs.macwhisper.com/article/19-batch-transcription

[dub]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/public/dubbing.js#L372-L445
[close]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/public/dubbing.js#L479-L488
[cues]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/public/transcript-studio.js#L116-L147
[out]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/public/transcript-studio.js#L148-L184
[panel]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/public/dubbing.js#L195-L239
[task]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/backend/task-history.mjs#L16-L29
[wave]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/public/dubbing.js#L158-L184
[base]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/public/app.js#L155-L179
[native]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/Sources/TTSCore/Dialogue.swift#L93-L137
[access]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/public/studio.js#L7-L23
[bridge]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/backend/speech.mjs#L72-L99
[sttui]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/public/index.html#L261-L277
[local]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/backend/caption-worker.py#L45-L83
[long]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/backend/transcript-studio.mjs#L114-L170
[track]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/server.mjs#L248-L264
[owner]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/backend/personal-tasks.mjs#L122-L142
[webview]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/Sources/Qwen3TTSApp/AccountWebView.swift#L11-L20
[clean]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/backend/transcript-studio.mjs#L184-L214
[stt]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/public/app.js#L224-L300
[more]: https://github.com/Leo0426/voice-studio/blob/87d2773405a4e4ba9efcc88ba3c4189528f698c6/web/backend/studio-routes.mjs#L17-L52
