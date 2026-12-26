# Voice Studio 第二轮调研 · 从批量录音到配音交付

2026-12-26 · 接续[首轮调研](research-voice-studio.md)，以仓库提交 `522785a` 为比较基线。以下结论来自产品官方帮助、开源项目维护者文档、格式规范和本项目源码。优先级与验收案例是本项目的建议，未实测各产品识别率、音质或耗时。

**一批访谈可以从转写、校订走到配音和分轨交付。** 在比较基线中，[普通转写][plain]和[长录音][long]都只取第一份文件。长录音入口已有[按文件处理与临时文件清理][server]、[流式事件解析][events]和[修订稿导出][export]。本轮复用这些能力，增加[批量转写](../../web/public/batch-studio.js)、[字幕转配音](../../web/public/dubbing-tools.js)、[逐句选版](../../web/public/dubbing-history.js)和[角色分轨](../../web/public/dubbing-audio.js)。[操作步骤见 README](../../README.md#创作工作室)。

## 本轮实现和取舍

| 用户要做的事 | 实现与边界 | 如何复核 |
| --- | --- | --- |
| 处理一批文件 | [队列](../../web/public/transcript-queue.js)在开始时固定文件与选项，串行提交。可等本条完成后暂停、跳过当前项、停止或单独重试。遇到授权变化、队列满或服务不可用时暂停。切换账号会[中断并清空页面](../../web/public/studio.js)。 | [队列测试](../../web/test/transcript-queue.test.mjs)检查停止、续跑、坏文件和重名导出。[浏览器用例](../../web/test/browser/studio.test.mjs)在上传期间通过另一个标签页切换账号。 |
| 保留校订结果 | [校订入口](../../web/public/transcript-studio.js)把修订同步回对应文件。可下载[多格式 ZIP](../../web/public/studio-archive.js)，或在[个人项目](../../web/public/studio-projects.js)中逐份另存。未改动的已存结果会跳过。无时间码的结果只出 TXT。 | [队列和项目测试](../../web/test/transcript-queue.test.mjs)校验归档内容、错误后重试及保存字段。[服务端](../../web/backend/studio-projects.mjs)限制每类 100 个项目，转写项目不存录音。 |
| 把字幕转为配音 | [字幕解析](../../web/public/transcript-editor.js)识别姓名前缀和 [WebVTT 说话人标注](https://www.w3.org/TR/webvtt/#webvtt-cue-voice-span)。一段中有多位说话人时保留共同起止时间，可逐段校正。导入和转稿均由[浏览器完成](../../web/public/dubbing.js)。 | [字幕测试](../../web/test/studio-projects.test.mjs)覆盖标准说话人标签、样式、转义和时间码往返。[浏览器测试](../../web/test/browser/studio.test.mjs)检查显式点击生成前合成请求数为零。 |
| 保住开场静音与尾字 | [时间轴](../../web/public/dubbing-tools.js)保留原字幕起点，按实读采样数计算字幕终点。超时会提示，重叠处由[混音器](../../web/public/dubbing-audio.js)对正在发声的片段取平均。也可取消对齐，按顺序加停顿。 | [时间轴测试](../../web/test/dubbing-workflows.test.mjs)检查首尾静音、延长、重叠、顺序拼接及分轨的实际采样值。 |
| 回退与分轨 | [每句关联当前录音和最多 9 个旧版](../../web/public/dubbing-history.js)，恢复时检查模型、音色、读法和适用的指导。旧音频按需读取，删除历史文件会影响相应版本。[角色分轨](../../web/public/dubbing-audio.js)共用整篇起点和总长，ZIP 小于 4 GiB。 | [浏览器测试](../../web/test/browser/studio.test.mjs)保存后重开、还原旧稿，核对没有多发合成请求，并检查两个角色的首个非静音采样点和时长。 |
| 打开较长的稿件 | [配音台](../../web/public/dubbing.js)每页渲染 20 句，可按序号和问题定位。[录音加载](../../web/public/dubbing-history.js)最多同时读 4 条，完成前保留手头的编辑稿。 | [单元测试](../../web/test/dubbing-workflows.test.mjs)覆盖乱序完成和中止。[浏览器用例](../../web/test/browser/studio.test.mjs)跨页改稿后取消打开另一个项目。 |

队列和原录音只在当前页面内使用。关窗后自动续跑涉及源录音留存和会话有效期，目前保留[处理结束清理临时文件][server]的行为。原时间配音提供重叠提示和顺序拼接选项，尚未加入强制变速或可拖动的多轨编辑器。[本轮测试](../../web/test/browser/studio.test.mjs)使用隔离数据库和模拟语音引擎，不能据此推断模型识别率及合成音质。

## 一组访谈如何从选择文件走到交付

| 环节 | 同类产品的一手依据 | 对 Voice Studio 的建议 |
| --- | --- | --- |
| 选择文件和设置 | [MacWhisper][batch] 可多选或拖入文件，显示总时长，一批同时选多种导出格式。[HappyScribe][upload] 对整批数量、单个文件大小分别设限。[讯飞听见][xf] 提交前可设置语种、人数及热词。 | 展示待处理文件、引擎、文件数与总大小。提交前允许移除错选项，确认开始时固定此批设置。沿用[长录音接口][limits]的每份 512 MiB、4 小时限制，按文件报告问题。 |
| 等待与恢复 | [Azure Speech 批次报告][report] 记录成功数、失败数和每个来源的状态，每份成功音频有独立结果。[Voicebox][vb] 的**语音生成**队列串行执行，允许重试失败项，可借鉴其交互方式。 | [长录音服务][server]已有两份任务在处理时，新请求会收到 429。客户端逐份提交并显示当前进度。坏文件单独报错，允许用户只重试失败项。暂停后保留待处理项。遇到[账号切换或授权变化][session]时中止后续提交。 |
| 校对与批量下载 | [Sonix][zip] 将选择的多份转写分别装进一个 ZIP。[HappyScribe][manage] 支持多选下载并建议先修正转写再生成字幕。[讯飞听见][xfbulk] 提供多选批量下载。 | [Mac 容器][mac]支持多选文件，每次下载会打开保存面板。建议一次下载一个 ZIP，按原文件分别命名，重名加序号，保留修订稿。云端文本只出 TXT，有[字幕时间码][rows]才提供 SRT、VTT。 |
| 再次使用同一流程 | [MacWhisper 观察文件夹][watch] 是独立功能，支持新文件到达后自动转写并按预设输出。[MacWhisper 命令行][cli] 可按输入文件逐份输出到目标目录。[Azure 异步任务][async] 将提交和取结果分开。 | 首期建议在页面内自动推进队列、批量生成所选格式并由用户触发下载。[本服务][server]处理结束后会清理原声，若未来要关窗续跑，应先设计独立任务、授权时效及源文件保留策略。 |

### 批量结果应取哪个版本

[个人任务历史][history]保存原始转写的 TXT，[字幕编辑器][editor]保存用户手动修改的行，[个人项目][projects]另有版本号防止同时覆盖。建议按文件分别维护修订结果，切换文件时保留已改文字、说话人及时间，打包读取修订稿。时间码错误要标明文件与段号，允许先交付其他有效结果。临时队列和已保存项目应分别说明关闭页面后的去留。

## 怎样让字幕和配音共用一份稿件

| 优先顺序 | 一手依据与基线差距 | 建议 |
| --- | --- | --- |
| 1. 字幕转为配音台词 | [Voicebox 更新记录][vbchange] 说明可以导入 SRT 或 VTT 跳过识别，并预览替换内容。[ElevenLabs Voiceover Studio][voiceover] 可导入包含说话人、正文和起止时间的 CSV 脚本。项目已有[字幕导入][rows]，而[配音导入][dubinput]只接 TXT。 | 把编辑后的行直接交给脚本配音，保留每段角色、原文及时间。缺少姓名时用旁白，切换前提示未保存稿件。遵循[分开的转写和合成权限][tabs]，转入时不自动生成，不上传原录音。 |
| 2. 处理读不完的台词 | [ElevenLabs][voiceover] 区分自然时长和固定时长，明确提醒强制适配可能令语速异常。[Voicebox][vbchange] 对过长台词提供缩短译文的选择。项目[配音时间轴][clock]从零开始，按音频长度及句末停顿顺次累加。 | 区分原字幕目标区间与实际配音区间。先保留开场静音与空隙，超出目标时长时指出第几句、多长，允许改词重配。明确提示顺延、重叠或阻止导出的策略，避免静默截掉尾字。 |
| 3. 逐句恢复历史录音 | [ElevenLabs Studio][studio] 可试听、下载和恢复同一段落的旧生成，也可以锁定段落。[Voicebox][vb] 能为片段指定具体版本。现有[重新生成][generate]会替换当前录音，保存时[每句只关联一个历史任务][saved]。 | 先允许同一组参数的多个版本试听和回退，复用[个人历史下载][owner]。用[实际发音、指导、音色和模型][signature]检查是否匹配，参数改变后标为旧稿。恢复录音不应发起新合成。 |
| 4. 按角色交付音轨 | [ElevenLabs Dubbing Studio][stems] 支持分说话人 WAV 压缩包，[Voicebox 故事编辑器][timeline] 支持平行轨道、剪切、调整间隔及渲染。现有[角色试听][listen]先筛选台词再拼接，其他人的时间会被压缩。 | 以整篇为共同起点和总时长，为每个角色在其他人发言处补静音。各轨和字幕可直接在剪辑软件里对齐。自由拖拽、跨轨混音与章节组织再据需求评估。 |

## 建议验收案例

1. **三份录音中一份损坏。** 提交两份同名有效录音及一份损坏文件。核对[按来源报告结果][report]，成功项分开命名。重试坏文件时另外两份不再提交。点击「停止」后不再取下一项，账号切换后不显示前一人的结果。
2. **校对后下载。** 修改第一份字幕的说话人，切到第二份再回到第一份。核对 ZIP 中 TXT、SRT、VTT 的修订一致，原始[任务历史][history]仍可取回。没有逐段时间码的结果仅生成正文。
3. **开场静音与重叠。** 两条字幕分别为 1.000–2.000 秒和 1.800–3.000 秒。[W3C WebVTT][vtt] 允许区间重叠，要求开始时间不逆序且结束晚于开始。字幕应能导入，若配音只支持顺次拼接，应在导出前明确提示偏移。
4. **逐句回退与分轨。** 对同一句生成两个版本，切回旧版本后确认整篇、对应角色和字幕都使用所选音频的[实际采样数][pcm]。删除一个历史文件后，只将对应录音标为不可用。两条角色轨起点和总时长一致。

## 复核方式

仓库链接指向相应源码文件。基线链接的提示文字记录改动前的行号，可在本地用 `git show 522785a:web/public/transcript-studio.js | nl -ba` 等命令重查。运行 `npm test` 复核逻辑，按 [README](../../README.md#架构与验证) 安装测试浏览器后用 `npm run test:studio` 复核 Chromium 和 WebKit。产品页面可能继续更新。

[batch]: https://docs.macwhisper.com/article/19-batch-transcription
[watch]: https://docs.macwhisper.com/article/35-automatically-transcribing-files-in-watch-folders
[cli]: https://docs.macwhisper.com/article/57-macwhisper-command-line-tool
[upload]: https://help.happyscribe.com/en/articles/6087130-bulk-uploading-your-files
[manage]: https://help.happyscribe.com/en/articles/6612795-managing-your-files-on-happyscribe
[xf]: https://www.iflyrec.com/helpCenter_features_xftj/helpCenter_features_xftj.html
[xfbulk]: https://www.iflyrec.com/helpCenter_common_usage/helpCenter_common_usage.html
[report]: https://learn.microsoft.com/en-us/azure/ai-services/speech-service/batch-transcription-get
[async]: https://learn.microsoft.com/en-us/azure/ai-services/Speech-Service/batch-transcription
[zip]: https://help.sonix.ai/en/articles/14551412-how-do-i-bulk-export-transcripts
[vb]: https://github.com/jamiepine/voicebox
[vbchange]: https://github.com/jamiepine/voicebox/blob/main/CHANGELOG.md
[timeline]: https://github.com/jamiepine/voicebox/blob/main/docs/content/docs/overview/stories-editor.mdx
[voiceover]: https://elevenlabs.io/docs/eleven-creative/audio-tools/voiceover-studio
[studio]: https://elevenlabs.io/docs/eleven-creative/products/studio
[stems]: https://elevenlabs.io/docs/help-center/product/dubbing/which-file-formats-are-supported-by-dubbing
[vtt]: https://www.w3.org/TR/webvtt/#webvtt-cue-timings
[plain]: ../../web/public/app.js "522785a · 第 254–267 行"
[long]: ../../web/public/transcript-studio.js "522785a · 第 197–224 行"
[server]: ../../web/backend/transcript-studio.mjs "522785a · 第 173–214 行"
[events]: ../../web/public/transcript-studio.js "522785a · 第 23–51 行"
[export]: ../../web/public/transcript-studio.js "522785a · 第 225–239 行"
[limits]: ../../web/backend/transcript-studio.mjs "522785a · 第 11–14 行"
[session]: ../../web/public/session.js "522785a · 第 58–71 行"
[mac]: ../../Sources/Qwen3TTSApp/AccountWebView.swift "522785a · 第 72–92 行"
[rows]: ../../web/public/transcript-editor.js "522785a · 第 1–36 行"
[editor]: ../../web/public/transcript-editor.js "522785a · 第 160–176 行"
[history]: ../../web/backend/task-history.mjs "522785a · 第 15–29 行"
[projects]: ../../web/backend/studio-projects.mjs "522785a · 第 63–95 行"
[dubinput]: ../../web/public/dubbing.js "522785a · 第 208–228 行"
[tabs]: ../../web/public/studio.js "522785a · 第 7–13 行"
[clock]: ../../web/public/dubbing-tools.js "522785a · 第 36–51 行"
[generate]: ../../web/public/dubbing.js "522785a · 第 429–448 行"
[saved]: ../../web/public/dubbing.js "522785a · 第 579–620 行"
[owner]: ../../web/backend/personal-tasks.mjs "522785a · 第 122–132 行"
[signature]: ../../web/public/dubbing.js "522785a · 第 262–275 行"
[listen]: ../../web/public/dubbing.js "522785a · 第 517–535 行"
[pcm]: ../../web/public/dubbing.js "522785a · 第 161–190 行"
