/**
 * 录音预览的取音频节点：把单声道采样攒成约 100 毫秒一段交给主线程。
 * 在音频线程里按音频时钟运行，窗口放到后台、定时器被降频时也不受影响。
 * 重采样由 16 kHz 的 AudioContext 完成，这里只负责攒包。
 */
const FRAME = 1_600;

class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(FRAME);
    this.length = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels?.length) return true;
    const size = channels[0].length;
    for (let index = 0; index < size; index += 1) {
      let sample = 0;
      for (const channel of channels) sample += channel[index];
      this.buffer[this.length] = sample / channels.length;
      this.length += 1;
      if (this.length === FRAME) {
        this.port.postMessage(this.buffer, [this.buffer.buffer]);
        this.buffer = new Float32Array(FRAME);
        this.length = 0;
      }
    }
    return true;
  }
}

registerProcessor("pcm-tap", PcmTap);
