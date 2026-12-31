export interface StreamStats {
  fps: number;
  mbps: number;
  decodeMs: number;
  width: number;
  height: number;
}

/**
 * Extracts avc1.PPCCLL codec string from an Annex-B H.264 SPS NAL unit.
 */
function parseH264CodecString(data: Uint8Array): string {
  for (let i = 0; i + 6 < data.length; i++) {
    let startLen = 0;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      startLen = 3;
    } else if (
      i + 7 < data.length &&
      data[i] === 0 &&
      data[i + 1] === 0 &&
      data[i + 2] === 0 &&
      data[i + 3] === 1
    ) {
      startLen = 4;
    }
    if (startLen > 0) {
      const nalType = data[i + startLen] & 0x1f;
      if (nalType === 7 && i + startLen + 3 < data.length) {
        const profile = data[i + startLen + 1].toString(16).padStart(2, '0');
        const constraints = data[i + startLen + 2].toString(16).padStart(2, '0');
        const level = data[i + startLen + 3].toString(16).padStart(2, '0');
        return `avc1.${profile}${constraints}${level}`;
      }
      i += startLen;
    }
  }
  return 'avc1.640028';
}

export class HardwareVideoDecoder {
  private decoder: VideoDecoder | null = null;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private codec: 'h264' | 'h265';
  private configPacket: Uint8Array | null = null;
  private configuredCodecStr = '';
  private needsKeyFrame = true;
  private preferHardware = true;
  private firstFrame = true;
  private onFirstFrame?: () => void;
  private onRecovery?: () => void;
  private disposed = false;
  private lastWidth = 0;
  private lastHeight = 0;

  // Stats & zero-GC scratch tracking
  private framesInWindow = 0;
  private bytesInWindow = 0;
  private decodeTimeSum = 0;
  private decodeTimeCount = 0;
  private submitTimes = new Map<number, number>();
  private mergeBuffer = new Uint8Array(128 * 1024);
  private statsTimer: number | null = null;
  private onStats?: (stats: StreamStats) => void;
  private onResize?: (width: number, height: number) => void;
  private lowLatency: boolean;

  // Single pending frame slot for zero-backlog rendering
  private pendingFrame: VideoFrame | null = null;
  private rafId: number | null = null;

  constructor(
    canvas: HTMLCanvasElement,
    codec: 'h264' | 'h265',
    callbacks?: {
      onStats?: (stats: StreamStats) => void;
      onResize?: (width: number, height: number) => void;
      lowLatency?: boolean;
      onFirstFrame?: () => void;
      onRecovery?: () => void;
    },
  ) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.codec = codec;
    this.onStats = callbacks?.onStats;
    this.onFirstFrame = callbacks?.onFirstFrame;
    this.onRecovery = callbacks?.onRecovery;
    this.onResize = callbacks?.onResize;
    this.lowLatency = Boolean(callbacks?.lowLatency);

    let lastTick = performance.now();
    this.statsTimer = window.setInterval(() => {
      const now = performance.now();
      const elapsed = (now - lastTick) / 1000 || 1;
      lastTick = now;
      const avgDecode =
        this.decodeTimeCount > 0 ? this.decodeTimeSum / this.decodeTimeCount : 0;
      this.onStats?.({
        fps: Math.round(this.framesInWindow / elapsed),
        mbps: Number(((this.bytesInWindow * 8) / 1_000_000 / elapsed).toFixed(1)),
        decodeMs: Number(avgDecode.toFixed(1)),
        width: this.lastWidth,
        height: this.lastHeight,
      });
      this.framesInWindow = 0;
      this.bytesInWindow = 0;
      this.decodeTimeSum = 0;
      this.decodeTimeCount = 0;
    }, 1000);
  }

  public setSessionSize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    if (width !== this.lastWidth || height !== this.lastHeight) {
      this.pendingFrame?.close();
      this.pendingFrame = null;
      this.lastWidth = width;
      this.lastHeight = height;
      this.canvas.width = width;
      this.canvas.height = height;
      this.onResize?.(width, height);
    }
  }

  public getResolution(): { width: number; height: number } {
    return { width: this.lastWidth, height: this.lastHeight };
  }

  private ensureDecoder(codecStr: string): boolean {
    if (this.decoder && this.decoder.state === 'configured' && this.configuredCodecStr === codecStr) {
      return true;
    }

    this.destroyDecoder();

    if (typeof VideoDecoder === 'undefined') {
      console.error('WebCodecs VideoDecoder is not supported in this runtime');
      return false;
    }

    const decoder = new VideoDecoder({
      output: (frame: VideoFrame) => {
        if (this.decoder !== decoder) {
          frame.close();
          return;
        }
        const t0 = this.submitTimes.get(frame.timestamp);
        if (t0 !== undefined) {
          this.submitTimes.delete(frame.timestamp);
          const dt = performance.now() - t0;
          if (dt >= 0 && dt < 500) {
            this.decodeTimeSum += dt;
            this.decodeTimeCount += 1;
          }
        }
        if (frame.displayWidth !== this.lastWidth || frame.displayHeight !== this.lastHeight) {
          this.setSessionSize(frame.displayWidth, frame.displayHeight);
        }
        if (this.lowLatency) {
          this.draw(frame);
          return;
        }
        // Keep only the newest decoded frame to guarantee minimal latency
        if (this.pendingFrame) {
          this.pendingFrame.close();
        }
        this.pendingFrame = frame;
        if (this.rafId === null) {
          this.rafId = window.requestAnimationFrame(this.renderPending);
        }
      },
      error: (err) => {
        if (this.decoder !== decoder) return;
        console.warn('VideoDecoder error:', err);
        this.preferHardware = false;
        this.destroyDecoder();
        this.onRecovery?.();
      },
    });

    try {
      decoder.configure({
        codec: codecStr,
        hardwareAcceleration: this.preferHardware ? 'prefer-hardware' : 'no-preference',
        optimizeForLatency: true,
      });
      this.decoder = decoder;
      this.configuredCodecStr = codecStr;
      return true;
    } catch (err) {
      if (decoder.state !== 'closed') decoder.close();
      if (this.preferHardware) {
        this.preferHardware = false;
        return this.ensureDecoder(codecStr);
      }
      console.error('Failed to configure VideoDecoder:', err);
      return false;
    }
  }

  private renderPending = (): void => {
    this.rafId = null;
    const frame = this.pendingFrame;
    this.pendingFrame = null;
    if (frame) this.draw(frame);
  };

  private draw(frame: VideoFrame): void {
    try {
      if (!this.ctx) return;
      this.ctx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
      this.framesInWindow++;
      if (this.firstFrame) {
        this.firstFrame = false;
        this.onFirstFrame?.();
      }
    } finally {
      frame.close();
    }
  }

  public pushPacket(isConfig: boolean, isKeyFrame: boolean, pts: bigint, data: Uint8Array): void {
    if (this.disposed || data.byteLength === 0) return;
    this.bytesInWindow += data.byteLength;

    if (isConfig) {
      this.configPacket = data;
      this.needsKeyFrame = true;
      const codecStr =
        this.codec === 'h265' ? 'hvc1.1.6.L120.90' : parseH264CodecString(this.configPacket);
      this.ensureDecoder(codecStr);
      return;
    }

    if (this.needsKeyFrame && !isKeyFrame) return;
    if (this.decoder && this.decoder.decodeQueueSize >= (this.lowLatency ? 5 : 12)) {
      this.destroyDecoder();
      if (!isKeyFrame) {
        this.onRecovery?.();
        return;
      }
    }
    if (!this.decoder || this.decoder.state !== 'configured') {
      const codecStr =
        this.codec === 'h265'
          ? 'hvc1.1.6.L120.90'
          : this.configPacket
            ? parseH264CodecString(this.configPacket)
            : 'avc1.640028';
      if (!this.ensureDecoder(codecStr)) return;
    }

    let payload = data;
    if (isKeyFrame && this.configPacket) {
      // Reuse growable scratch buffer to avoid GC allocations on every keyframe
      const total = this.configPacket.byteLength + data.byteLength;
      if (this.mergeBuffer.byteLength < total) {
        this.mergeBuffer = new Uint8Array(Math.max(total, this.mergeBuffer.byteLength * 2));
      }
      this.mergeBuffer.set(this.configPacket, 0);
      this.mergeBuffer.set(data, this.configPacket.byteLength);
      payload = this.mergeBuffer.subarray(0, total);
    }

    const timestampUs = Number(pts & 0x1fffffffffffffn);
    if (this.submitTimes.size > 32) {
      this.submitTimes.clear();
    }
    this.submitTimes.set(timestampUs, performance.now());
    try {
      this.decoder!.decode(
        new EncodedVideoChunk({
          type: isKeyFrame ? 'key' : 'delta',
          timestamp: timestampUs,
          data: payload,
        }),
      );
      if (isKeyFrame) {
        this.needsKeyFrame = false;
      }
    } catch {
      this.submitTimes.delete(timestampUs);
      this.needsKeyFrame = true;
      this.onRecovery?.();
    }
  }

  private destroyDecoder(): void {
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') {
          this.decoder.close();
        }
      } catch {
        // ignore
      }
      this.decoder = null;
    }
    this.submitTimes.clear();
    this.needsKeyFrame = true;
    this.pendingFrame?.close();
    this.pendingFrame = null;
    this.configuredCodecStr = '';
  }

  public dispose(): void {
    this.disposed = true;
    this.configPacket = null;
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.destroyDecoder();
  }
}
