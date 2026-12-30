/**
 * Low-latency WebCodecs Opus audio decoder piped into Web Audio API.
 */
export class OpusAudioPlayer {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private decoder: AudioDecoder | null = null;
  private nextPlayTime = 0;
  private muted = false;
  private volume = 1.0;

  private ensureAudioContext(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      this.gain = this.ctx.createGain();
      this.gain.gain.value = this.muted ? 0 : this.volume;
      this.gain.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gain) {
      this.gain.gain.value = muted ? 0 : this.volume;
    }
  }

  public setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.gain && !this.muted) {
      this.gain.gain.value = this.volume;
    }
  }

  public pushPacket(isConfig: boolean, pts: bigint, data: Uint8Array): void {
    if (data.byteLength === 0) return;

    if (isConfig) {
      this.configureDecoder(data);
      return;
    }

    if (!this.decoder || this.decoder.state !== 'configured') {
      this.configureDecoder(null);
    }

    if (!this.decoder || this.decoder.state !== 'configured') return;

    try {
      this.decoder.decode(
        new EncodedAudioChunk({
          type: 'key',
          timestamp: Number(pts & 0x1fffffffffffffn),
          data,
        }),
      );
    } catch {
      // ignore transient corrupt packet
    }
  }

  private configureDecoder(description: Uint8Array | null): void {
    if (typeof AudioDecoder === 'undefined') return;
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {
        // ignore
      }
      this.decoder = null;
    }

    const audioCtx = this.ensureAudioContext();
    this.nextPlayTime = audioCtx.currentTime + 0.04;

    const decoder = new AudioDecoder({
      output: (audioData: AudioData) => {
        try {
          if (!this.ctx || !this.gain) return;
          const channels = audioData.numberOfChannels;
          const frames = audioData.numberOfFrames;
          const buffer = this.ctx.createBuffer(channels, frames, audioData.sampleRate);

          for (let ch = 0; ch < channels; ch++) {
            const channelBuf = buffer.getChannelData(ch);
            audioData.copyTo(channelBuf, { planeIndex: ch, format: 'f32-planar' });
          }

          const src = this.ctx.createBufferSource();
          src.buffer = buffer;
          src.connect(this.gain);

          const now = this.ctx.currentTime;
          // Drift correction: keep playback latency tightly bounded between 20ms and 160ms
          if (this.nextPlayTime < now || this.nextPlayTime - now > 0.16) {
            this.nextPlayTime = now + 0.035;
          }
          src.start(this.nextPlayTime);
          this.nextPlayTime += buffer.duration;
        } catch {
          // ignore scheduling failure on shutdown
        } finally {
          audioData.close();
        }
      },
      error: (err) => {
        console.warn('AudioDecoder error:', err);
      },
    });

    const config: AudioDecoderConfig = {
      codec: 'opus',
      sampleRate: 48000,
      numberOfChannels: 2,
    };
    if (description && description.byteLength > 0) {
      config.description = description;
    }

    try {
      decoder.configure(config);
      this.decoder = decoder;
    } catch (err) {
      console.warn('Failed to configure AudioDecoder:', err);
    }
  }

  public dispose(): void {
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {
        // ignore
      }
      this.decoder = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
      this.gain = null;
    }
  }
}
