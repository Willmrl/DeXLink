export interface StreamStats {
  fps: number;
  mbps: number;
  width: number;
  height: number;
}

/**
 * Extracts avc1.PPCCLL codec string from an Annex-B H.264 SPS NAL unit.
 */
function parseH264CodecString(data: Uint8Array): string {
  for (let i = 0; i + 7 < data.length; i++) {
    let startLen = 0;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      startLen = 3;
    } else if (
      i + 8 < data.length &&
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
  private lastWidth = 0;
  private lastHeight = 0;

  // Stats tracking
  private framesInWindow = 0;
  private bytesInWindow = 0;
  private statsTimer: number | null = null;
  private onStats?: (stats: StreamStats) => void;
  private onResize?: (width: number, height: number) => void;

  // Single pending frame slot for zero-backlog rendering
  private pendingFrame: VideoFrame | null = null;
  private rafId: number | null = null;

  constructor(
    canvas: HTMLCanvasElement,
    codec: 'h264' | 'h265',
    callbacks?: {
      onStats?: (stats: StreamStats) => void;
      onResize?: (width: number, height: number) => void;
    },
  ) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.codec = codec;
    this.onStats = callbacks?.onStats;
    this.onResize = callbacks?.onResize;

    this.statsTimer = window.setInterval(() => {
      this.onStats?.({
        fps: this.framesInWindow,
        mbps: Number(((this.bytesInWindow * 8) / 1_000_000).toFixed(1)),
        width: this.lastWidth,
        height: this.lastHeight,
      });
      this.framesInWindow = 0;
      this.bytesInWindow = 0;
    }, 1000);
  }

  public setSessionSize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    if (width !== this.lastWidth || height !== this.lastHeight) {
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
        this.framesInWindow += 1;
        if (frame.displayWidth !== this.lastWidth || frame.displayHeight !== this.lastHeight) {
          this.setSessionSize(frame.displayWidth, frame.displayHeight);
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
        console.warn('VideoDecoder error, waiting for next keyframe:', err);
        this.needsKeyFrame = true;
      },
    });

    try {
      decoder.configure({
        codec: codecStr,
        hardwareAcceleration: 'prefer-hardware',
        optimizeForLatency: true,
      });
      this.decoder = decoder;
      this.configuredCodecStr = codecStr;
      this.needsKeyFrame = true;
      return true;
    } catch {
      // Fallback to default software/hardware auto acceleration
      try {
        decoder.configure({
          codec: codecStr,
          optimizeForLatency: true,
        });
        this.decoder = decoder;
        this.configuredCodecStr = codecStr;
        this.needsKeyFrame = true;
        return true;
      } catch (err) {
        console.error('Failed to configure VideoDecoder:', err);
        return false;
      }
    }
  }

  private renderPending = (): void => {
    this.rafId = null;
    const frame = this.pendingFrame;
    this.pendingFrame = null;
    if (!frame) return;

    try {
      if (this.ctx) {
        if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
          this.canvas.width = frame.displayWidth;
          this.canvas.height = frame.displayHeight;
        }
        this.ctx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
      }
    } finally {
      frame.close();
    }
  };

  public pushPacket(isConfig: boolean, isKeyFrame: boolean, pts: bigint, data: Uint8Array): void {
    if (data.byteLength === 0) return;
    this.bytesInWindow += data.byteLength;

    if (isConfig) {
      this.configPacket = new Uint8Array(data);
      const codecStr =
        this.codec === 'h265' ? 'hvc1.1.6.L120.90' : parseH264CodecString(this.configPacket);
      this.ensureDecoder(codecStr);
      return;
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

    if (this.needsKeyFrame && !isKeyFrame) {
      return;
    }

    let payload = data;
    if (isKeyFrame && this.configPacket) {
      // Prepend SPS/PPS config NALs to keyframe so decoder always resets cleanly
      const merged = new Uint8Array(this.configPacket.byteLength + data.byteLength);
      merged.set(this.configPacket, 0);
      merged.set(data, this.configPacket.byteLength);
      payload = merged;
    }

    const timestampUs = Number(pts & 0x1fffffffffffffn);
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
      this.needsKeyFrame = true;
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
    this.configuredCodecStr = '';
  }

  public dispose(): void {
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.pendingFrame) {
      this.pendingFrame.close();
      this.pendingFrame = null;
    }
    this.destroyDecoder();
  }
}
