#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
MinuteFlow GPU 说话人分离与声纹提取工作进程（支持 Apple Silicon MPS 与 NVIDIA CUDA）。

设计约束：
- 仅依赖 Python 3.9+ 标准库、numpy 与 torch（不依赖 onnx / onnxruntime / torchaudio / pyannote.audio）。
- 直接复用应用已下载的 ONNX 模型权重（pyannote-segmentation-3.0 与 3D-Speaker / WeSpeaker ONNX），
  零额外模型下载，声纹向量与 sherpa-onnx CPU 路径保持高度一致（余弦相似度 >= 0.998）。
- 通过 stdin 接收单条 JSON 请求，通过 stdout 按 NDJSON 输出阶段进度帧与最终结果帧，
  方便主进程实时更新 UI 进度并支持随时中止。
"""

import collections
import itertools
import json
import math
import struct
import sys
import wave
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F


# ---------------------------------------------------------------------------
# NDJSON 协议输出
# ---------------------------------------------------------------------------

def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def emit_progress(progress):
    emit({"progress": progress})


# ---------------------------------------------------------------------------
# 16kHz 单声道 WAV 读取（纯标准库，无 torchaudio / soundfile 依赖）
# ---------------------------------------------------------------------------

def read_wav_16k_mono(file_path):
    with wave.open(str(file_path), "rb") as wf:
        sr = wf.getframerate()
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)
    if sr != 16000:
        raise ValueError(f"说话人模型需要 16000Hz 音频，实际为 {sr}Hz。")
    if sampwidth == 2:
        data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif sampwidth == 4:
        data = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    elif sampwidth == 1:
        data = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError(f"不支持的 WAV 位深：{sampwidth * 8} bit。")
    if channels > 1:
        data = data.reshape(-1, channels)[:, 0].copy()
    return sr, data


# ---------------------------------------------------------------------------
# 精简纯 Python ONNX Protobuf 解析器（零 onnx 包依赖）
# ---------------------------------------------------------------------------

def _read_varint(buf, pos):
    val = 0
    shift = 0
    while True:
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, pos
        shift += 7


def _iter_fields(buf, start, end):
    pos = start
    while pos < end:
        tag, pos = _read_varint(buf, pos)
        field, wire = tag >> 3, tag & 7
        if wire == 0:
            v, pos = _read_varint(buf, pos)
            yield field, wire, v
        elif wire == 1:
            yield field, wire, buf[pos:pos + 8]
            pos += 8
        elif wire == 2:
            ln, pos = _read_varint(buf, pos)
            yield field, wire, (pos, pos + ln)
            pos += ln
        elif wire == 5:
            yield field, wire, buf[pos:pos + 4]
            pos += 4
        else:
            raise ValueError(f"Unsupported protobuf wire type {wire}")


def _signed_int64(v):
    return v - (1 << 64) if v >= (1 << 63) else v


_ONNX_DTYPE = {
    1: np.float32,
    2: np.uint8,
    3: np.int8,
    4: np.uint16,
    5: np.int16,
    6: np.int32,
    7: np.int64,
    9: np.bool_,
    10: np.float16,
    11: np.float64,
    12: np.uint32,
    13: np.uint64,
}


def _parse_tensor(buf, start, end):
    dims = []
    dtype = 1
    name = ""
    raw = None
    float_data = []
    int32_data = []
    int64_data = []
    double_data = []
    for f, w, v in _iter_fields(buf, start, end):
        if f == 1:
            if w == 0:
                dims.append(_signed_int64(v))
            elif w == 2:
                p, e = v
                while p < e:
                    dv, p = _read_varint(buf, p)
                    dims.append(_signed_int64(dv))
        elif f == 2 and w == 0:
            dtype = v
        elif f == 4:
            if w == 5:
                float_data.append(struct.unpack("<f", v)[0])
            elif w == 2:
                p, e = v
                float_data.extend(np.frombuffer(buf, dtype=np.float32, count=(e - p) // 4, offset=p).tolist())
        elif f == 5:
            if w == 0:
                int32_data.append(_signed_int64(v))
            elif w == 2:
                p, e = v
                while p < e:
                    dv, p = _read_varint(buf, p)
                    int32_data.append(_signed_int64(dv))
        elif f == 7:
            if w == 0:
                int64_data.append(_signed_int64(v))
            elif w == 2:
                p, e = v
                while p < e:
                    dv, p = _read_varint(buf, p)
                    int64_data.append(_signed_int64(dv))
        elif f == 8 and w == 2:
            name = buf[v[0]:v[1]].decode("utf-8")
        elif f == 9 and w == 2:
            raw = buf[v[0]:v[1]]
        elif f == 10:
            if w == 1:
                double_data.append(struct.unpack("<d", v)[0])
            elif w == 2:
                p, e = v
                double_data.extend(np.frombuffer(buf, dtype=np.float64, count=(e - p) // 8, offset=p).tolist())
    np_dtype = _ONNX_DTYPE.get(dtype, np.float32)
    if raw is not None:
        arr = np.frombuffer(raw, dtype=np_dtype).copy()
    elif float_data:
        arr = np.array(float_data, dtype=np.float32)
    elif int64_data:
        arr = np.array(int64_data, dtype=np.int64)
    elif int32_data:
        arr = np.array(int32_data, dtype=np.int32)
    elif double_data:
        arr = np.array(double_data, dtype=np.float64)
    else:
        arr = np.empty(0, dtype=np_dtype)
    if dims:
        arr = arr.reshape(dims)
    elif arr.size == 1:
        arr = arr.reshape(())
    return name, arr


def _parse_attr(buf, start, end):
    name = ""
    atype = 0
    val_f = val_i = val_s = val_t = None
    vals_f = []
    vals_i = []
    for f, w, v in _iter_fields(buf, start, end):
        if f == 1 and w == 2:
            name = buf[v[0]:v[1]].decode("utf-8")
        elif f == 2 and w == 5:
            val_f = struct.unpack("<f", v)[0]
        elif f == 3 and w == 0:
            val_i = _signed_int64(v)
        elif f == 4 and w == 2:
            val_s = buf[v[0]:v[1]].decode("utf-8")
        elif f == 5 and w == 2:
            _, val_t = _parse_tensor(buf, v[0], v[1])
        elif f == 7:
            if w == 5:
                vals_f.append(struct.unpack("<f", v)[0])
            elif w == 2:
                p, e = v
                vals_f.extend(np.frombuffer(buf, dtype=np.float32, count=(e - p) // 4, offset=p).tolist())
        elif f == 8:
            if w == 0:
                vals_i.append(_signed_int64(v))
            elif w == 2:
                p, e = v
                while p < e:
                    dv, p = _read_varint(buf, p)
                    vals_i.append(_signed_int64(dv))
        elif f == 20 and w == 0:
            atype = v
    if atype == 1:
        return name, val_f
    if atype == 2:
        return name, val_i
    if atype == 3:
        return name, val_s
    if atype == 4:
        return name, val_t
    if atype == 6:
        return name, vals_f
    if atype == 7:
        return name, vals_i
    return name, val_i if val_i is not None else val_f


def parse_onnx_graph(path):
    buf = Path(path).read_bytes()
    nodes = []
    inits = {}
    inputs = []
    outputs = []
    metadata = {}
    for f, w, v in _iter_fields(buf, 0, len(buf)):
        if f == 14 and w == 2:
            k = val = ""
            for mf, mw, mv in _iter_fields(buf, v[0], v[1]):
                if mf == 1 and mw == 2:
                    k = buf[mv[0]:mv[1]].decode("utf-8")
                elif mf == 2 and mw == 2:
                    val = buf[mv[0]:mv[1]].decode("utf-8")
            metadata[k] = val
        elif f == 7 and w == 2:
            for gf, gw, gv in _iter_fields(buf, v[0], v[1]):
                if gf == 1 and gw == 2:
                    ins, outs, op, attrs = [], [], "", {}
                    for nf, nw, nv in _iter_fields(buf, gv[0], gv[1]):
                        if nf == 1 and nw == 2:
                            ins.append(buf[nv[0]:nv[1]].decode("utf-8"))
                        elif nf == 2 and nw == 2:
                            outs.append(buf[nv[0]:nv[1]].decode("utf-8"))
                        elif nf == 4 and nw == 2:
                            op = buf[nv[0]:nv[1]].decode("utf-8")
                        elif nf == 5 and nw == 2:
                            ak, av = _parse_attr(buf, nv[0], nv[1])
                            attrs[ak] = av
                    nodes.append((op, ins, outs, attrs))
                elif gf == 5 and gw == 2:
                    name, arr = _parse_tensor(buf, gv[0], gv[1])
                    inits[name] = arr
                elif gf == 11 and gw == 2:
                    for vf, vw, vv in _iter_fields(buf, gv[0], gv[1]):
                        if vf == 1 and vw == 2:
                            inputs.append(buf[vv[0]:vv[1]].decode("utf-8"))
                elif gf == 12 and gw == 2:
                    for vf, vw, vv in _iter_fields(buf, gv[0], gv[1]):
                        if vf == 1 and vw == 2:
                            outputs.append(buf[vv[0]:vv[1]].decode("utf-8"))
    return {"nodes": nodes, "inits": inits, "inputs": inputs, "outputs": outputs, "metadata": metadata}


# ---------------------------------------------------------------------------
# GPU Kaldi 80-dim FBank（与 sherpa-onnx / kaldi-native-fbank 参数对齐）
# ---------------------------------------------------------------------------

class KaldiFbankExtractor:
    """计算与 sherpa-onnx 对齐的 80 维 Kaldi FBank（snip_edges=False, high_freq=7600）。
    在 CPU 上用 PyTorch 矢量化计算（单段 <0.5ms，避免 MPS 上变长 rfft 反复重编译与同步），
    批量堆叠后再一次性送入 GPU 做深度网络前向。
    """

    def __init__(self, device=None, sample_rate=16000, num_mel_bins=80, low_freq=20.0, high_freq=7600.0):
        self.device = torch.device("cpu")
        self.sample_rate = sample_rate
        self.frame_length = 400  # 25ms @ 16kHz
        self.frame_shift = 160   # 10ms @ 16kHz
        self.n_fft = 512
        idx = torch.arange(self.frame_length, dtype=torch.float32)
        self.window = torch.pow(0.5 - 0.5 * torch.cos(2.0 * math.pi * idx / (self.frame_length - 1)), 0.85)
        low_mel = 1127.0 * math.log(1.0 + low_freq / 700.0)
        high_mel = 1127.0 * math.log(1.0 + high_freq / 700.0)
        mel_delta = (high_mel - low_mel) / (num_mel_bins + 1)
        freqs = torch.arange(self.n_fft // 2 + 1, dtype=torch.float32) * (sample_rate / self.n_fft)
        fft_mel = 1127.0 * torch.log(1.0 + freqs / 700.0)
        bins = torch.arange(num_mel_bins, dtype=torch.float32)
        left_mel = low_mel + bins * mel_delta
        center_mel = low_mel + (bins + 1) * mel_delta
        right_mel = low_mel + (bins + 2) * mel_delta
        up_slope = (fft_mel.unsqueeze(0) - left_mel.unsqueeze(1)) / (center_mel - left_mel).unsqueeze(1)
        down_slope = (right_mel.unsqueeze(1) - fft_mel.unsqueeze(0)) / (right_mel - center_mel).unsqueeze(1)
        fb = torch.clamp(torch.minimum(up_slope, down_slope), min=0.0)
        fb[:, -1] = 0.0  # Kaldi MelBanks excludes Nyquist bin
        self.mel_fb_t = fb.T.contiguous()  # (257, 80)

    @torch.inference_mode()
    def extract(self, waveform_np, normalize_samples=True, global_mean=True):
        """从单段 1D float32 音频提取 (T, 80) FBank（含 Kaldi snip_edges=False 镜像边界填充）。"""
        n_samples = int(len(waveform_np))
        if n_samples < self.frame_length:
            return None
        wav = torch.from_numpy(np.ascontiguousarray(waveform_np, dtype=np.float32)).to(self.device)
        if not normalize_samples:
            wav = wav * 32768.0
        # Kaldi snip_edges=False: num_frames = (n_samples + frame_shift // 2) // frame_shift
        num_frames = (n_samples + self.frame_shift // 2) // self.frame_shift
        if num_frames <= 0:
            return None
        # Offset of frame 0 center is frame_shift // 2, so frame 0 starts at (frame_shift - frame_length) // 2 = -120
        pad_left = (self.frame_length - self.frame_shift) // 2
        needed_end = (num_frames - 1) * self.frame_shift + self.frame_length - pad_left
        pad_right = max(0, needed_end - n_samples)
        # Reflect padding matching Kaldi's reflection on edges
        left_pad = torch.flip(wav[:min(pad_left, n_samples)], dims=[0])
        if left_pad.shape[0] < pad_left:
            left_pad = F.pad(left_pad, (pad_left - left_pad.shape[0], 0), mode="constant", value=0.0)
        if pad_right > 0:
            right_pad = torch.flip(wav[max(0, n_samples - pad_right):], dims=[0])
            if right_pad.shape[0] < pad_right:
                right_pad = F.pad(right_pad, (0, pad_right - right_pad.shape[0]), mode="constant", value=0.0)
            padded = torch.cat([left_pad, wav, right_pad], dim=0)
        else:
            padded = torch.cat([left_pad, wav], dim=0)
        frames = padded.as_strided((num_frames, self.frame_length), (self.frame_shift, 1)).clone()
        frames = frames - frames.mean(dim=1, keepdim=True)
        prev = torch.cat([frames[:, :1], frames[:, :-1]], dim=1)
        frames = frames - 0.97 * prev
        frames = frames * self.window.unsqueeze(0)
        spec = torch.fft.rfft(frames, n=self.n_fft)
        power = spec.real.square() + spec.imag.square()
        mel_e = torch.matmul(power, self.mel_fb_t)
        mel_e = torch.clamp(mel_e, min=1.1920929e-7)
        feat = torch.log(mel_e)
        if global_mean:
            feat = feat - feat.mean(dim=0, keepdim=True)
        return feat  # (T, 80) on GPU


# ---------------------------------------------------------------------------
# 通用纯 PyTorch ONNX 声纹模型执行器（ERes2NetV2 / ERes2Net / CAM++ / WeSpeaker）
# ---------------------------------------------------------------------------

class TorchOnnxEmbeddingRunner:
    def __init__(self, onnx_path, device):
        g = parse_onnx_graph(onnx_path)
        self.device = torch.device(device)
        self.input_name = g["inputs"][0]
        self.output_name = g["outputs"][0]
        self.metadata = g["metadata"]
        self.normalize_samples = self.metadata.get("normalize_samples", "1") != "0"
        self.global_mean = self.metadata.get("feature_normalize_type", "global-mean") == "global-mean"
        self.output_dim = int(self.metadata.get("output_dim", "0") or 0)
        self.const_tensors = {}
        self.const_cpu = {}
        for k, arr in g["inits"].items():
            t = torch.from_numpy(arr)
            self.const_cpu[k] = t
            self.const_tensors[k] = t.to(self.device) if (t.dtype in (torch.float32, torch.float16) and t.numel() > 1) else t
        self.nodes = []
        for op, ins, outs, attrs in g["nodes"]:
            if op == "Constant":
                arr = attrs.get("value")
                t = torch.from_numpy(arr) if isinstance(arr, np.ndarray) else torch.tensor(arr)
                self.const_cpu[outs[0]] = t
                self.const_tensors[outs[0]] = t.to(self.device) if (t.dtype in (torch.float32, torch.float16) and t.numel() > 1) else t
            else:
                # 预解析 Clip / Split / Unsqueeze / ReduceMean 的静态标量或列表，彻底消除前向中的 GPU 同步
                pre = dict(attrs)
                if op == "Clip":
                    if len(ins) > 1 and ins[1] in self.const_cpu:
                        pre["_lo"] = float(self.const_cpu[ins[1]].item())
                    elif "min" in attrs:
                        pre["_lo"] = float(attrs["min"])
                    if len(ins) > 2 and ins[2] in self.const_cpu:
                        pre["_hi"] = float(self.const_cpu[ins[2]].item())
                    elif "max" in attrs:
                        pre["_hi"] = float(attrs["max"])
                elif op == "Split" and len(ins) > 1 and ins[1] in self.const_cpu:
                    pre["_splits"] = self.const_cpu[ins[1]].tolist()
                elif op == "Unsqueeze" and len(ins) > 1 and ins[1] in self.const_cpu:
                    pre["_axes"] = self.const_cpu[ins[1]].tolist()
                elif op == "ReduceMean" and len(ins) > 1 and ins[1] in self.const_cpu:
                    pre["_axes"] = self.const_cpu[ins[1]].tolist()
                self.nodes.append((op, ins, outs, pre))
        self.last_use = {}
        for idx, (_, ins, _, _) in enumerate(self.nodes):
            for name in ins:
                if name and name not in self.const_tensors:
                    self.last_use[name] = idx
        self.fbank = KaldiFbankExtractor(self.device)

    def _to_dev(self, t):
        return t if t.device == self.device else t.to(self.device)

    def _align_binary(self, a, b):
        if a.device != b.device:
            if a.device == self.device:
                b = b.to(self.device)
            else:
                a = a.to(self.device)
        return a, b

    @torch.inference_mode()
    def forward_batch(self, x_tensor):
        env = dict(self.const_tensors)
        env[self.input_name] = self._to_dev(x_tensor)
        for idx, (op, ins, outs, attrs) in enumerate(self.nodes):
            if op == "Conv":
                x = self._to_dev(env[ins[0]])
                w = self._to_dev(env[ins[1]])
                b = self._to_dev(env[ins[2]]) if len(ins) > 2 and ins[2] else None
                strides = attrs.get("strides", [1] * (x.ndim - 2))
                dilations = attrs.get("dilations", [1] * (x.ndim - 2))
                group = attrs.get("group", 1)
                pads = attrs.get("pads", [0] * (2 * (x.ndim - 2)))
                if x.ndim == 4:
                    pt, pl, pb, pr = pads
                    if pt == pb and pl == pr:
                        y = F.conv2d(x, w, b, stride=tuple(strides), padding=(pt, pl), dilation=tuple(dilations), groups=group)
                    else:
                        x = F.pad(x, (pl, pr, pt, pb))
                        y = F.conv2d(x, w, b, stride=tuple(strides), padding=0, dilation=tuple(dilations), groups=group)
                elif x.ndim == 3:
                    pl, pr = pads
                    if pl == pr:
                        y = F.conv1d(x, w, b, stride=strides[0], padding=pl, dilation=dilations[0], groups=group)
                    else:
                        x = F.pad(x, (pl, pr))
                        y = F.conv1d(x, w, b, stride=strides[0], padding=0, dilation=dilations[0], groups=group)
                else:
                    raise NotImplementedError(f"Unsupported Conv ndim={x.ndim}")
                env[outs[0]] = y
            elif op == "BatchNormalization":
                x = self._to_dev(env[ins[0]])
                scale = self._to_dev(env[ins[1]])
                bias = self._to_dev(env[ins[2]])
                mean = self._to_dev(env[ins[3]])
                var = self._to_dev(env[ins[4]])
                eps = attrs.get("epsilon", 1e-5)
                env[outs[0]] = F.batch_norm(x, mean, var, scale, bias, training=False, eps=eps)
            elif op == "Relu":
                env[outs[0]] = F.relu(self._to_dev(env[ins[0]]))
            elif op == "LeakyRelu":
                env[outs[0]] = F.leaky_relu(self._to_dev(env[ins[0]]), attrs.get("alpha", 0.01))
            elif op == "Clip":
                x = self._to_dev(env[ins[0]])
                lo = attrs.get("_lo") if "_lo" in attrs else (float(env[ins[1]].item()) if len(ins) > 1 and ins[1] else attrs.get("min", None))
                hi = attrs.get("_hi") if "_hi" in attrs else (float(env[ins[2]].item()) if len(ins) > 2 and ins[2] else attrs.get("max", None))
                env[outs[0]] = torch.clamp(x, min=lo, max=hi)
            elif op == "Add":
                a, b = self._align_binary(env[ins[0]], env[ins[1]])
                env[outs[0]] = a + b
            elif op == "Sub":
                a, b = self._align_binary(env[ins[0]], env[ins[1]])
                env[outs[0]] = a - b
            elif op == "Mul":
                a, b = self._align_binary(env[ins[0]], env[ins[1]])
                env[outs[0]] = a * b
            elif op == "Div":
                a, b = self._align_binary(env[ins[0]], env[ins[1]])
                env[outs[0]] = a / b
            elif op == "Sqrt":
                env[outs[0]] = torch.sqrt(self._to_dev(env[ins[0]]))
            elif op == "Sigmoid":
                env[outs[0]] = torch.sigmoid(self._to_dev(env[ins[0]]))
            elif op == "Tanh":
                env[outs[0]] = torch.tanh(self._to_dev(env[ins[0]]))
            elif op == "Concat":
                axis = attrs.get("axis", 0)
                tensors = [env[k] for k in ins]
                if any(t.device == self.device for t in tensors):
                    tensors = [self._to_dev(t) for t in tensors]
                env[outs[0]] = torch.cat(tensors, dim=axis)
            elif op == "Split":
                x = self._to_dev(env[ins[0]])
                axis = attrs.get("axis", 0)
                if "_splits" in attrs:
                    res = torch.split(x, attrs["_splits"], dim=axis)
                elif len(ins) > 1 and ins[1]:
                    splits = env[ins[1]].cpu().tolist()
                    res = torch.split(x, splits, dim=axis)
                elif "split" in attrs:
                    res = torch.split(x, attrs["split"], dim=axis)
                else:
                    n = len(outs)
                    size = math.ceil(x.shape[axis] / n)
                    res = torch.split(x, size, dim=axis)
                for o, r in zip(outs, res):
                    env[o] = r
            elif op == "Slice":
                x = env[ins[0]]
                starts = env[ins[1]].cpu().tolist()
                ends = env[ins[2]].cpu().tolist()
                axes = env[ins[3]].cpu().tolist() if len(ins) > 3 and ins[3] else list(range(len(starts)))
                steps = env[ins[4]].cpu().tolist() if len(ins) > 4 and ins[4] else [1] * len(starts)
                slices = [slice(None)] * x.ndim
                for s, e, a, st in zip(starts, ends, axes, steps):
                    if a < 0:
                        a += x.ndim
                    dim_len = x.shape[a]
                    if s < 0:
                        s = max(0, dim_len + s)
                    if e < 0:
                        e = max(0, dim_len + e)
                    e = min(dim_len, e)
                    slices[a] = slice(s, e, st)
                env[outs[0]] = x[tuple(slices)]
            elif op == "Pad":
                x = self._to_dev(env[ins[0]])
                pads = env[ins[1]].cpu().tolist()
                n = x.ndim
                # ONNX pads: [b0, b1, ..., e0, e1, ...] -> PyTorch F.pad reversed pairs
                torch_pads = []
                for ax in range(n - 1, -1, -1):
                    torch_pads.extend([pads[ax], pads[ax + n]])
                mode = attrs.get("mode", "constant")
                val = float(env[ins[2]].item()) if len(ins) > 2 and ins[2] else 0.0
                env[outs[0]] = F.pad(x, torch_pads, mode=mode, value=val if mode == "constant" else None)
            elif op == "Transpose":
                x = self._to_dev(env[ins[0]])
                perm = attrs.get("perm")
                env[outs[0]] = x.permute(*perm) if perm else x.T
            elif op == "Unsqueeze":
                x = env[ins[0]]
                axes = attrs.get("_axes") if "_axes" in attrs else (env[ins[1]].cpu().tolist() if len(ins) > 1 and ins[1] else attrs.get("axes", []))
                for ax in sorted(axes):
                    x = x.unsqueeze(ax)
                env[outs[0]] = x
            elif op == "Squeeze":
                x = env[ins[0]]
                axes = env[ins[1]].cpu().tolist() if len(ins) > 1 and ins[1] else attrs.get("axes", None)
                if axes is None:
                    x = x.squeeze()
                else:
                    for ax in sorted([a if a >= 0 else x.ndim + a for a in axes], reverse=True):
                        x = x.squeeze(ax)
                env[outs[0]] = x
            elif op == "Reshape":
                x = self._to_dev(env[ins[0]])
                shape = env[ins[1]].cpu().tolist()
                shape = [x.shape[i] if s == 0 else s for i, s in enumerate(shape)]
                env[outs[0]] = x.reshape(shape)
            elif op == "GlobalAveragePool":
                x = self._to_dev(env[ins[0]])
                dims = tuple(range(2, x.ndim))
                env[outs[0]] = x.mean(dim=dims, keepdim=True)
            elif op == "ReduceMean":
                x = self._to_dev(env[ins[0]])
                axes = attrs.get("_axes") if "_axes" in attrs else (env[ins[1]].cpu().tolist() if len(ins) > 1 and ins[1] else attrs.get("axes", None))
                keepdims = bool(attrs.get("keepdims", 1))
                env[outs[0]] = x.mean(dim=axes, keepdim=keepdims) if axes is not None else x.mean()
            elif op == "ReduceProd":
                x = env[ins[0]]
                axes = env[ins[1]].cpu().tolist() if len(ins) > 1 and ins[1] else attrs.get("axes", None)
                keepdims = bool(attrs.get("keepdims", 1))
                if axes is not None:
                    for ax in sorted([a if a >= 0 else x.ndim + a for a in axes], reverse=True):
                        x = x.prod(dim=ax, keepdim=keepdims)
                else:
                    x = x.prod()
                env[outs[0]] = x
            elif op == "Flatten":
                x = self._to_dev(env[ins[0]])
                axis = attrs.get("axis", 1)
                if axis < 0:
                    axis += x.ndim
                d0 = math.prod(x.shape[:axis]) if axis > 0 else 1
                env[outs[0]] = x.reshape(d0, -1)
            elif op == "Shape":
                env[outs[0]] = torch.tensor(list(env[ins[0]].shape), dtype=torch.int64)
            elif op == "Gather":
                x = env[ins[0]]
                indices = env[ins[1]]
                axis = attrs.get("axis", 0)
                if axis < 0:
                    axis += x.ndim
                idx_t = indices.long() if x.device.type == "cpu" else indices.to(self.device).long()
                if x.device.type == "cpu" and idx_t.device.type != "cpu":
                    idx_t = idx_t.cpu()
                idx_t = torch.where(idx_t < 0, idx_t + x.shape[axis], idx_t)
                env[outs[0]] = x.index_select(axis, idx_t.reshape(-1)).reshape(
                    x.shape[:axis] + idx_t.shape + x.shape[axis + 1:]
                )
            elif op == "Cast":
                x = env[ins[0]]
                to = attrs.get("to", 1)
                dt_map = {1: torch.float32, 6: torch.int32, 7: torch.int64, 10: torch.float16, 11: torch.float64}
                t = x.to(dt_map.get(to, torch.float32))
                env[outs[0]] = t.to(self.device) if t.dtype in (torch.float32, torch.float16) else t
            elif op == "Gemm":
                a = self._to_dev(env[ins[0]])
                b = self._to_dev(env[ins[1]])
                c = self._to_dev(env[ins[2]]) if len(ins) > 2 and ins[2] else None
                if attrs.get("transA", 0):
                    a = a.T
                if attrs.get("transB", 0):
                    b = b.T
                alpha = attrs.get("alpha", 1.0)
                beta = attrs.get("beta", 1.0)
                y = alpha * (a @ b)
                if c is not None:
                    y = y + beta * c
                env[outs[0]] = y
            elif op == "MatMul":
                a = self._to_dev(env[ins[0]])
                b = self._to_dev(env[ins[1]])
                env[outs[0]] = torch.matmul(a, b)
            else:
                raise NotImplementedError(f"Unsupported embedding ONNX op: {op}")
            for name in ins:
                if self.last_use.get(name) == idx:
                    env.pop(name, None)
        out = env[self.output_name]
        if not self.output_dim and out.ndim >= 2:
            self.output_dim = int(out.shape[-1])
        return out

    @torch.inference_mode()
    def embed_waveforms(self, wave_list, batch_size=16, exact=False):
        """
        批量提取声纹向量（返回与 wave_list 等长的 list[np.ndarray | None]）。
        - exact=True：逐条无裁剪精准提取（用于声纹注册、最终说话人簇心）；
        - exact=False：按 25 帧（0.25s）粒度分桶后在 GPU 上按 batch_size 批量提取，兼顾 5-7x 速度与精度。
        """
        results = [None] * len(wave_list)
        feats = []
        for idx, wav in enumerate(wave_list):
            if wav is None or len(wav) < 16000:  # < 1s 拒绝（与 sherpa-onnx/eres2net 约束一致）
                continue
            f = self.fbank.extract(wav, normalize_samples=self.normalize_samples, global_mean=self.global_mean)
            if f is not None and f.shape[0] >= 25:
                feats.append((idx, f))
        if not feats:
            return results

        if exact or len(feats) <= 2:
            for idx, f in feats:
                emb = self.forward_batch(f.unsqueeze(0)).detach().cpu().numpy()[0]
                results[idx] = emb
            return results

        # 收敛到固定 4 个长度档位（2s / 4s / 6s / 10s）：大幅减少 Apple MPS / CUDA 动态 shape 重编译开销，
        # 60 分钟长会议全流程只需编译至多 4 个计算图，后续窗口直接全速批处理。
        fixed_buckets = (200, 400, 600, 1000)
        buckets = collections.defaultdict(list)
        for idx, f in feats:
            t_len = f.shape[0]
            bucket_len = next((b for b in fixed_buckets if t_len <= b), fixed_buckets[-1])
            buckets[bucket_len].append((idx, f))

        for bucket_len, items in buckets.items():
            for start in range(0, len(items), batch_size):
                chunk = items[start:start + batch_size]
                batch_tensors = []
                for _, f in chunk:
                    t_len = f.shape[0]
                    if t_len > bucket_len:
                        batch_tensors.append(f[:bucket_len])
                    elif t_len < bucket_len:
                        pad_n = bucket_len - t_len
                        # 用尾部帧镜像补齐少量帧，避免 0 值拉低均值
                        tail = torch.flip(f[-min(pad_n, t_len):], dims=[0])
                        if tail.shape[0] < pad_n:
                            tail = F.pad(tail, (0, 0, 0, pad_n - tail.shape[0]), mode="replicate")
                        batch_tensors.append(torch.cat([f, tail], dim=0))
                    else:
                        batch_tensors.append(f)
                x = torch.stack(batch_tensors, dim=0)
                out = self.forward_batch(x).detach().cpu().numpy()
                for (orig_idx, _), emb in zip(chunk, out):
                    results[orig_idx] = emb
        return results


# ---------------------------------------------------------------------------
# Pyannote Segmentation 3.0 纯 PyTorch GPU 执行器（兼容 INT8 与 FP32 导出）
# ---------------------------------------------------------------------------

POWERSET_CLASSES = (
    (),
    (0,),
    (1,),
    (2,),
    (0, 1),
    (0, 2),
    (1, 2),
)


class PyannoteSeg3Torch(nn.Module):
    def __init__(self, onnx_path, device):
        super().__init__()
        g = parse_onnx_graph(onnx_path)
        inits = g["inits"]
        if "sincnet.conv1d.0.filterbank.low_hz_" not in inits:
            raise ValueError("当前分离模型不是 pyannote-segmentation-3.0 结构，无法启用 PyTorch GPU 加速。")
        self.metadata = g["metadata"]
        self.window_size = int(self.metadata.get("window_size", "160000") or 160000)
        self.rf_shift = int(self.metadata.get("receptive_field_shift", "270") or 270)
        self.rf_size = int(self.metadata.get("receptive_field_size", "991") or 991)

        consts = {}
        for op, ins, outs, attrs in g["nodes"]:
            if op == "Constant":
                consts[outs[0]] = attrs.get("value")

        def dq(name, scale_axis=0):
            if name in inits:
                return inits[name].astype(np.float32)
            q = inits[f"{name}_quantized"].astype(np.float32)
            s = inits[f"{name}_scale"].astype(np.float32)
            zp = inits[f"{name}_zero_point"].astype(np.float32)
            if s.ndim == 1:
                shape = [1] * q.ndim
                shape[scale_axis] = -1
                s = s.reshape(shape)
                zp = zp.reshape(shape)
            return (q - zp) * s

        # 重建常量 SincNet 80x1x251 带通滤波器核
        c1 = float(consts.get("/sincnet/conv1d.0/Constant_1_output_0", 50.0 / 16000.0))
        c2 = float(consts.get("/sincnet/conv1d.0/Constant_2_output_0", 50.0 / 16000.0))
        c3 = float(consts.get("/sincnet/conv1d.0/Constant_3_output_0", 50.0 / 16000.0))
        c4 = float(consts.get("/sincnet/conv1d.0/Constant_4_output_0", 0.5))
        low_hz = np.abs(inits["sincnet.conv1d.0.filterbank.low_hz_"].astype(np.float32)) + c1
        band_hz = np.abs(inits["sincnet.conv1d.0.filterbank.band_hz_"].astype(np.float32))
        high_hz = np.clip(low_hz + c2 + band_hz, c3, c4)
        n_ = dq("sincnet.conv1d.0.filterbank.n_")
        win = inits["sincnet.conv1d.0.filterbank.window_"].astype(np.float32)
        div_node = next(n for n in g["nodes"] if n[0] == "Div" and "conv1d.0" in n[2][0])
        div_denom = inits[div_node[1][1]].astype(np.float32)
        f_low = np.matmul(low_hz, n_)
        f_high = np.matmul(high_hz, n_)
        band = (high_hz - low_hz)[:, 0]
        bp_left = ((np.sin(f_high) - np.sin(f_low)) / div_denom) * win
        bp_center = (band * 2.0)[:, None]
        bp_right = bp_left[:, ::-1]
        bp_even = np.concatenate([bp_left, bp_center, bp_right], axis=1) / (band * 2.0)[:, None]
        bp_odd_left = ((np.cos(f_low) - np.cos(f_high)) / div_denom) * win
        bp_odd_center = np.zeros((40, 1), dtype=np.float32)
        bp_odd_right = -bp_odd_left[:, ::-1]
        bp_odd = np.concatenate([bp_odd_left, bp_odd_center, bp_odd_right], axis=1) / (band * 2.0)[:, None]
        sinc_kernel = np.concatenate([bp_even[:, None, :], bp_odd[:, None, :]], axis=0)

        self.register_buffer("wav_norm_w", torch.from_numpy(inits["sincnet.wav_norm1d.weight"].astype(np.float32)))
        self.register_buffer("wav_norm_b", torch.from_numpy(inits["sincnet.wav_norm1d.bias"].astype(np.float32)))
        self.register_buffer("conv0_w", torch.from_numpy(sinc_kernel))
        self.register_buffer("norm0_w", torch.from_numpy(inits["sincnet.norm1d.0.weight"].astype(np.float32)))
        self.register_buffer("norm0_b", torch.from_numpy(inits["sincnet.norm1d.0.bias"].astype(np.float32)))
        self.register_buffer("conv1_w", torch.from_numpy(dq("sincnet.conv1d.1.weight")))
        self.register_buffer("conv1_b", torch.from_numpy(inits["sincnet.conv1d.1.bias"].astype(np.float32)))
        self.register_buffer("norm1_w", torch.from_numpy(inits["sincnet.norm1d.1.weight"].astype(np.float32)))
        self.register_buffer("norm1_b", torch.from_numpy(inits["sincnet.norm1d.1.bias"].astype(np.float32)))
        self.register_buffer("conv2_w", torch.from_numpy(dq("sincnet.conv1d.2.weight")))
        self.register_buffer("conv2_b", torch.from_numpy(inits["sincnet.conv1d.2.bias"].astype(np.float32)))
        self.register_buffer("norm2_w", torch.from_numpy(inits["sincnet.norm1d.2.weight"].astype(np.float32)))
        self.register_buffer("norm2_b", torch.from_numpy(inits["sincnet.norm1d.2.bias"].astype(np.float32)))

        lstm_nodes = [n for n in g["nodes"] if n[0] in ("DynamicQuantizeLSTM", "LSTM")]
        hidden_size = int(lstm_nodes[0][3].get("hidden_size", 128))
        self.lstm = nn.LSTM(60, hidden_size, num_layers=len(lstm_nodes), bidirectional=True, batch_first=False)

        def reorder_gates(arr, axis):
            i, o, f, c = np.split(arr, 4, axis=axis)
            return np.concatenate([i, f, c, o], axis=axis)

        with torch.no_grad():
            for l_idx, (op, ins, _, _) in enumerate(lstm_nodes):
                if op == "DynamicQuantizeLSTM":
                    w_base = ins[1][:-len("_quantized")]
                    r_base = ins[2][:-len("_quantized")]
                    W = np.transpose(dq(w_base, scale_axis=0), (0, 2, 1))
                    R = np.transpose(dq(r_base, scale_axis=0), (0, 2, 1))
                else:
                    W = inits[ins[1]].astype(np.float32)
                    R = inits[ins[2]].astype(np.float32)
                B = inits[ins[3]].astype(np.float32)
                W = reorder_gates(W, axis=1)
                R = reorder_gates(R, axis=1)
                half = 4 * hidden_size
                Wb = reorder_gates(B[:, :half], axis=1)
                Rb = reorder_gates(B[:, half:], axis=1)
                getattr(self.lstm, f"weight_ih_l{l_idx}").copy_(torch.from_numpy(W[0]))
                getattr(self.lstm, f"weight_hh_l{l_idx}").copy_(torch.from_numpy(R[0]))
                getattr(self.lstm, f"bias_ih_l{l_idx}").copy_(torch.from_numpy(Wb[0]))
                getattr(self.lstm, f"bias_hh_l{l_idx}").copy_(torch.from_numpy(Rb[0]))
                getattr(self.lstm, f"weight_ih_l{l_idx}_reverse").copy_(torch.from_numpy(W[1]))
                getattr(self.lstm, f"weight_hh_l{l_idx}_reverse").copy_(torch.from_numpy(R[1]))
                getattr(self.lstm, f"bias_ih_l{l_idx}_reverse").copy_(torch.from_numpy(Wb[1]))
                getattr(self.lstm, f"bias_hh_l{l_idx}_reverse").copy_(torch.from_numpy(Rb[1]))

        # 按图顺序定位 linear.0 / linear.1 / classifier 权重（不硬编码节点名数字）
        def find_linear_weight(output_hint):
            for op, ins, outs, _ in g["nodes"]:
                if op in ("MatMulInteger", "MatMul", "Gemm") and any(output_hint in o for o in outs):
                    w_in = ins[1]
                    if w_in.endswith("_quantized"):
                        return dq(w_in[:-len("_quantized")]).T
                    w_arr = inits[w_in].astype(np.float32)
                    return w_arr if op == "Gemm" else w_arr.T
            raise ValueError(f"找不到线性层权重：{output_hint}")

        self.register_buffer("lin0_w", torch.from_numpy(find_linear_weight("linear.0")))
        self.register_buffer("lin0_b", torch.from_numpy(inits["linear.0.bias"].astype(np.float32)))
        self.register_buffer("lin1_w", torch.from_numpy(find_linear_weight("linear.1")))
        self.register_buffer("lin1_b", torch.from_numpy(inits["linear.1.bias"].astype(np.float32)))
        self.register_buffer("cls_w", torch.from_numpy(find_linear_weight("classifier")))
        self.register_buffer("cls_b", torch.from_numpy(inits["classifier.bias"].astype(np.float32)))
        self.to(device).eval()

    @torch.inference_mode()
    def forward(self, x):
        x = F.instance_norm(x, weight=self.wav_norm_w, bias=self.wav_norm_b, eps=1e-5)
        x = torch.abs(F.conv1d(x, self.conv0_w, stride=10))
        x = F.max_pool1d(x, kernel_size=3, stride=3)
        x = F.leaky_relu(F.instance_norm(x, weight=self.norm0_w, bias=self.norm0_b, eps=1e-5), 0.01)
        x = F.max_pool1d(F.conv1d(x, self.conv1_w, self.conv1_b, stride=1), kernel_size=3, stride=3)
        x = F.leaky_relu(F.instance_norm(x, weight=self.norm1_w, bias=self.norm1_b, eps=1e-5), 0.01)
        x = F.max_pool1d(F.conv1d(x, self.conv2_w, self.conv2_b, stride=1), kernel_size=3, stride=3)
        x = F.leaky_relu(F.instance_norm(x, weight=self.norm2_w, bias=self.norm2_b, eps=1e-5), 0.01)
        x = x.permute(2, 0, 1).contiguous()
        x, _ = self.lstm(x)
        x = x.permute(1, 0, 2).contiguous()
        x = F.leaky_relu(F.linear(x, self.lin0_w, self.lin0_b), 0.01)
        x = F.leaky_relu(F.linear(x, self.lin1_w, self.lin1_b), 0.01)
        return F.log_softmax(F.linear(x, self.cls_w, self.cls_b), dim=-1)


# ---------------------------------------------------------------------------
# 说话人轮次解码、凝聚聚类与簇心采样
# ---------------------------------------------------------------------------

def decode_powerset_to_multilabel(log_probs_np):
    """(N, F, 7) -> (N, F, 3) binary active matrix."""
    best = np.argmax(log_probs_np, axis=-1)  # (N, F)
    lut = np.zeros((7, 3), dtype=np.float32)
    for cls_idx, spks in enumerate(POWERSET_CLASSES):
        for s in spks:
            lut[cls_idx, s] = 1.0
    return lut[best]  # (N, F, 3)


def average_linkage_cosine_cluster(embeddings, threshold=0.5, num_clusters=-1):
    """
    平均链接余弦距离聚类（与 sherpa-onnx FastClustering / agglomerative 口径一致）：
    distance = 1 - cosine_similarity；两簇平均余弦距离 <= threshold 时合并。
    """
    n = len(embeddings)
    if n == 0:
        return []
    if n == 1:
        return [0]
    mat = np.stack(embeddings, axis=0).astype(np.float32)
    norms = np.linalg.norm(mat, axis=1, keepdims=True)
    norms = np.where(norms > 1e-8, norms, 1.0)
    unit = mat / norms
    sim = np.clip(unit @ unit.T, -1.0, 1.0)
    dist = 1.0 - sim

    clusters = [[i] for i in range(n)]
    target_k = num_clusters if num_clusters and num_clusters > 0 else 1

    while len(clusters) > target_k:
        best_d = float("inf")
        best_pair = None
        m = len(clusters)
        for i in range(m):
            ci = clusters[i]
            for j in range(i + 1, m):
                cj = clusters[j]
                d = float(dist[np.ix_(ci, cj)].mean())
                if d < best_d:
                    best_d = d
                    best_pair = (i, j)
        if best_pair is None:
            break
        if (not num_clusters or num_clusters <= 0) and best_d > threshold:
            break
        i, j = best_pair
        clusters[i] = clusters[i] + clusters[j]
        clusters.pop(j)

    labels = [0] * n
    for cid, members in enumerate(clusters):
        for idx in members:
            labels[idx] = cid
    return labels


def extract_spans_from_mask(mask_1d, frame_sec, offset_sec, min_on=0.2, min_off=0.5):
    """从 1D 帧级激活布尔序列提取连续发言区间（含填补短静音与滤除过短碎片）。"""
    spans = []
    n = len(mask_1d)
    in_seg = False
    start = 0
    for i in range(n):
        if mask_1d[i] and not in_seg:
            in_seg = True
            start = i
        elif not mask_1d[i] and in_seg:
            in_seg = False
            spans.append([start * frame_sec + offset_sec, i * frame_sec + offset_sec])
    if in_seg:
        spans.append([start * frame_sec + offset_sec, n * frame_sec + offset_sec])
    if not spans:
        return []
    # 合并间隔 <= min_off 的相邻段
    merged = [spans[0]]
    for s, e in spans[1:]:
        if s - merged[-1][1] <= min_off:
            merged[-1][1] = e
        else:
            merged.append([s, e])
    return [(s, e) for s, e in merged if (e - s) >= min_on]


def diarize_chunk_gpu(chunk_samples, chunk_start_sample, sr, seg_model, emb_runner, clustering, device, batch_size=16):
    """对一个 60 秒窗口执行 GPU 分段 + GPU 批量声纹提取 + 局部聚类。"""
    win_samples = seg_model.window_size  # 160000 (10s)
    step_samples = sr * 2                # 2s hop（5 倍重叠，1 小时仅需 ~6 秒 GPU 分段）
    n_samples = len(chunk_samples)
    if n_samples < sr // 2:
        return []

    win_starts = list(range(0, max(1, n_samples - win_samples + 1), step_samples))
    if win_starts[-1] + win_samples < n_samples:
        win_starts.append(max(0, n_samples - win_samples))

    windows_np = np.zeros((len(win_starts), 1, win_samples), dtype=np.float32)
    for idx, ws in enumerate(win_starts):
        seg = chunk_samples[ws:ws + win_samples]
        windows_np[idx, 0, :len(seg)] = seg

    # GPU 批量跑 Pyannote Segmentation 3.0
    probs_list = []
    for b0 in range(0, len(win_starts), batch_size):
        bx = torch.from_numpy(windows_np[b0:b0 + batch_size]).to(device)
        by = seg_model(bx).detach().cpu().numpy()
        probs_list.append(by)
    log_probs = np.concatenate(probs_list, axis=0)  # (W, F, 7)
    active = decode_powerset_to_multilabel(log_probs)  # (W, F, 3)

    # 收集每个 (窗口, 局部说话人) 的纯净单人语音切片，批量提取 GPU 声纹
    frame_sec = seg_model.rf_shift / float(sr)  # ~0.016875s
    local_items = []
    local_waves = []
    for w_idx, ws in enumerate(win_starts):
        act = active[w_idx]  # (F, 3)
        overlap_count = act.sum(axis=1)  # (F,)
        for spk in range(3):
            spk_mask = act[:, spk] > 0.5
            if not spk_mask.any():
                continue
            # 优先取单人无重叠帧提取纯净声纹；全部重叠时退回全部激活帧
            clean_mask = spk_mask & (overlap_count <= 1.5)
            use_mask = clean_mask if clean_mask.sum() >= 60 else spk_mask
            # 把激活帧拼成单段音频供 ERes2NetV2 提取声纹
            pieces = []
            in_p = False
            p_start = 0
            for f_i in range(len(use_mask)):
                if use_mask[f_i] and not in_p:
                    in_p = True
                    p_start = f_i
                elif not use_mask[f_i] and in_p:
                    in_p = False
                    a = ws + int(p_start * seg_model.rf_shift)
                    b = min(n_samples, ws + int(f_i * seg_model.rf_shift) + seg_model.rf_size)
                    if b > a:
                        pieces.append(chunk_samples[a:b])
            if in_p:
                a = ws + int(p_start * seg_model.rf_shift)
                b = min(n_samples, ws + int(len(use_mask) * seg_model.rf_shift) + seg_model.rf_size)
                if b > a:
                    pieces.append(chunk_samples[a:b])
            if not pieces:
                continue
            cat = np.concatenate(pieces)
            if len(cat) < sr:  # < 1s
                continue
            local_items.append((w_idx, spk))
            local_waves.append(cat[:sr * 10])

    if not local_items:
        return []

    embs = emb_runner.embed_waveforms(local_waves, batch_size=batch_size, exact=False)
    valid_items = []
    valid_embs = []
    for item, emb in zip(local_items, embs):
        if emb is not None:
            valid_items.append(item)
            valid_embs.append(emb)
    if not valid_items:
        return []

    num_clusters = int(clustering.get("numClusters", -1) or -1)
    threshold = float(clustering.get("threshold", 0.5) or 0.5)
    labels = average_linkage_cosine_cluster(valid_embs, threshold=threshold, num_clusters=num_clusters)
    num_spk = max(labels) + 1

    # 把每个窗口的局部说话人激活投影到全局时间轴（帧步长 = rf_shift）
    total_frames = max(1, int(math.ceil(n_samples / float(seg_model.rf_shift))))
    votes = np.zeros((total_frames, num_spk), dtype=np.float32)
    counts = np.zeros(total_frames, dtype=np.float32)

    label_map = {item: lbl for item, lbl in zip(valid_items, labels)}
    for w_idx, ws in enumerate(win_starts):
        act = active[w_idx]
        f0 = int(round(ws / float(seg_model.rf_shift)))
        f_len = min(act.shape[0], total_frames - f0)
        if f_len <= 0:
            continue
        counts[f0:f0 + f_len] += 1.0
        for spk in range(3):
            lbl = label_map.get((w_idx, spk))
            if lbl is None:
                continue
            votes[f0:f0 + f_len, lbl] += act[:f_len, spk]

    counts = np.maximum(counts, 1.0)[:, None]
    avg_act = votes / counts  # (total_frames, num_spk)

    turns = []
    chunk_offset_sec = chunk_start_sample / float(sr)
    for lbl in range(num_spk):
        spans = extract_spans_from_mask(avg_act[:, lbl] >= 0.5, frame_sec, chunk_offset_sec, min_on=0.2, min_off=0.5)
        for s_sec, e_sec in spans:
            turns.append({
                "startMs": int(round(s_sec * 1000)),
                "endMs": int(round(e_sec * 1000)),
                "speakerId": f"{chunk_start_sample}:{lbl}"
            })
    turns.sort(key=lambda t: (t["startMs"], t["endMs"]))
    return turns


def collect_speaker_audio(wave_samples, sr, intervals, min_ms=2000, max_ms=30000):
    """与 diarization-core.mjs 的 collectSpeakerSamples 保持完全一致的采样策略（长段优先、最多 30s）。"""
    ordered = sorted(intervals, key=lambda it: (it["endMs"] - it["startMs"]), reverse=True)
    max_samples = int(round(max_ms * sr / 1000.0))
    min_samples = int(round(min_ms * sr / 1000.0))
    chunks = []
    total = 0
    for it in ordered:
        s = max(0, int(math.floor(it["startMs"] * sr / 1000.0)))
        e = min(len(wave_samples), int(math.ceil(it["endMs"] * sr / 1000.0)))
        if e <= s:
            continue
        take = min(e - s, max_samples - total)
        if take <= 0:
            break
        chunks.append(wave_samples[s:s + take])
        total += take
        if total >= max_samples:
            break
    if total < min_samples or not chunks:
        return None
    return np.concatenate(chunks)


# ---------------------------------------------------------------------------
# 主入口：分派 probe / embed_spans / diarize
# ---------------------------------------------------------------------------

def resolve_gpu_device(requested="auto"):
    has_cuda = torch.cuda.is_available()
    has_mps = bool(getattr(torch.backends, "mps", None) and torch.backends.mps.is_available())
    if requested == "cuda":
        if not has_cuda:
            raise RuntimeError("未检测到可用的 NVIDIA CUDA GPU。")
        return "cuda"
    if requested == "mps":
        if not has_mps:
            raise RuntimeError("未检测到可用的 Apple Silicon MPS GPU。")
        return "mps"
    if has_cuda:
        return "cuda"
    if has_mps:
        return "mps"
    raise RuntimeError("当前 Python PyTorch 未检测到可用 GPU（需要 Apple Silicon MPS 或 NVIDIA CUDA）。")


def handle_request(req):
    cmd = req.get("command")
    device = resolve_gpu_device(req.get("device", "auto"))

    if cmd == "probe":
        emit({"ok": True, "device": device})
        return

    sr, wave_samples = read_wav_16k_mono(req["audioFilePath"])
    emb_runner = TorchOnnxEmbeddingRunner(req["embeddingModel"], device)

    if cmd == "embed_spans":
        groups = req.get("groups") or []
        exact = bool(req.get("exact", False))
        min_ms = int(req.get("minMs", 1000))
        max_ms = int(req.get("maxMs", 30000))
        wave_list = []
        ids = []
        for grp in groups:
            ids.append(grp["id"])
            intervals = grp.get("intervals") or []
            if len(intervals) == 1 and not exact:
                it = intervals[0]
                s = max(0, int(math.floor(it["startMs"] * sr / 1000.0)))
                e = min(len(wave_samples), int(math.ceil(it["endMs"] * sr / 1000.0)))
                wave_list.append(wave_samples[s:e] if (e - s) >= int(min_ms * sr / 1000.0) else None)
            else:
                wave_list.append(collect_speaker_audio(wave_samples, sr, intervals, min_ms=min_ms, max_ms=max_ms))
        embs = emb_runner.embed_waveforms(wave_list, batch_size=16, exact=exact)
        out_map = {}
        dim = emb_runner.output_dim
        for gid, emb in zip(ids, embs):
            if emb is not None:
                dim = len(emb)
                out_map[gid] = [float(x) for x in emb]
        emit({"ok": True, "device": device, "dim": dim, "embeddings": out_map})
        return

    if cmd == "diarize":
        emit_progress({"phase": "loading"})
        seg_model = PyannoteSeg3Torch(req["segmentationModel"], device)
        audio_duration_ms = int(round(len(wave_samples) / float(sr) * 1000))
        emit_progress({"phase": "analyzing", "audioDurationMs": audio_duration_ms})

        checkpoint = req.get("diarizationCheckpoint") or {}
        raw_turns = list(checkpoint.get("turns") or [])
        through_sample = int(checkpoint.get("throughSample", 0) or 0)
        window_ms = int(req.get("windowMs", 60000) or 60000)
        padding_ms = 1500
        window_samples = max(1, int(round(window_ms * sr / 1000.0)))
        padding_samples = int(round(padding_ms * sr / 1000.0))
        short_tail_samples = min(5 * sr, window_samples // 10)
        clustering = req.get("clustering") or {}

        start = through_sample
        total_samples = len(wave_samples)
        while start < total_samples:
            grid_end = start + window_samples
            end = total_samples if (total_samples - grid_end) < short_tail_samples else grid_end
            from_s = max(0, start - padding_samples)
            to_s = min(total_samples, end + padding_samples)
            chunk_turns = diarize_chunk_gpu(
                wave_samples[from_s:to_s],
                from_s,
                sr,
                seg_model,
                emb_runner,
                clustering,
                device,
            )
            # 裁剪回窗口核心区间 [start, end]
            min_ms_bound = int(round(start * 1000.0 / sr))
            max_ms_bound = int(round(end * 1000.0 / sr))
            clipped = []
            for t in chunk_turns:
                s_ms = max(min_ms_bound, t["startMs"])
                e_ms = min(max_ms_bound, t["endMs"])
                if e_ms > s_ms:
                    clipped.append({
                        "startMs": s_ms,
                        "endMs": e_ms,
                        "speakerId": f"{start}:{t['speakerId'].split(':')[-1]}"
                    })
            raw_turns.extend(clipped)
            emit_progress({
                "phase": "analyzing",
                "audioDurationMs": audio_duration_ms,
                "window": {
                    "throughSample": end,
                    "processedMs": int(round(1000.0 * end / sr)),
                    "turns": clipped,
                }
            })
            start = end

        emit_progress({"phase": "refining"})
        if not raw_turns:
            emit({"ok": True, "device": device, "dim": emb_runner.output_dim, "rawTurns": [], "centroids": {}})
            return

        # 一次性在 GPU 上提取所有局部簇心声纹，交给主进程做统一的簇心合并与声纹簿匹配
        by_speaker = collections.defaultdict(list)
        for t in raw_turns:
            by_speaker[t["speakerId"]].append(t)
        spk_ids = list(by_speaker.keys())
        spk_waves = [collect_speaker_audio(wave_samples, sr, by_speaker[sid], min_ms=2000, max_ms=30000) for sid in spk_ids]
        spk_embs = emb_runner.embed_waveforms(spk_waves, batch_size=16, exact=True)
        centroids = {}
        dim = emb_runner.output_dim
        for sid, emb in zip(spk_ids, spk_embs):
            if emb is not None:
                dim = len(emb)
                centroids[sid] = [float(x) for x in emb]
        emit({"ok": True, "device": device, "dim": dim, "rawTurns": raw_turns, "centroids": centroids})
        return

    raise ValueError(f"未知命令：{cmd}")


def main():
    try:
        raw = sys.stdin.read()
        req = json.loads(raw)
        handle_request(req)
    except Exception as exc:
        emit({"ok": False, "error": str(exc)})
        sys.exit(1)


if __name__ == "__main__":
    main()
