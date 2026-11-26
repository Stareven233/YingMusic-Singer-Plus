# 本地推理备忘

## 当前结论

- 原环境是独立嵌入式 Python 3.12.10，PyTorch 2.11.0+cu130 可识别 RTX 3060 Laptop GPU（约 12 GB 显存）。没有修改原环境。
- 已用 `uv` 在项目根目录创建 `.venv`，复制原环境 49,903 个 site-packages 文件（约 3.64 GB），再只在副本安装推理相关缺项。当前 Python/PyTorch/CUDA 导入正常。
- 原环境 146 个包的版本清单复查完全不变；副本最终为 190 个包，即新增 44 个（含传递依赖），PyTorch、Torchaudio、Transformers、Hub 保留原版本。完整快照在 `.temp/venv-requirements.freeze.txt`，增量清单在 `.temp/environment-delta.json`。
- 保留 Transformers 5.5.4 和 Hugging Face Hub 1.11.0 后可导入模型代码。`py3langid 0.4.0` 缺少项目所调用的旧 API，已改为 0.3.0。`datasets` 不安装：仅 `--input_type lyric_edit_bench_*` 评测模式需要，JSONL 推理完全不依赖（也避免了它连带把 fsspec 从 2026.7.0 降级）。
- Windows 没有系统 eSpeak。为模型的中英文音素转换，仅在 `.venv` 增加 `espeakng-loader`，没有安装项目内置的 MSST 分离器或 Gradio。
- 正确的 Plus 模型在 `checkpoints/`：顶层 `config.json` 为 209 字节，`model.safetensors` 为 2,910,134,776 字节（约 2.91 GB），配置中的 YAML 与 VAE 路径匹配当前仓库。标准推理只需这两个顶层文件；本次实测证实 CLI 可从中加载并生成。子目录 `ckpts/` 是分离器和单独/训练权重，不是这个单卡 CLI 所需文件。
- 旧 `checkpoints/yingsinger.dev.pt` 不是当前 Plus 模型：1,000 个张量中仅 315 个键名/形状匹配，输出层通道为 100 而项目要求 64。旧 VAE 配置为 48 kHz/1920 下采样，不符合项目配置的 44.1 kHz/2048。旧目录不应覆盖或混入 Plus 包。
- 结论：Python 3.12、现有 PyTorch/CUDA 环境可复用，不必重建环境；RTX 3060 12 GB 已成功完成 79.81 秒单卡生成。本次 CPU 权重加载时物理内存余量最低约 130 MB，加载会产生明显内存压力。

## checkpoints目录
checkpoints/
├── config.json          (209 B)  ← 打包模型的配置入口
├── model.safetensors    (2.91 GB) ← 完整 Plus 推理模型，2000 个张量：
│                                    model(1000) + midi_teacher(634)
│                                    + vae(365) + melody_spectrogram_extract(1)
└── ckpts/
    ├── YingMusicSinger_model.pt                (8.1 GB)  训练 checkpoint（含优化器状态），推理不用
    ├── model_ckpt_steps_100000_simplified.ckpt (470 MB)  SOME 旋律提取器单独权重
    ├── stable_audio_2_0_vae_20hz_official.ckpt (624 MB)  Stable Audio 2 VAE 单独权重
    ├── MelBandRoformer.ckpt                    (913 MB)  MSST 人声分离器（只给 Gradio 用）
    └── config_vocals_mel_band_roformer_kj.yaml          分离器配置

VAE 确实需要，但不需要单独加载。 README 提到的 VAE（Stable Audio 2，44.1 kHz / 2048× 下采样）负责音频↔latent 的编解码，是推理必经之路。但顶层 model.safetensors 里已经包含 vae 的全部 365 个张量，from_pretrained 一并加载了，所以 ckpts/stable_audio_2_0_vae_20hz_official.ckpt 那份单独文件是给单独/训练场景用的，单卡 CLI 不需要它。报告说“只需顶层两个文件”是对的

## MSST 分离器

项目内置网页的人声分离使用 MSST 的 **MelBandRoformer**，配置为 `config_vocals_mel_band_roformer_kj.yaml`，单独权重为 `MelBandRoformer.ckpt`。这是基于多频带频谱与 Roformer 的人声/伴奏分离模型。项目的 `inference_mp.py` 不导入它；本次输入文件本身已是 `vocals_noreverb.flac`，没有安装或运行该分离器。若一贯使用自己的 MSST，可跳过项目 Gradio 和这部分分离依赖。

## 测试素材

- 原歌声轨：`examples/audio/心愿便利贴/心愿便利贴-王欣宇_vocals_noreverb.flac`
- 原歌词：`examples/audio/心愿便利贴/心愿便利贴.lrc`
- 已用环境中的 FFmpeg 从音频开头截取 79.810 秒，保存为 `.temp/xinyuan-000-079810.wav`；格式为 44.1 kHz、双声道 PCM。
- 已按原 LRC 时间保留首段并写入改词版本：`.temp/心愿便利贴-改词测试.lrc`。
- 单条批量推理 JSONL 已准备为 `.temp/inference.jsonl`。模型将参考台词作为音色输入、截短歌曲作为旋律输入。注意参考音频是约 16.7 秒的中文游戏对白，不是歌声；它可以验证接口和文本处理，不能代表理想的歌声音色或合成效果。
- JSONL 中歌词用 `|` 分隔句段。`inference_mp.py` 只读取文本字段，不读取 LRC 时间戳；模型会根据旋律音频长度自动进行句级对齐。
- 本次截取保留了开头约 20.69 秒无歌词区；LRC 时间戳不会传入模型，因此不能保证输出逐句精确对齐原 LRC。若要更稳定的逐句对齐，应按 LRC 切分短句，逐段推理后再拼接。

## 复用环境

在 PowerShell 项目根目录运行：

```powershell
uv run --python .venv\Scripts\python.exe python -c "import torch; print(torch.__version__, torch.cuda.is_available())"
```

当前 `.venv` 的主要版本：PyTorch/Torchaudio 2.11.0+cu130、Transformers 5.5.4、Hugging Face Hub 1.11.0、hydra-core 1.3.8、ema-pytorch 0.8.3、onnxruntime 1.23.2、phonemizer 3.6.0、py3langid 0.3.0、espeakng-loader 0.2.4、vector-quantize-pytorch 1.23.2。`uv pip check` 显示 190 个包无依赖冲突。该副本是在完整复制原 3.64 GB 环境后补包形成，不是精简环境。

项目文本前端在 Windows 上需要 UTF-8 默认编码和 eSpeak DLL/data，现在由 `runtime_env.bootstrap()` 自动处理，不用再手动设环境变量：

- **espeak-ng 是什么**：开源语音合成器，这里只用它的「文本 → 音素」能力，把汉字/英文转成模型训练用的 IPA 音素。`src/.../g2p/utils/g2p.py` 在导入时就创建 zh/en/ja/ko/fr/de 六个 `EspeakBackend`，所以只唱中英文也必须有它。
- **DLL 从哪来**：`.venv` 里的 pip 包 `espeakng-loader` 自带 `espeak-ng.dll` 和 `espeak-ng-data`，脚本启动时把 `PHONEMIZER_ESPEAK_LIBRARY` / `PHONEMIZER_ESPEAK_DATA_PATH` 指过去。
- **UTF-8 为什么必须**：Windows 默认 GBK 读文件，含 IPA 的音素表会报 `UnicodeDecodeError: 'gbk' codec`；脚本检测到没有 UTF-8 模式时会自动用 `-X utf8` 重启自己。

单卡命令：

```powershell
uv run inference_mp.py --input_type jsonl --input_path .temp\inference.jsonl --output_dir .temp\inference-output --ckpt_path ./checkpoints --num_gpus 1 --verbose
```

也可直接执行 `./.temp/run-inference.ps1`，它会设置 UTF-8/eSpeak 和离线模式并固定随机种子 42。已有同名输出会被脚本跳过；需要重新生成时手工给命令增加 `--overwrite`。本次未安装 Flash Attention，使用原有 PyTorch 注意力实现即可。

`checkpoints/` 是当前本地目录名。本次推理只读取该目录顶层两个文件，没有用 `ckpts/` 里的文件。`checkpoints/ckpts/` 中的 `config_vocals_mel_band_roformer_kj.yaml` 与 `MelBandRoformer.ckpt` 仅在人声分离（`--separate_vocals`，不勾选就不会加载）时有用；`YingMusicSinger_model.pt` 是训练权重，不是推理所需文件。

两个入口脚本都只接受本地权重目录：缺 `config.json` 或 `model.safetensors` 会直接报错，不会回落到联网下载。

## 本次验证

- `uv` Python 3.12.10 虚拟环境创建及 site-packages 复制完成；复制日志在 `.temp/environment-copy.log`。
- 虚拟环境内 PyTorch、Torchaudio、CUDA、模型模块和所需文本依赖可导入。
- FFmpeg 截取音频成功，ffprobe 确认长度 79.810 秒、44.1 kHz、双声道。
- `inference_mp.py` 能读取 JSONL 并发现单卡；首次用旧目录测试因缺少 `config.json` 停止。使用 `checkponits-plus/` 官方模型包后单卡推理成功：1 条成功、0 条失败；模型采样耗时约 145 秒。
- 从进程启动到输出文件落盘约 6 分 40 秒，包含机械盘上的首次模型构建、CPU 权重加载和搬入 GPU。加载阶段可用物理内存最低约 130 MB；应保持 Windows 页面文件可用，避免同时运行其它大模型。没有测得精确显存峰值，但本次 12 GB 显卡未 OOM。
- 输出为 `.temp/inference-output/xinyuan-test.wav`，时长 79.83 秒、44.1 kHz、双声道，文件约 14 MB。有效音频已生成，但由于音色参考是游戏对白而非歌声，本次不评价歌唱音质或音色相似度。
- FFmpeg 检查输出平均音量约 -18.5 dB、峰值 0 dBFS，确认非静音；没有进行听感评估，也不据此判断音色相似度、歌词准确度或是否削波。
- CUDA 运算、音频解码、中文音素编码预检记录在 `.temp/runtime-verification.json`；运行日志在 `.temp/inference-run.log`；旧权重只读比较在 `.temp/model-weight-compatibility.json`。
- Jieba 首次初始化自动写入了 Windows 用户临时目录的 `jieba.cache`。审查器拒绝把用户级缓存复制进项目，理由是可能带入无关私有内容；该缓存留在原路径。

