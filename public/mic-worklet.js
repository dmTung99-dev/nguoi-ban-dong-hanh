// Đọc micro, đổi về PCM 16 bit 16 kHz, gửi mỗi 100 ms kèm mức âm (dB).
class MicWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.out = new Int16Array(1600);
    this.n = 0; this.acc = 0; this.count = 0; this.phase = 0; this.sq = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i]; this.count++; this.phase++;
      if (this.phase < this.ratio) continue;
      this.phase -= this.ratio;
      const v = Math.max(-1, Math.min(1, this.acc / this.count)); // trung bình các mẫu để giảm méo khi hạ tần số
      this.acc = 0; this.count = 0;
      this.sq += v * v;
      this.out[this.n++] = v * 32767;
      if (this.n === this.out.length) {
        const db = 10 * Math.log10(this.sq / this.n + 1e-10);
        this.port.postMessage({ pcm: this.out.buffer, db }, [this.out.buffer]);
        this.out = new Int16Array(1600); this.n = 0; this.sq = 0;
      }
    }
    return true;
  }
}
registerProcessor("mic-worklet", MicWorklet);
