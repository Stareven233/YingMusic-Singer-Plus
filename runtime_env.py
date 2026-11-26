"""本地推理统一启动环境。

必须在导入 phonemizer / YingMusicSinger 之前调用：
1. Windows 默认 GBK 读文件，中英音素表会解码失败，这里切到 UTF-8 模式；
2. phonemizer 默认找不到 espeak-ng，这里指向 espeakng-loader 自带的 DLL 和语音数据。
"""

import os
import sys


def bootstrap():
    # 没有 UTF-8 模式就用 -X utf8 重新启动自己，避免改全局环境
    if not sys.flags.utf8_mode:
        os.environ["PYTHONUTF8"] = "1"
        os.execv(sys.executable, [sys.executable, "-X", "utf8", *sys.argv])

    try:
        from espeakng_loader import get_data_path, get_library_path
    except ImportError:
        # 系统已装 espeak-ng 的平台不需要这一步
        return

    os.environ.setdefault("PHONEMIZER_ESPEAK_LIBRARY", get_library_path())
    os.environ.setdefault("PHONEMIZER_ESPEAK_DATA_PATH", get_data_path())


def require_local_ckpt(path: str) -> str:
    """只接受本地模型目录，缺文件直接报错，避免 from_pretrained 回落到联网下载。"""
    names = ("config.json", "model.safetensors")
    missing = [n for n in names if not os.path.isfile(os.path.join(str(path), n))]
    if missing:
        raise FileNotFoundError(
            f"本地权重目录 {path} 缺少 {', '.join(missing)}；"
            "请指向 save_pretrained 导出的目录，本仓库默认 ./checkpoints"
        )
    return str(path)
