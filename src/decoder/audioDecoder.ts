/**
 * Low-latency WebCodecs Opus audio decoder piped into Web Audio API.
 */
export class OpusAudioPlayer {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private decoder: AudioDecoder | null = null;
  private nextPlayTime = 0;
  private muted = false;
  private disposed = false;
  private failures = 0;
  private volume = 1.0;
  private lowLatency = false;

  constructor(lowLatency = false) {
    this.lowLatency = lowLatency;
  }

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
    if (this.disposed || data.byteLength === 0) return;

    if (isConfig) {
      this.failures = 0;
      this.configureDecoder(data);
      return;
    }

    if (this.failures >= 3) return;
    if (!this.decoder || this.decoder.state !== 'configured') {
      this.configureDecoder(null);
    }

    if (!this.decoder || this.decoder.state !== 'configured' || this.decoder.decodeQueueSize >= 8) return;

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

    let audioCtx: AudioContext;
    try {
      audioCtx = this.ensureAudioContext();
    } catch (err) {
      this.failures++;
      console.warn('AudioContext unavailable:', err);
      return;
    }
    const targetLead = this.lowLatency ? 0.015 : 0.035;
    const maxDrift = this.lowLatency ? 0.065 : 0.16;
    this.nextPlayTime = Math.max(this.nextPlayTime, audioCtx.currentTime + targetLead);

    const decoder = new AudioDecoder({
      output: (audioData: AudioData) => {
        try {
          if (decoder !== this.decoder || !this.ctx || !this.gain || this.ctx.state !== 'running') return;
          this.failures = 0;
          const now = this.ctx.currentTime;
          if (this.nextPlayTime - now > maxDrift) return;
          if (this.nextPlayTime < now) this.nextPlayTime = now + targetLead;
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

          src.start(this.nextPlayTime);
          this.nextPlayTime += buffer.duration;
        } catch {
          // ignore scheduling failure on shutdown
        } finally {
          audioData.close();
        }
      },
      error: (err) => {
        if (decoder !== this.decoder) return;
        this.failures++;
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
      this.failures++;
      if (decoder.state !== 'closed') decoder.close();
      console.warn('Failed to configure AudioDecoder:', err);
    }
  }

  public dispose(): void {
    this.disposed = true;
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
