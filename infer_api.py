"""
YingMusic Singer - Command Line Inference
==========================================
Single-sample inference script, replacing the Gradio Web UI.

Usage:
    # melody control
    python infer_api.py \
        --ref_audio examples/hf_space/melody_control/melody_control_ZH_02_timbre.wav \
        --melody_audio examples/hf_space/melody_control/melody_control_ZH_02_melody.wav \
        --ref_text "就让你|在别人怀里|快乐" \
        --target_text "Missing you in my mind|missing you in my heart" \
        --output output/melody_control_zh_missing_you.wav

    # sing edit
    python infer_api.py \
        --ref_audio examples/hf_space/lyric_edit/SingEdit_ZH_02.wav \
        --melody_audio examples/hf_space/lyric_edit/SingEdit_ZH_02.wav \
        --ref_text "歌声是翅膀|唱出了希望|所有的付出只因爱的力量|和你一样" \
        --target_text "火锅是梦想|煮出了欢畅|全部的辛劳全因肉的力量|与汤一样" \
        --output output/lyric_edit_zh_hotpot_dream.wav

    # 权重默认读本地 ./checkpoints，不会联网下载；--ckpt_path 可指向任意本地目录
    # 人声分离是可选项，只有加 --separate_vocals 才会加载本地分离模型

    # Enable vocal separation + accompaniment mixing simultaneously
    python infer_api.py \
        --ref_audio examples/hf_space/lyric_edit/SingEdit_EN_01.wav \
        --melody_audio examples/hf_space/lyric_edit/SingEdit_EN_01.wav \
        --ref_text "can you tell my heart is speaking|my eyes will give you clues" \
        --target_text "can you spot the moon is grinning|my lips will show you hints" \
        --separate_vocals \
        --mix_accompaniment \
        --output output/lyric_edit_en_moon_grinning.wav
"""

import argparse
import math
import os
import random
import tempfile

import soundfile as sf
import torch
import torchaudio


MAX_DURATION_FRAMES = 4096
VAE_DOWNSAMPLING_RATIO = 2048
VAE_SAMPLE_RATE = 44100
REAR_SILENT_TIME = 1.0


# ---------------------------------------------------------------------------
# Model loading (lazy singleton)
# ---------------------------------------------------------------------------
_model = None
_separator = None


def get_device():
    return "cuda:0" if torch.cuda.is_available() else "cpu"


def _audio_duration_seconds(audio_path: str) -> float:
    """只读取音频头信息，避免为超长确认提前把整段音频载入内存。"""
    try:
        info = sf.info(audio_path)
        return info.frames / info.samplerate
    except Exception:
        # 某些音频格式不被 libsndfile 支持时，退回 torchaudio 读取时长。
        audio, sample_rate = torchaudio.load(audio_path)
        return audio.shape[-1] / sample_rate


def confirm_long_input(ref_audio_path: str, melody_audio_path: str, sil_len_to_end: float):
    """在加载大模型前确认超出 4096 latent 帧的输入。"""
    ref_seconds = _audio_duration_seconds(ref_audio_path) + sil_len_to_end
    melody_seconds = _audio_duration_seconds(melody_audio_path) + REAR_SILENT_TIME
    total_seconds = ref_seconds + melody_seconds
    max_seconds = MAX_DURATION_FRAMES * VAE_DOWNSAMPLING_RATIO / VAE_SAMPLE_RATE
    estimated_frames = math.ceil(
        total_seconds * VAE_SAMPLE_RATE / VAE_DOWNSAMPLING_RATIO
    )

    if estimated_frames <= MAX_DURATION_FRAMES:
        return

    retained_melody_seconds = max(0.0, max_seconds - ref_seconds)
    dropped_melody_seconds = max(0.0, melody_seconds - retained_melody_seconds)
    print()
    print("!" * 72)
    print("[WARNING] 输入总长度超过模型的 4096 latent 帧上限（约 190.24 秒）。")
    print(f"[WARNING] 预计输入长度：{total_seconds:.2f} 秒，约 {estimated_frames} 帧。")
    if ref_seconds >= max_seconds:
        print(
            "[WARNING] 参考音频（含静音）已经达到上限，"
            "参考音频尾部会被截断，旋律音频不会进入本次推理。"
        )
    else:
        print(
            "[WARNING] 模型按参考音频在前、旋律音频在后的顺序处理，"
            f"超出部分会从旋律音频末尾截断，约 {dropped_melody_seconds:.2f} 秒。"
        )
    print("!" * 72)
    try:
        input("[INPUT] 确认继续请输入回车，输入 Ctrl+C 可取消：")
    except EOFError as exc:
        raise RuntimeError("当前终端不支持交互确认，已停止超长输入推理。") from exc


def get_model(ckpt_path: str):
    global _model
    if _model is None:
        from runtime_env import require_local_ckpt
        from src.YingMusicSinger.infer.YingMusicSinger import YingMusicSinger

        _model = YingMusicSinger.from_pretrained(require_local_ckpt(ckpt_path))
        _model = _model.to(get_device())
    _model.eval()
    return _model


def get_separator(sep_dir: str):
    global _separator
    if _separator is None:
        config_path = os.path.join(sep_dir, "config_vocals_mel_band_roformer_kj.yaml")
        checkpoint_path = os.path.join(sep_dir, "MelBandRoformer.ckpt")
        for path in (config_path, checkpoint_path):
            if not os.path.isfile(path):
                raise FileNotFoundError(
                    f"人声分离权重缺失：{path}；不用人声分离就不会读这些文件"
                )
        from src.third_party.MusicSourceSeparationTraining.inference_api import Separator
        _separator = Separator(
            config_path=config_path,
            checkpoint_path=checkpoint_path,
        )
    return _separator


# ---------------------------------------------------------------------------
# Vocal separation
# ---------------------------------------------------------------------------
def separate_vocals(audio_path: str, sep_dir: str) -> tuple:
    """
    Separate vocals and accompaniment, returns (vocals_path, accompaniment_path).
    """
    separator = get_separator(sep_dir)
    wav, sr = torchaudio.load(audio_path)
    vocal_wav, inst_wav, out_sr = separator.separate(wav, sr)

    tmp_dir = tempfile.mkdtemp()
    vocals_path = os.path.join(tmp_dir, "vocals.wav")
    accomp_path = os.path.join(tmp_dir, "accompaniment.wav")
    torchaudio.save(vocals_path, torch.from_numpy(vocal_wav), out_sr)
    torchaudio.save(accomp_path, torch.from_numpy(inst_wav), out_sr)
    return vocals_path, accomp_path


# ---------------------------------------------------------------------------
# Mix vocals + accompaniment
# ---------------------------------------------------------------------------
def mix_vocal_and_accompaniment(vocal_path: str, accomp_path: str, vocal_gain: float = 1.0) -> str:
    vocal_wav, vocal_sr = torchaudio.load(vocal_path)
    accomp_wav, accomp_sr = torchaudio.load(accomp_path)

    if accomp_sr != vocal_sr:
        accomp_wav = torchaudio.functional.resample(accomp_wav, accomp_sr, vocal_sr)

    if vocal_wav.shape[0] != accomp_wav.shape[0]:
        if vocal_wav.shape[0] == 1:
            vocal_wav = vocal_wav.expand(accomp_wav.shape[0], -1)
        else:
            accomp_wav = accomp_wav.expand(vocal_wav.shape[0], -1)

    min_len = min(vocal_wav.shape[1], accomp_wav.shape[1])
    mixed = vocal_wav[:, :min_len] * vocal_gain + accomp_wav[:, :min_len]

    peak = mixed.abs().max()
    if peak > 1.0:
        mixed = mixed / peak

    out_path = os.path.join(tempfile.mkdtemp(), "mixed_output.wav")
    torchaudio.save(out_path, mixed, sample_rate=vocal_sr)
    return out_path


# ---------------------------------------------------------------------------
# Main inference pipeline
# ---------------------------------------------------------------------------
def synthesize(args):
    # 在可选的人声分离和大模型加载之前确认，避免用户等待后才发现输入会被截断。
    confirm_long_input(
        ref_audio_path=args.ref_audio,
        melody_audio_path=args.melody_audio,
        sil_len_to_end=args.sil_len_to_end,
    )

    actual_seed = args.seed if args.seed >= 0 else random.randint(0, 2**31 - 1)
    print(f"[INFO] Using seed: {actual_seed}")

    actual_ref_path = args.ref_audio
    actual_melody_path = args.melody_audio
    melody_accomp_path = None

    # Step 1: Vocal separation (optional)
    if args.separate_vocals:
        print("[INFO] Separating vocals from reference audio...")
        actual_ref_path, _ = separate_vocals(args.ref_audio, args.sep_dir)

        print("[INFO] Separating vocals from melody audio...")
        actual_melody_path, melody_accomp_path = separate_vocals(
            args.melody_audio, args.sep_dir
        )

    # Step 2: Model inference
    print(f"[INFO] Loading local model: {args.ckpt_path}")
    model = get_model(args.ckpt_path)

    print("[INFO] Running synthesis...")
    audio_tensor, sr = model(
        ref_audio_path=actual_ref_path,
        melody_audio_path=actual_melody_path,
        ref_text=args.ref_text.strip(),
        target_text=args.target_text.strip(),
        lrc_align_mode="sentence_level",
        sil_len_to_end=args.sil_len_to_end,
        t_shift=args.t_shift,
        nfe_step=args.nfe_step,
        cfg_strength=args.cfg_strength,
        seed=actual_seed,
    )

    vocal_out_path = os.path.join(tempfile.mkdtemp(), "vocal_output.wav")
    torchaudio.save(vocal_out_path, audio_tensor.to("cpu"), sample_rate=sr)

    # Step 3: Mix accompaniment (optional)
    if args.separate_vocals and args.mix_accompaniment and melody_accomp_path is not None:
        print("[INFO] Mixing vocals with accompaniment...")
        final_path = mix_vocal_and_accompaniment(vocal_out_path, melody_accomp_path)
    else:
        final_path = vocal_out_path

    # 未指定输出路径时沿用旋律文件格式，无法识别扩展名则使用 FLAC。
    melody_ext = os.path.splitext(args.melody_audio)[1].lower()
    supported_exts = {".wav", ".flac", ".ogg", ".mp3", ".sph"}
    output_ext = melody_ext if melody_ext in supported_exts else ".flac"
    output_path = args.output or os.path.splitext(args.melody_audio)[0] + "_out" + output_ext

    # Write to specified output path
    out_wav, out_sr = torchaudio.load(final_path)
    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    torchaudio.save(output_path, out_wav, sample_rate=out_sr)
    print(f"[INFO] Saved to: {output_path}")


# ---------------------------------------------------------------------------
# Argument parser
# ---------------------------------------------------------------------------
def parse_args():
    parser = argparse.ArgumentParser(
        description="YingMusic Singer - Single sample command line inference"
    )

    # Required
    parser.add_argument("--ref_audio", required=True,
                        help="Reference audio path")
    parser.add_argument("--melody_audio", required=True,
                        help="Melody audio path")
    parser.add_argument("--ref_text", required=True,
                        help="Reference lyrics, use | to separate phrases")
    parser.add_argument("--target_text", required=True,
                        help="Target lyrics, use | to separate phrases")

    # Output
    parser.add_argument("--output", default="",
                        help="Output audio path (default: melody_audio filename with _out suffix and matching format)")

    # Local weights, no downloads
    parser.add_argument("--ckpt_path", default="./checkpoints",
                        help="Local model directory (config.json + model.safetensors)")
    parser.add_argument("--sep_dir", default="./checkpoints/ckpts",
                        help="Local vocal-separation weights directory (only used with --separate_vocals)")

    # Optional flags
    parser.add_argument("--separate_vocals", action="store_true",
                        help="Separate vocals before synthesis")
    parser.add_argument("--mix_accompaniment", action="store_true",
                        help="Mix accompaniment into output (requires --separate_vocals)")

    # Advanced params
    parser.add_argument("--nfe_step", type=int, default=32,
                        help="NFE steps (default: 32)")
    parser.add_argument("--cfg_strength", type=float, default=3.0,
                        help="CFG strength (default: 3.0)")
    parser.add_argument("--t_shift", type=float, default=0.5,
                        help="t-shift (default: 0.5)")
    parser.add_argument("--sil_len_to_end", type=float, default=0.5,
                        help="Silence padding in seconds (default: 0.5)")
    parser.add_argument("--seed", type=int, default=-1,
                        help="Random seed, -1 for random (default: -1)")

    return parser.parse_args()


if __name__ == "__main__":
    from runtime_env import bootstrap

    bootstrap()
    args = parse_args()
    synthesize(args)

