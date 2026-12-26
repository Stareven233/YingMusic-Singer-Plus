# 语言支持与参考音频使用说明

本文整理 YingMusic-Singer-Plus 的语言支持范围、参考音频选择原则，以及本地推理环境的关键结论，供使用前快速查阅。

---

## 一、语言支持范围

### 1.1 改词目标语言：仅中文和英文

- README 明确标注 "Bilingual: Unified IPA tokenizer for both Chinese and English"，6 种改词编辑类型（部分/全句改写、插入、删除、中英翻译、中英混排）均围绕中英设计。
- 实际推理走 `chn_eng_g2p`（`src/YingMusicSinger/utils/f5_tts/g2p/g2p_generation.py`），只识别汉字（→zh）和 ASCII 字母（→en），其余字符归为 `other`。
- `cleaners.py` 虽写了 zh/ja/en/fr/ko/de 六个分支，但 `japanese_to_ipa` 等函数在项目中没有实现文件，真传日语会直接 `NameError` 崩溃。
- 日语假名会被静默丢弃（不在 vocab），日语汉字会被误判为中文并用拼音读出——两者都会破坏音素序列的完整性。

### 1.2 参考音频的语言：音频本身不限，文本必须中英

- timbre ref 只过 VAE 提取 latent，不涉及文本，因此音频本身的语言不限。
- 但参考音频对应的 `ref_text` 必须是中文或英文，否则音素对齐会出错。
- 模型只用中英双语训练，参考音频语言与目标差距太大时，克隆出的音色唱中英文歌可能不太贴。

### 1.3 目标歌曲与参考音频是否必须同语言

- 代码上没有强制，timbre ref 和 melody/歌词是独立输入。
- 所有官方示例（`examples/hf_space/`）都是同语言。
- `ref_text` 必须能被中英分词器处理。
- 跨语言场景（如中文参考→英文歌）能跑但效果未经官方验证，建议同语言。

---

## 二、参考音频选择原则

### 2.1 歌声类 vs 对话类：优先用歌声片段

- 官方示例全部用歌声片段（`SingEdit_EN_01.wav` 等）。
- 唱歌和说话的发声状态差别很大（共鸣位置、气息、元音开口方式都不同）。
- 对话音频做参考只能验证接口能跑通，不能代表理想的歌声音色或合成效果。
- 本地推理备忘中用约 16.7 秒中文游戏对白测试，结论同上。

### 2.2 用日语歌 + 随机文本强行做参考的后果

这是给模型喂自相矛盾的条件，属于官方不支持的场景：

| 方面 | 后果 |
|---|---|
| 会不会跑崩 | 纯中/英随机文本：不会崩，能出声 |
| 音色 | 可能被日语发音习惯污染，带"日语腔" |
| 歌词发音 | 可能含糊、吞字、节奏飘 |
| 稳定性 | 结果不可预测，属于模型没见过的矛盾输入 |

具体机制：

1. **音素-音频对应关系错误**：模型靠前缀的"文本↔音频对应模式"来推断目标段怎么生成。随机文本的音素和日语歌声实际发音毫无关系，模型陷入困惑状态，输出不稳定。
2. **时间对齐被破坏**：`lrc_align_sentence_level` 按 VAE 帧率（44100/2048 ≈ 21.53 帧/秒）把音素铺到时间轴。随机文本的音素数量与日语歌声时长不成比例，模型对目标段的起始位置和节奏预期会乱——可能唱得赶、拖，或句间停顿不对。注意：旋律本身由 melody_audio 单独提供（MIDI 提取器），音高不会错，但"字"落在哪个节拍上会飘。
3. **假名/日语汉字的额外问题**：假名被静默丢弃（音素序列缺一块），日语汉字被当中文用拼音读出（进一步污染对齐）。纯中/英随机文本则不会 crash，只会"效果差但能跑"。

**建议**：想用某个歌手的音色唱中文/英文歌，找 TA 唱中文/英文歌的干声片段做参考（十几秒即可）。实在找不到，硬用其他语言的歌也能出声，但要接受"效果看运气"。

### 2.3 参考音频时长：建议 10-20 秒，硬上限约 190 秒（参考+旋律合计）

- 代码没有单独校验 timbre ref 时长；真正的硬上限在 models/model.py：max_duration=4096 个 VAE 帧（44100/2048 ≈ 21.53 帧/秒，约 190 秒），这是参考音频 + 旋律音频 + 生成段的总长。超长会被 clamp 截断，不报错但内容会缺。
- 官方示例全部在 6.5-16.7 秒之间；本地实测 16.7 秒参考 + 79.8 秒旋律可正常出声。
- 推荐 10-20 秒、包含完整几句歌词的干声：太短音色信息不足，太长浪费显存和注意力计算（注意力开销随总长平方增长）。
- 歌词音素会被截断到总序列长度，参考 + 旋律越长，留给目标歌词的空间越少，别把 190 秒用满。实际上30秒就顶天了，再长效果急剧下降

### 2.4 只改词：参考音频直接用目标歌曲本身最好

- 只改词 = 旋律、歌手、唱腔、录音环境全不变，此时最优解就是从目标歌曲里截一段纯人声做 timbre ref：
  - 音色与目标 100% 同源，SIM 相似度天然最高；
  - 参考与旋律同曲同段，模型的条件前缀（音频↔文本↔旋律）自洽，节奏和断句最稳；
  - 语言必然一致，避开 2.2 的所有坑。
- 官方 lyric_edit 示例就是这种用法：melody_ref_path 和 timbre_ref_path 指向同一个 SingEdit_EN_01.wav。
- 注意：ref 必须是纯人声（带伴奏先分离）、ref_text 要与这段实际唱的词一致；melody_ref 与 timbre_ref 同一段音频实测效果最好

### 2.5 lyric_edit vs melody_control：只改词时两个音频传同一个文件

- **lyric_edit（= sing edit）**：`ref_audio` 和 `melody_audio` 用同一个文件，只改歌词，歌手/旋律/伴奏全保留。`examples/hf_space/lyric_edit/` 下的 SingEdit 示例就是这种。
- **melody_control**：ref 和 melody 是不同文件，用 A 歌手的音色唱 B 歌的旋律。
- 只改词时 `infer_api.py` 就是最方便的单条工具，没有更专门的脚本：`--ref_audio` 和 `melody_audio` 传同一个文件即可。批量用 `inference_mp.py --input_type jsonl`（JSONL 里 `timbre_ref_path` 和 `melody_ref_path` 填同一个路径），或用 `app_local.py`（Gradio）。

### 2.6 ref 与旋律重叠：不报错，但不重叠更好

- 序列总长 = ref 时长 + melody 时长（上限 190 秒）。生成时 ref 区域被复写、melody 区域是新内容，最终只保留 melody 段——所以输出长度只由 melody 决定，重叠不影响输出长度。
- 重叠的代价是 ref 内容被模型"看两遍"（一次当条件、一次当生成目标），浪费注意力算力和显存（注意力开销随总长平方增长），但不会出错。
- **建议**：ref 换成同歌手另一段 10-20 秒干声，既避免浪费，又能覆盖更多音高/唱法。偷懒用同一段也完全能跑。

### 2.7 ref_text 分隔符与停顿

- `|` 不是停顿：`lrc_align.py` 把它替换成空格，句间只留一个逗号音素（token 0），没有静音 token。敲空格和敲 `|` 完全等价，随便用。
- 音素从第 0 帧起连续铺满，不感知音频里的停顿（`lrc_align.py` 注释自标的 BUG）。
- **首尾静音**：头部静音会让对齐偏移，剪掉、从第一个字前 0.2-0.5s 截起；尾部静音没事，脚本本来就追加 0.5s。
- **句间停顿阈值**（经验值）：≤0.5s 换气不用管；0.5-1s 后句可能赶拍；**>1s 从 ref 剪掉或截在间奏前**。
- melody 侧停顿会被 MIDI 提取器保留（好事），但目标歌词同样连续铺，长间奏会让字落节拍变飘。要逐句精准对齐：按 LRC 切分短句、逐段推理再拼接。
---

## 三、本地推理环境关键结论

以下摘自 `LOCAL_INFERENCE_NOTES.md`，完整细节见原文件。

### 3.1 环境

- 原环境：独立嵌入式 Python 3.12.10，PyTorch 2.11.0+cu130，RTX 3060 Laptop GPU（约 12 GB 显存）。
- 已用 `uv` 在项目根创建 `.venv`（完整复制原环境后补装推理缺项），最终 190 个包，`uv pip check` 无冲突。
- Windows 缺系统 eSpeak，已在 `.venv` 增加 `espeakng-loader`（仅中英音素转换用），细节见 3.1.1。
- `py3langid` 需固定 0.3.0（新版缺旧 API）；`datasets` 不装（仅评测模式需要，JSONL 推理不依赖）。

#### 3.1.1 espeak-ng 是什么，为什么必须有

- espeak-ng 是开源语音合成器，这里只借它的「文本 → 音素」能力：把汉字和英文单词转成模型训练用的 IPA 音素。
- `src/YingMusicSinger/utils/f5_tts/g2p/utils/g2p.py` 在模块导入时就会创建 zh/en/ja/ko/fr/de 六个 `EspeakBackend`，所以哪怕只唱中英文，也必须先找到 espeak-ng，否则导入阶段直接报 `espeak not installed on your system`。
- Windows 没有系统 espeak-ng，`.venv` 里的 pip 包 `espeakng-loader` 自带 `espeak-ng.dll` 和 `espeak-ng-data`（各语言的发音规则）。
- `infer_api.py` / `inference_mp.py` 启动时会把 `PHONEMIZER_ESPEAK_LIBRARY`、`PHONEMIZER_ESPEAK_DATA_PATH` 自动指向这个包，**不需要手动设环境变量**。
- 另一个 Windows 坑：默认 GBK 编码读文件会让含 IPA 的音素表解码失败（`UnicodeDecodeError: 'gbk' codec`）。两个入口脚本检测到没有 UTF-8 模式时，会自动用 `-X utf8` 重启自己，同样不用设 `PYTHONUTF8`。

### 3.2 模型权重

- 正确的 Plus 模型在 `checkpoints/`：只需顶层 `config.json`（209 B）和 `model.safetensors`（约 2.91 GB）两个文件（早期备忘里的 `checkponits-plus/` 就是同一批文件的旧目录名）。
- 旧版裸权重（如早期的 `yingsinger.dev.pt`）不是 Plus 模型：张量键名、输出层通道数和 VAE 配置都对不上。**不要混用**。
- `checkpoints/ckpts/` 里的训练权重和 VAE 单独文件单卡 CLI 都不需要；只有勾选人声分离时才会读 `MelBandRoformer.ckpt` 和对应 yaml。

`infer_api.py` 与 `inference_mp.py` 都只从本地目录加载权重：目录里缺 `config.json` 或 `model.safetensors` 会直接报错，不会退化成联网下载。

### 3.3 推理命令（PowerShell）

UTF-8 和 espeak-ng 由脚本自己处理，不用预先设环境变量。

单条推理（只改词时 `--ref_audio` 和 `--melody_audio` 填同一个文件）：

```powershell
uv run infer_api.py `
  --ref_audio examples/hf_space/lyric_edit/SingEdit_ZH_02.wav `
  --melody_audio examples/hf_space/lyric_edit/SingEdit_ZH_02.wav `
  --ref_text "歌声是翅膀|唱出了希望|所有的付出只因爱的力量|和你一样" `
  --target_text "火锅是梦想|煮出了欢畅|全部的辛劳全因肉的力量|与汤一样" `
  --ckpt_path ./checkpoints `
  --output .temp/out.wav
```

单卡批量：

```powershell
uv run inference_mp.py --input_type jsonl --input_path .temp\inference.jsonl --output_dir .temp\inference-output --ckpt_path ./checkpoints --num_gpus 1 --verbose
```

需要人声分离时才加 `--separate_vocals`（可再加 `--mix_accompaniment`）；分离模型同样只读本地 `checkpoints/ckpts/`，缺文件会直接报错。

### 3.4 实测性能

- 79.81 秒单卡生成成功（1 条成功、0 失败），模型采样约 145 秒，进程启动到输出落盘约 6 分 40 秒（含 CPU 权重加载）。
- 加载时物理内存余量最低约 130 MB，内存压力大，需保持页面文件可用、避免同时跑其他大模型。
- 12 GB 显存未 OOM（未测精确峰值）。
- 输出为 44.1 kHz 双声道 WAV，约 14 MB/80 秒。

### 3.5 JSONL 输入格式

```json
{
  "id": "segment-001",
  "melody_ref_path": "path/to/segments/segment-001.wav",
  "timbre_ref_path": "path/to/reference.wav",
  "timbre_ref_text": "参考音频对应的歌词",
  "gen_text": "要生成的目标歌词"
}
```

- `inference_mp.py` 用 `id` 命名输出文件为 `<id>.wav`，目标歌词字段是 `gen_text`，参考歌词字段是 `timbre_ref_text`。旧示例中的 `melody_ref_text` 不会被批量推理读取。
- 歌词可用 `|` 分隔句段，批量推理不读取 LRC 时间戳，模型按旋律音频长度自动做句级对齐。
- 若需更稳定的逐句对齐，应按 LRC 切分短句逐段推理后再拼接。

### 3.6 可视化分段工具

在 `tools/` 目录运行 `bun install` 安装依赖，再运行 `bun run start` 启动本地网页工具。将歌曲拖入波形后拖拽选择保留片段，为每段填写目标歌词并选择参考音频，导出时会在浏览器授权的文件夹创建切片音频、`<歌曲名>_inference.jsonl` 和对应的时间戳 JSON；时间戳 JSON 同时内嵌可通过“导入进度”恢复的进度数据。

使用 `inference_mp.py` 推理时，将 `--output_dir` 指向保存输入 JSONL 的同一文件夹。JSONL 中的相对音频路径按 JSONL 所在目录解析。之后在工具中选择该结果文件夹，工具按 `id` 读取生成的 `<id>.wav`，根据时间戳将片段放回歌曲位置，其他区间以静音填充，并输出 `<歌曲名>_stitched.wav`。

---

## 四、快速判断清单

拿到一次改词任务时，按这个顺序检查：

1. **目标歌词是中文/英文吗？** → 不是就不能用本项目改词。
2. **timbre 参考是目标歌曲同歌手的干声吗？** → 只改词时直接用目标歌曲片段最好；时长控制在 10-20 秒。
3. **timbre 参考的语言和目标一致吗？** → 不一致能跑但效果没保障，建议同语言。
4. **ref_text 写对了吗？** → 必须是参考音频实际唱的中文/英文歌词，不能用随机文本。
5. **权重路径是 `checkponits-plus/` 吗？** → 拼写别错，别混用旧 checkpoints。

## 五、一些心得
1. 仅改词的话音色参考/旋律参考都用同一个片段（适合细细切成臊子，最准确）
2. 模型会被词带偏旋律，可以换词或者将音色参考换成同一首歌旋律一样的其他片段（仅词不同）
3. 若选其他旋律不同片段，甚至其他歌，生成的旋律容易被干扰
4. 断句（|）很重要，除了不出声的地方，也可以考虑断在长音的地方
